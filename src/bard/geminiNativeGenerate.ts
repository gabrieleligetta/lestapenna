import { safeJsonParse } from './helpers';
import type { ResolvedCredentials } from './ai/types';
import { ANTHROPIC_LIGHT_MODEL } from './anthropicNativeGenerate';
import { acquireCache, forgetCache, isMissingCacheError } from './ai/geminiCache';
import { createInteraction, geminiTemperature, generateContentOutputTokens, outputTextOf, usageFrom } from './ai/geminiInteractions';
import { explicitCacheEnabled, geminiTransport, serviceTierFor } from './ai/resolver';
import { describeProviderError } from './ai/providerErrors';
import { PROVIDER_CREDENTIAL_POLICIES } from './ai/credentialPolicy';
import type { AIProvider } from '../config';
import { getGeminiAi } from './ai/geminiClient';

// Stable import path for transcription and image-generation callers.
export { getGeminiAi } from './ai/geminiClient';

export interface GeminiNativeGenerateResult<T = any> {
    content: string;
    parsed?: T | null;
    usage: {
        input: number;
        output: number;
        total: number;
        cached: number;
    };
    latency: number;
}

/**
 * Gemini ALWAYS uses the native @google/genai SDK, like Anthropic: Google's
 * OpenAI-compatible bridge is no longer used for generation.
 * (The old AGENTIC_GEMINI_NATIVE_API opt-in was removed to make the flows uniform.)
 */
export function shouldUseGeminiNative(provider: string): boolean {
    return PROVIDER_CREDENTIAL_POLICIES[provider as AIProvider]?.generationTransport === 'gemini-native';
}

/**
 * "Light" model for the high-volume / low-complexity phases
 * (bio batches, validation, query generation, preliminary scout).
 * Override via env `LIGHT_PHASE_MODEL` (gemini) / `ANTHROPIC_LIGHT_MODEL` (anthropic).
 * For openai/ollama the phase's configured model is kept.
 */
export const GEMINI_LIGHT_MODEL = process.env.LIGHT_PHASE_MODEL || 'gemini-3.1-flash-lite';

export function resolveLightModel(provider: string, configuredModel: string): string {
    if (provider === 'gemini') return GEMINI_LIGHT_MODEL;
    if (provider === 'anthropic') return ANTHROPIC_LIGHT_MODEL;
    return configuredModel;
}

// Retry classification shared with anthropicNativeGenerate.ts (see llm/retry.ts).
export { isRetryableNetworkError as isRetryableGeminiError } from './llm/retry';
import { isRetryableNetworkError, transientRetryBudget, transientBackoffMs } from './llm/retry';

/*
 * `geminiModelFallbackChain` used to live here and is deliberately gone.
 *
 * On a transient failure it slid the call onto `gemini-3-flash-preview`, then onto
 * `gemini-3.1-flash-lite` — quietly, under a `console.warn`. Three things wrong with that, and the
 * third is why it had to go rather than be tuned:
 *
 *  - the table configured a model and paid for a different one;
 *  - a measurement reported a number under the name of a model that never answered. A real 503
 *    burst on 2026-08-23 did exactly this: every call fell through to the weaker model, which then
 *    could not write a working script, and the run looked like a failure of programmatic tool
 *    calling instead of a provider outage;
 *  - an explicit cache belongs to **one** model, so a failover silently discards it. The run then
 *    changes two things at once — the model and the caching — and can no longer measure either.
 *
 * What replaces it is what was already there and better: transient errors are retried in-call
 * (`transientRetryBudget`, raise it with `AI_TRANSIENT_RETRIES` in a script that has no queue),
 * and beyond that they are thrown — so the durable BullMQ layer parks the job and comes back to
 * the *same* model for as long as it takes (`docs/DURABLE-CLOUD-SESSION-RETRIES.md`).
 */

