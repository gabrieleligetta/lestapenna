/**
 * Single dispatcher for LLM generation.
 *
 * The providers speak three different "transports":
 *  - OpenAI-compatible SDK: openai, ollama
 *  - native @google/genai SDK: always, for the gemini provider
 *  - native @anthropic-ai/sdk SDK: always, for the anthropic provider
 *
 * This 3-way dispatch used to be copy-pasted across ~16 call sites, with
 * inconsistent coverage (some phases crashed when configured on anthropic, and
 * Ollama did not get JSON mode everywhere). Here it lives ONCE, together
 * with the token/latency bookkeeping and the cost log towards the monitor.
 *
 * Typical use:
 *   const r = await generateJson<MyShape>({
 *       route: await getMetadataClient(),
 *       label: 'metadata',
 *       system: '...', prompt: '...',
 *   });
 */

import OpenAI from 'openai';
import { AIProvider } from '../../config';
import { monitor } from '../../monitor';
import { resolveAgentNumCtx } from '../ai/resolver';
import { createOllamaNativeChatCompletion } from '../ai/ollamaNativeChat';
import { safeJsonParse } from '../helpers';
import {
    shouldUseGeminiNative,
    resolveLightModel,
    generateGeminiNativeJson,
    generateGeminiNativeText,
} from '../geminiNativeGenerate';
import {
    shouldUseAnthropicNative,
    generateAnthropicNativeJson,
    generateAnthropicNativeText,
} from '../anthropicNativeGenerate';
import type { AiScope, ResolvedCredentials } from '../ai/types';
import { asProviderCallError, classifyProviderError, redactKeyLike } from '../ai/providerErrors';
import { flagCredential } from '../ai/credentials';

/**
 * Resolved route for a phase: where to call, with which model and — above all —
 * **with which credential**.
 *
 * `creds` and `scope` are mandatory and deliberately have no default. The keys
 * used to be read once at startup into module singletons: under BYOK that
 * design would make the operator pay for every table's calls, and the failure
 * would be silent — the UI would say "I am using your key" while the bill
 * arrives at ours. Making the field mandatory means every point that builds or
 * consumes a route has to declare it, and the compiler is what finds them.
 */
export interface ProviderRoute {
    client: OpenAI;
    model: string;
    provider: AIProvider;
    creds: ResolvedCredentials;
    scope: AiScope;
    /** The thinking level this table chose for the phase this route belongs to. */
    reasoningEffort?: 'low' | 'medium' | 'high' | 'max';
    /** Local sampling override chosen beside the phase's Ollama model. */
    temperature?: number;
    /** Local context ceiling chosen beside the phase's Ollama model. */
    contextTokens?: number;
}

export interface GenerateParams {
    /** Route resolved by the phase getter in bard/config.ts. */
    route: ProviderRoute;
    /** Cost phase for monitor.logAIRequestWithCost (e.g. 'metadata', 'summary'). */
    label: string;
    system: string;
    prompt: string;
    /**
     * Optional conversational history (chat/RAG). On the compat transport it
     * becomes real messages between system and prompt; on the native SDKs (a single
     * prompt) it is flattened at the head of the prompt.
     */
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
    /** When omitted the provider uses its own default (like the old call sites). */
    temperature?: number;
    /** Mappato su max_completion_tokens (compat) / maxOutputTokens (nativi). */
    maxTokens?: number;
    /**
     * A limit applied only to native transports (Gemini, Anthropic and local Ollama). It serves
     * the historical call sites that did not limit the OpenAI-compatible path. When present
     * alongside maxTokens, this one wins on native transports.
     */
    maxTokensNative?: number;
    /**
     * High-volume/low-complexity phases: on the native providers (gemini,
     * anthropic) it uses the "light" model (resolveLightModel), on the others it
     * keeps the phase model.
     */
    lightModel?: boolean;
    /**
     * Extra parameters passed as they are to the OpenAI-compatible transport only
     * (e.g. `{ options: { num_ctx: 8192 } }` for Ollama). Ignored by the native ones.
     */
    compatOptions?: Record<string, any>;
    /**
     * Generic, provider-agnostic reasoning/cost lever (the call site does not know
     * which provider is configured for its phase, given that they rotate among the 4).
     * Translated into thinkingConfig.thinkingLevel for Gemini, output_config.effort for
     * Anthropic; on local Ollama `low` disables thinking, `medium`/`high`/`max` map to
     * Ollama's own `think` levels (see agent/runtime.ts), while openai
     * currently ignore it. `max` is Ollama-only — clamped to `high` before reaching
     * Gemini/Anthropic, which have no verified equivalent for it. Default undefined =
     * the provider's normal behaviour.
     */
    reasoningEffort?: 'low' | 'medium' | 'high' | 'max';
    /**
     * Ask for the top-N alternatives at each generated token position, so a caller can read an
     * enumerated decision off the distribution instead of trusting a confidence the model states
     * about itself. Implemented **only on the local Ollama transport** — see `LlmResult.logprobs`
     * for which providers were measured and what they do. Everywhere else this is ignored and the
     * result simply carries no logprobs, which costs nothing and asks the caller to fall back.
     */
    logprobs?: number;
    /**
     * The caller already reports this call's cost, so this dispatcher must not.
     *
     * Only the agent loops set it, and they set it because of a contract that predates them: an
     * agentic run reports its cost **once, from its call site** (`summary/analyst.ts`,
     * `summary/pass.ts`, `summary/index.ts`), from the aggregated `AgentRunResult.usage`. The
     * three JSON loops satisfy that by never touching the monitor at all; `agent/codeMode.ts`
     * cannot, because it reaches its provider through this function — so it says so here.
     *
     * Getting this wrong is not a logging nuisance, it is a wrong number on the table's bill:
     * the first PTC run on real material reported $0.3552 against a true $0.2104, because every
     * agentic call was counted twice.
     */
    costLoggedByCaller?: boolean;
    /**
     * A large invariant block, kept apart from the task so it can be uploaded once.
     *
     * On Gemini it becomes a `cachedContent` resource (`bard/ai/geminiCache.ts`) when the table
     * has explicit caching on; on every other transport, and on Gemini when the cache is refused,
     * it is prepended to `prompt` — the same string the call site would have built itself. The
     * agentic equivalent is `AgentRunOptions.cachedPrefix`; this one serves the flows that reach
     * a provider through here rather than through a chat loop, `agent/codeMode.ts` above all.
     */
    cachedPrefix?: { key: string; sessionId: string; text: string };
}