async function generateNative(params: {
    name: string;
    creds: ResolvedCredentials;
    model: string;
    systemInstruction: string;
    prompt: string;
    json: boolean;
    maxOutputTokens?: number;
    temperature?: number;
    reasoningEffort?: 'low' | 'medium' | 'high';
    cachedPrefix?: { key: string; sessionId: string; text: string };
}): Promise<GeminiNativeGenerateResult> {
    const start = Date.now();
    let response: any;
    let lastError: any;

    // The two shapes of the same request. `inlinedPrompt` is what the model would have received
    // with no cache at all, and it is what every fallback below goes back to — a cache belongs to
    // exactly one model, so the moment the chain moves on, it is gone.
    const inlinedPrompt = params.cachedPrefix
        ? `${params.cachedPrefix.text}\n\n${params.prompt}`
        : params.prompt;
    // Which of Gemini's two APIs answers this call. The Interactions transport has no
    // `cached_content`, so the explicit cache is not merely unused there — it must not
    // be created, or the table would be billed for storing a resource nothing can read.
    const viaInteractions = geminiTransport(params.creds.scope) === 'interactions';
    const serviceTier = serviceTierFor(params.creds.scope);
    const cache = !viaInteractions && params.cachedPrefix && explicitCacheEnabled(params.creds.scope)
        ? await acquireCache({
            creds: params.creds,
            model: params.model,
            key: params.cachedPrefix.key,
            sessionId: params.cachedPrefix.sessionId,
            text: params.cachedPrefix.text,
            systemInstruction: params.systemInstruction,
        })
        : null;

    const model = params.model;
    // Not `const`: a cache can expire mid-wait, and losing it must cost the discount, not the call.
    let useCache = Boolean(cache);
    {
        const retryBudget = transientRetryBudget();
        for (let attempt = 1; attempt <= retryBudget; attempt++) {
            try {
                if (viaInteractions) {
                    const reply = await createInteraction(params.creds, {
                        model,
                        input: inlinedPrompt,
                        systemInstruction: params.systemInstruction,
                        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
                        ...(params.maxOutputTokens !== undefined ? { maxOutputTokens: params.maxOutputTokens } : {}),
                        ...(params.json ? { jsonOutput: true } : {}),
                        ...(params.reasoningEffort ? { thinkingLevel: params.reasoningEffort } : {}),
                        ...(serviceTier ? { serviceTier } : {}),
                        // Nothing reads this one back: a single-shot call has no next turn,
                        // and storing it would leave a conversation on Google's side that
                        // exists only to be retained.
                        store: false,
                    });
                    const spent = usageFrom(reply.usage);
                    // Shaped like a `generateContent` reply so the block below stays one
                    // block. The names are the other transport's; the numbers are this one's.
                    response = {
                        text: outputTextOf(reply),
                        usageMetadata: {
                            promptTokenCount: spent.input,
                            candidatesTokenCount: spent.output,
                            totalTokenCount: spent.input + spent.output,
                            cachedContentTokenCount: spent.cached,
                        },
                    };
                    lastError = null;
                    break;
                }
                const sampling = geminiTemperature(model, params.temperature);
                response = await getGeminiAi(params.creds).models.generateContent({
                    model,
                    contents: useCache ? params.prompt : inlinedPrompt,
                    config: {
                        // With a cache the system instruction is the cache's, and repeating it
                        // here is a 400 — see bard/ai/geminiCache.ts.
                        ...(useCache
                            ? { cachedContent: cache!.name }
                            : { systemInstruction: params.systemInstruction }),
                        ...(sampling !== undefined ? { temperature: sampling } : {}),
                        maxOutputTokens: params.maxOutputTokens,
                        ...(params.json ? { responseMimeType: 'application/json' } : {}),
                        // Optional cost/quality lever (default undefined = today's
                        // behaviour for gemini-3-*-preview, thinkingLevel "high"): it should be set
                        // by call sites only for simple classification/extraction tasks.
                        // The shape was verified against the real type declarations of the installed SDK
                        // (node_modules/@google/genai): ThinkingConfig.thinkingLevel.
                        ...(params.reasoningEffort ? { thinkingConfig: { thinkingLevel: params.reasoningEffort } } : {})
                    } as any
                } as any);
                lastError = null;
                break;
            } catch (error: any) {
                lastError = error;
                // See the twin in agent/geminiNative.ts: an expired cache is survivable, and the
                // attempt that hit it should not be charged against the budget.
                if (useCache && cache && isMissingCacheError(error)) {
                    console.warn(`[GeminiNative:${params.name}] ↩️ cache scaduta durante l'attesa, proseguo inline`);
                    forgetCache(cache.name);
                    useCache = false;
                    attempt--;
                    continue;
                }
                if (!isRetryableNetworkError(error)) throw error;
                // Nothing follows the last attempt, so there is nothing to back off *for*. The
                // ladder is linear and capped at a minute, so on an exhausted budget of twelve this
                // was three quarters of a minute spent waiting for a call that would never be made.
                if (attempt === retryBudget) {
                    console.warn(`[GeminiNative:${params.name}] ⚠️ ${model} fallito (${describeProviderError(error)}); esauriti ${retryBudget} tentativi`);
                    break;
                }
                const waitMs = transientBackoffMs(attempt, error);
                console.warn(`[GeminiNative:${params.name}] ⚠️ ${model} fallito (${describeProviderError(error)}); retry ${attempt}/${retryBudget} tra ${waitMs}ms`);
                await new Promise(resolve => setTimeout(resolve, waitMs));
            }
        }
    }

    // Thrown, not worked around. Upstream this is what lets the durable layer park the job and
    // come back to the same model; in a script it is what makes an outage visible instead of
    // silently reassigning the work to a model nobody chose.
    if (lastError) {
        throw lastError;
    }
    if (!response) {
        throw new Error(`[GeminiNative:${params.name}] No response from ${model}`);
    }

    const content = response?.text || '';
    const usage = response?.usageMetadata || {};
    return {
        content,
        parsed: params.json ? safeJsonParse(content) : undefined,
        usage: {
            input: usage.promptTokenCount || 0,
            output: generateContentOutputTokens(usage),
            total: usage.totalTokenCount || ((usage.promptTokenCount || 0) + generateContentOutputTokens(usage)),
            // The field was verified against the SDK's real type declarations (GenerateContentResponseUsageMetadata.cachedContentTokenCount).
            cached: (usage as any).cachedContentTokenCount || 0
        },
        latency: Date.now() - start
    };
}

export async function generateGeminiNativeJson<T = any>(params: {
    name: string;
    creds: ResolvedCredentials;
    model: string;
    systemInstruction: string;
    prompt: string;
    maxOutputTokens?: number;
    temperature?: number;
    reasoningEffort?: 'low' | 'medium' | 'high';
    cachedPrefix?: { key: string; sessionId: string; text: string };
}): Promise<GeminiNativeGenerateResult<T>> {
    const result = await generateNative({ ...params, json: true });
    return result as GeminiNativeGenerateResult<T>;
}

export async function generateGeminiNativeText(params: {
    name: string;
    creds: ResolvedCredentials;
    model: string;
    systemInstruction: string;
    prompt: string;
    maxOutputTokens?: number;
    temperature?: number;
    reasoningEffort?: 'low' | 'medium' | 'high';
    cachedPrefix?: { key: string; sessionId: string; text: string };
}): Promise<GeminiNativeGenerateResult<string>> {
    return generateNative({ ...params, json: false }) as Promise<GeminiNativeGenerateResult<string>>;
}