/** One generated token with the alternatives the model weighed at that position. */
export interface TokenLogprobs {
    token: string;
    top: Array<{ token: string; logprob: number }>;
}

export interface LlmResult<T = any> {
    content: string;
    /** Present only for generateJson: the output of safeJsonParse (null when unparsable). */
    parsed?: T | null;
    /** Ollama's own reasoning trace, when the model returned one. Never populated for other providers. */
    thinking?: string;
    /**
     * Per-token alternatives, when `logprobs` was asked for AND the transport can answer.
     * **Absence is normal and is the caller's cue to fall back**, not an error: measured live on
     * 2026-09-21, only the local Ollama `/api/chat` returns them. Gemini 3.x rejects
     * `responseLogprobs` with a 400 on `gemini-3-flash-preview` and — worse — answers 200 with no
     * `logprobsResult` at all on `gemini-3.6-flash` and `gemini-3-pro-preview`; Ollama Cloud
     * returns `null`; the Anthropic API has no such field.
     */
    logprobs?: TokenLogprobs[];
    provider: AIProvider;
    /** The model actually used (after any resolveLightModel). */
    model: string;
    usage: { input: number; output: number; cached: number };
    latencyMs: number;
    /** Provider stop condition when its transport exposes one (`stop`, `length`, ...). */
    finishReason?: string | null;
}

/** A provider returned normally but exhausted its allowance before completing JSON. */
export class LlmOutputTruncatedError extends Error {
    constructor(model: string) {
        super(`LLM JSON output truncated at the configured generation limit (${model})`);
        this.name = 'LlmOutputTruncatedError';
    }
}

async function generate<T>(params: GenerateParams, json: boolean): Promise<LlmResult<T>> {
    try {
        const result = await dispatch<T>(params, json);
        // `format: 'json'` is a request-level hint, not a guarantee — confirmed live on a
        // cloud-proxied model (glm-5.3-flash:cloud): it answered in plain prose three separate
        // times (Scout, batch validation, batch bio rewrite), each a different call site, each
        // already asking "Answer ONLY with valid JSON" in its own prompt. Every `generateJson`
        // caller was carrying its own copy of essentially the same one-retry-on-bad-JSON logic
        // (Scout) or none at all (Validator, BioBatch — a malformed answer there was simply lost).
        // One retry here covers all of them: the model gets its own broken answer back, told
        // plainly that it was not JSON, before any caller-specific error handling sees it.
        if (json && !result.parsed && result.content) {
            const retry = await dispatch<T>({
                ...params,
                prompt: `${params.prompt}\n\n## YOUR PREVIOUS ANSWER WAS NOT VALID JSON\n${result.content}\n\n`
                    + 'Reply again. Answer ONLY with a single valid JSON value — no prose, no '
                    + 'explanation, nothing before or after it.'
            }, json);
            if (retry.parsed) return retry;
        }
        return result;
    } catch (error) {
        // This is a valid provider response with unusable output, not a credential/provider
        // failure. Keep the type intact so a pure call site can retry it deliberately.
        if (error instanceof LlmOutputTruncatedError) throw error;
        // The single point every LLM call goes through: this is where a dry or
        // revoked key becomes visible data in the table's settings. No provider
        // exposes the remaining balance, so the rejection of a real call is the
        // only reliable signal we have.
        const classified = classifyProviderError(params.route.provider, error);
        if (classified.kind === 'QUOTA_EXHAUSTED' || classified.kind === 'AUTH_FAILED') {
            // The provider's message may contain the key itself.
            flagCredential(params.route.creds, classified.kind, redactKeyLike(classified.raw));
        }
        // A typed, redacted error retains provider/model/status across the
        // BullMQ boundary. ProviderCallError exposes `status`, so the existing
        // short retry helpers keep working exactly as before.
        throw asProviderCallError(params.route.provider, params.route.model, error) ?? error;
    }
}

/**
 * Ollama's `/api/chat` shape → ours. One entry per generated token, each carrying the alternatives
 * the model weighed there. Anything malformed is dropped rather than half-mapped: a caller reading
 * a probability off this must see "no data" instead of a plausible wrong number.
 *
 * ponytail: local Ollama only. The llama.cpp bench fork answers in the OpenAI shape
 * (`choices[].logprobs.content[]`) and the diagnostic streaming path would have to accumulate them
 * per chunk — neither is mapped, both simply return nothing. Add them if a caller needs them there.
 */
function mapOllamaLogprobs(raw: unknown): TokenLogprobs[] | undefined {
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const mapped: TokenLogprobs[] = [];
    for (const pos of raw) {
        if (typeof pos?.token !== 'string') continue;
        const top = Array.isArray(pos.top_logprobs)
            ? pos.top_logprobs
                .filter((t: any) => typeof t?.token === 'string' && Number.isFinite(t?.logprob))
                .map((t: any) => ({ token: t.token as string, logprob: t.logprob as number }))
            : [];
        mapped.push({ token: pos.token, top });
    }
    return mapped.length > 0 ? mapped : undefined;
}

async function dispatch<T>(params: GenerateParams, json: boolean): Promise<LlmResult<T>> {
    const { client, model, provider, creds } = params.route;
    // The table's own choice wins over the call site's. A phase left unset keeps
    // exactly the level the code asked for, which is what every phase had before
    // this became a setting.
    const reasoningEffort = params.route.reasoningEffort ?? params.reasoningEffort;
    const temperature = params.route.temperature ?? params.temperature;
    const start = Date.now();

    const isNative = shouldUseGeminiNative(provider) || shouldUseAnthropicNative(provider);
    const effectiveModel = (isNative && params.lightModel)
        ? resolveLightModel(provider, model)
        : model;

    let result: LlmResult<T>;

    if (shouldUseGeminiNative(provider) || shouldUseAnthropicNative(provider)) {
        const nativeFn = shouldUseGeminiNative(provider)
            ? (json ? generateGeminiNativeJson : generateGeminiNativeText)
            : (json ? generateAnthropicNativeJson : generateAnthropicNativeText);

        // Gemini caches it; Anthropic cannot, so for Anthropic this is where it goes back inline.
        const basePrompt = (params.cachedPrefix && !shouldUseGeminiNative(provider))
            ? `${params.cachedPrefix.text}\n\n${params.prompt}`
            : params.prompt;
        const nativePrompt = params.history?.length
            ? `CRONOLOGIA CONVERSAZIONE:\n${params.history.map(m => `${m.role}: ${m.content}`).join('\n')}\n\n${basePrompt}`
            : basePrompt;

        const native = await nativeFn({
            name: params.label,
            // The table's credentials, not the instance's: the native SDKs
            // used to have a module singleton, and that is the point where spend
            // would silently land on the operator.
            creds,
            model: effectiveModel,
            systemInstruction: params.system,
            prompt: nativePrompt,
            maxOutputTokens: params.maxTokensNative ?? params.maxTokens,
            ...(temperature !== undefined ? { temperature } : {}),
            ...(reasoningEffort
                ? { reasoningEffort: reasoningEffort === 'max' ? 'high' : reasoningEffort }
                : {}),
            // Only the Gemini SDK knows what to do with this; Anthropic already got it inline.
            ...(shouldUseGeminiNative(provider) && params.cachedPrefix ? { cachedPrefix: params.cachedPrefix } : {}),
        });

        result = {
            content: native.content,
            ...(json ? { parsed: native.parsed as T | null } : {}),
            provider,
            model: effectiveModel,
            usage: { input: native.usage.input, output: native.usage.output, cached: native.usage.cached || 0 },
            latencyMs: native.latency,
        };
    } else {
        const messages = [
            { role: 'system', content: params.system },
            ...(params.history || []),
            {
                role: 'user',
                content: params.cachedPrefix
                    ? `${params.cachedPrefix.text}\n\n${params.prompt}`
                    : params.prompt,
            },
        ];
        let response: any;

        if (provider === 'ollama') {
            // Ollama's OpenAI-compatible endpoint cannot express a context window and ignores the
            // native `options` object. The exact failure is deceptively successful for short
            // calls, then a 400 at 4.096 tokens for Scout. Use the same native endpoint as the
            // agentic path so the measured window and model residency are real request fields.
            const numCtx = await resolveAgentNumCtx(
                effectiveModel,
                creds.baseUrl || '',
                params.route.contextTokens,
            );
            response = await createOllamaNativeChatCompletion({
                baseUrl: creds.baseUrl || '',
                model: effectiveModel,
                messages,
                numCtx,
                ...(temperature !== undefined ? { temperature } : {}),
                ...(params.maxTokensNative !== undefined || params.maxTokens !== undefined
                    ? { numPredict: params.maxTokensNative ?? params.maxTokens }
                    : {}),
                // 'low' means no deliberation at all (Scout wants fast, deterministic extraction,
                // not a shallow think) — `think: false` fully disables it. 'medium'/'high' used to
                // map to nothing here, leaving `think` unset and falling through to the model's own
                // default. `think: "high"` is Ollama's own field, validated by Ollama's `/api/chat`
                // itself (confirmed live: it 400s on `"xhigh"` with "must be high, medium, low, max,
                // true, or false") — a generic contract Ollama translates internally per model, not
                // the vocabulary a given model's own chat template documents for itself.
                ...(reasoningEffort === 'low' ? { think: false }
                    : reasoningEffort === 'medium' ? { think: 'medium' as const }
                    : reasoningEffort === 'high' ? { think: 'high' as const }
                    : reasoningEffort === 'max' ? { think: 'max' as const }
                    : {}),
                ...(params.logprobs ? { logprobs: params.logprobs } : {}),
                ...(json ? { format: 'json' } : {})
            });
        } else {
            const options: any = { model: effectiveModel, messages };
            // OpenAI reasoning models (o-series, gpt-5.x) accept only temperature=1
            // (the default): any explicit value, including 0, is rejected with a 400
            // "Unsupported value: 'temperature' does not support 0 with this model" —
            // verified via a real API error on gpt-5.6-terra (reconciliation/semantic.ts,
            // which passes an explicit temperature:0). Ollama does not have this
            // restriction, so the check only applies to provider==='openai'.
            const skipTemperature = provider === 'openai' && /^(o\d(-|$)|gpt-5)/.test(effectiveModel);
            if (temperature !== undefined && !skipTemperature) options.temperature = temperature;
            if (params.maxTokens !== undefined) options.max_completion_tokens = params.maxTokens;
            if (json) {
                // Gemini/Anthropic never come through here: they use their native SDKs.
                if (provider === 'openai') options.response_format = { type: 'json_object' };
            }
            if (params.compatOptions) Object.assign(options, params.compatOptions);
            response = await client.chat.completions.create(options);
        }
        const content = response.choices?.[0]?.message?.content || (json ? '{}' : '');
        const thinking = response.choices?.[0]?.message?.thinking;
        const logprobs = mapOllamaLogprobs(response.logprobs);

        result = {
            content,
            ...(thinking ? { thinking } : {}),
            ...(logprobs ? { logprobs } : {}),
            ...(json ? { parsed: (safeJsonParse(content) as T | null) } : {}),
            provider,
            model: effectiveModel,
            finishReason: response.choices?.[0]?.finish_reason ?? null,
            usage: {
                input: response.usage?.prompt_tokens || 0,
                output: response.usage?.completion_tokens || 0,
                cached: response.usage?.prompt_tokens_details?.cached_tokens || 0,
            },
            latencyMs: Date.now() - start,
        };
    }

    if (!params.costLoggedByCaller) {
        monitor.logAIRequestWithCost(
            params.label, provider, effectiveModel,
            result.usage.input, result.usage.output, result.usage.cached,
            result.latencyMs, false
        );
    }
    if (json && result.finishReason === 'length') {
        throw new LlmOutputTruncatedError(effectiveModel);
    }
    return result;
}

/** Generation with JSON output (parsed through safeJsonParse into `parsed`). */
export function generateJson<T = any>(params: GenerateParams): Promise<LlmResult<T>> {
    return generate<T>(params, true);
}

/** Generation with free-form text output. */
export function generateText(params: GenerateParams): Promise<LlmResult<string>> {
    return generate<string>(params, false);
}
