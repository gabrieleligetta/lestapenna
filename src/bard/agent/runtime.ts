import OpenAI from 'openai';
import { safeJsonParse } from '../helpers';
import { AIProvider, loadAiConfig } from '../../config';
import type { AiScope, ResolvedCredentials } from '../ai/types';
import { checkOllamaAlive, stripV1Suffix } from '../config';
import { DEFAULT_AGENT_NUM_CTX, resolveAgentNumCtx, architecturalContextFor } from '../ai/resolver';
import { ensureMeasuredContext, localContextProbeEnabled } from '../ai/localContext';
import { createOllamaNativeChatCompletion } from '../ai/ollamaNativeChat';
import { fetchWithoutDeadline } from '../ai/localTransport';
import { runGeminiNativeAgent } from './geminiNative';
import { runGeminiInteractionsAgent } from './geminiInteractions';
import { runAnthropicNativeAgent } from './anthropicNative';
import { toFullyRequiredJsonSchema } from './outputSchemas';
import { asProviderCallError } from '../ai/providerErrors';
import { agentToolCallingMode, geminiTransport } from '../ai/resolver';
import { runCodeModeAgent } from './codeMode';
import {
    inlineCachedPrefix,
    missingRequiredKeys,
    toolResultEnvelope,
    validateAgentOutputContent,
    withoutAction,
} from './outputValidation';
export {
    inlineCachedPrefix,
    missingRequiredKeys,
    missingRequiredPaths,
    toolResultEnvelope,
    validateAgentOutputContent,
    withoutAction,
} from './outputValidation';
import {
    FINAL_WITHOUT_TOOLS,
    INVALID_ACTION,
    JSON_ONLY,
    TOOL_BUDGET_SPENT,
    TOOL_REQUIRED_FIRST,
    incompleteAnswer,
    missingRequiredTools,
    missingSchemaKeys,
    unknownTool,
} from './steering';

// Provider billed per-token via a remote API key (Gemini, OpenAI, Anthropic, Ollama's
// hosted cloud inference) vs. local/free compute ('ollama' only). Used to route to the
// monolithic prompt + limited native tools instead of the fragmented multi-call loop
// meant for VRAM-constrained local models — fragmenting a paid provider's Analyst call
// would multiply real API cost (roughly 4x-25x per session, see
// docs/agentic-local-rag-loop-status.md design notes), so every paid provider must be
// covered here, not just the ones exercised so far.
export function isPaidCloudProvider(provider: AIProvider): boolean {
    return provider === 'gemini' || provider === 'openai' || provider === 'anthropic';
}

/**
 * OpenAI "reasoning" models (o-series, gpt-5.x) — through Chat Completions they reject
 * tool-calling with a 400 unless reasoning_effort:'none' is set explicitly
 * (real error: "Function tools with reasoning_effort are not supported [...] in
 * /v1/chat/completions"). Non-reasoning models (gpt-4o and earlier) do not
 * recognize this parameter: it must be sent ONLY for reasoning models.
 */
function isOpenAIReasoningModel(model: string): boolean {
    return /^(o\d(-|$)|gpt-5)/.test(model);
}


export interface AgentTool {
    name: string;
    description: string;
    parameters: Record<string, string>;
    run(args: Record<string, any>): Promise<any>;
}

export interface AgentRunOptions {
    name: string;
    client: OpenAI;
    model: string;
    provider: AIProvider;
    /**
     * The table's credentials. Mandatory: the native agentic paths used to
     * build their own client from an environment singleton, and that is where
     * everyone's spend would have silently landed on the operator.
     */
    creds: ResolvedCredentials;
    /**
     * The table this run belongs to, from the same `ProviderRoute` the phase getter already
     * returned. It is what lets `runAgent` read the flow the table chose (`json` or `code`)
     * without every call site having to resolve it, and it is mandatory for the same reason
     * `creds` is: a missing scope would silently answer with the instance's default.
     */
    scope: AiScope;
    systemPrompt: string;
    userPrompt: string;
    /**
     * The invariant block of a session — transcript, cast, dynamic memory — kept apart from the
     * task so it can be uploaded once instead of once per turn.
     *
     * On Gemini, with the table's explicit cache on, it becomes a `cachedContent` resource and the
     * request carries only `userPrompt`. **Everywhere else, and on Gemini when the cache is off or
     * refused, it is simply prepended to `userPrompt`** by `inlineCachedPrefix` — byte for byte the
     * prompt the model would have received anyway.
     *
     * That equivalence is the whole point, and it is asserted in
     * `tests/unit/bard/geminiCache.test.ts`: it is what lets a cache-on run and a cache-off run be
     * compared to each other, because the only thing that differs between them is the transport.
     */
    cachedPrefix?: { key: string; sessionId: string; text: string };
    tools: AgentTool[];
    maxTurns: number;
    jsonMode?: boolean;
    /** JSON Schema for Anthropic Structured Outputs (output_config.format).
     *  When set and provider is 'anthropic', forces valid JSON matching this schema. */
    outputSchema?: Record<string, any>;
    /** Generic, provider-agnostic reasoning/cost lever (the call sites do not
     *  know which provider is configured for their phase, given that they rotate among the 4).
     *  Translated into thinking_level for Gemini, output_config.effort for Anthropic and, for
     *  native Ollama, `think:false` on low (no deliberation at all, not just a shallow one),
     *  `think:"medium"` on medium, `think:"high"` on high, `think:"max"` on max — Ollama's own
     *  `/api/chat` field, validated by Ollama itself (confirmed live: it 400s on `"xhigh"`, wants
     *  high/medium/low/max/true/false) and translated internally per model, not the vocabulary a
     *  model's own chat template documents for itself. `max` is Ollama-only and unverified on
     *  Gemini/Anthropic, so their call sites clamp it down to `high` rather than forward it raw. */
    reasoningEffort?: 'low' | 'medium' | 'high' | 'max';
    /** Optional reasoning level for correction attempts after the first answer failed validation.
     *  A repair normally needs to patch an already-produced object, not reason over the entire
     *  source again. Code mode uses this only from attempt two onward. */
    retryReasoningEffort?: 'low' | 'medium' | 'high' | 'max';
    /** Sent only when a call site actually chose a value; otherwise the provider's own
     *  default stands. The Gemini paths used to pin it to 0, which was right when they
     *  were written and is wrong now: Google's Gemini 3 guide asks for the default of
     *  1.0 and warns that below it a model may loop or degrade on reasoning, with no
     *  exception for deterministic extraction. Note what lowering it does NOT buy:
     *  raising it to 0.9 for askBard was probed against a real campaign and changed the
     *  register not at all, because what flattens prose in this loop is
     *  `responseJsonSchema`, not the sampler. No call site sets it today. */
    temperature?: number;
    /** Local context ceiling from the selected phase/model settings. */
    contextTokens?: number;
    requireToolUse?: boolean;
    requiredTools?: string[];
    unloadAfter?: boolean;
    maxToolCalls?: number;
    /** Minimum character length for named string fields in the final answer. A field shorter than
     *  its threshold is reported back to the model as a retry error — the same channel as
     *  `missingRequiredKeys` — so a placeholder answer (`narrative: "..."`) does not pass silently.
     *  Checked only against top-level string fields; absent or non-string fields are ignored. */
    minFieldLengths?: Record<string, number>;
    /** Domain-level checks applied to the final object after structural validation. Returning one
     *  or more issues sends the answer back through the run's existing retry loop; it does not
     *  create an additional phase or mutate model output behind its back. */
    outputValidator?: (output: any) => string[];
    /**
     * Durable state produced by a previous native agent run. Only the provider
     * that created it may consume it: provider-native histories are protocols,
     * not interchangeable transcripts.
     */
    checkpoint?: AgentCheckpoint | null;
    /** Persist a paid turn before another provider call is allowed to start. */
    onCheckpoint?: (checkpoint: AgentCheckpoint) => void | Promise<void>;
}

/**
 * What a run spent, in the shape the call site turns into money.
 *
 * Every field is required, and that is the point. Four paths reach a provider and each used to
 * build this object by hand; two of them silently omitted `cached`, so a discount the table had
 * already paid for was never credited — about 188.000 tokens on one measured session, billed at
 * the full rate. A shape that cannot be under-filled, plus `addAgentUsage` below, is what stops
 * the fifth path from doing it again.
 *
 * `cached` is a **subset** of `input`, never an addition to it: that is how every provider reports
 * it (Gemini's `cachedContentTokenCount` inside `promptTokenCount`, OpenAI's
 * `prompt_tokens_details.cached_tokens` inside `prompt_tokens`, Anthropic's
 * `cache_read_input_tokens` inside its input count), and `services/pricingSource.ts#costUsdFor`
 * prices it on that assumption.
 *
 * Not read anywhere yet, and worth knowing before someone turns it on: Anthropic bills cache
 * *writes* at 1,25× input and reports them in `cache_creation_input_tokens`. Today that field is
 * always zero because nothing here sets a `cache_control` marker. The day something does, it
 * becomes a charge nobody records — the same shape as the Gemini cache creation that went
 * unlogged until it was caught by hand.
 */
export interface AgentUsage {
    input: number;
    output: number;
    inputChars: number;
    outputChars: number;
    cached: number;
}

/** A fresh accumulator. `inputChars` is the caller's, because each path prompts differently. */
export function newAgentUsage(inputChars: number): AgentUsage {
    return { input: 0, output: 0, inputChars, outputChars: 0, cached: 0 };
}

/**
 * Folds one provider reply into the accumulator.
 *
 * `reported` demands all three counts rather than accepting partials: a path that has not decided
 * where its provider puts the cached figure has to say so with an explicit `cached: 0`, which is a
 * visible claim instead of an omission that reads the same way.
 */
export function addAgentUsage(
    usage: AgentUsage,
    reported: { input: number; output: number; cached: number },
    outputChars: number,
): void {
    usage.input += reported.input;
    usage.output += reported.output;
    usage.cached += reported.cached;
    usage.outputChars += outputChars;
}

export interface AgentRunResult {
    output: any | null;
    transcript: any[];
    turns: number;
    usage: AgentUsage;
    /** Last durable point, including a completed answer when one was written. */
    checkpoint?: AgentCheckpoint;
    /**
     * Tools that threw during the run, by name, once each.
     *
     * A failed tool is reported to the model as `{error: …}` and the run carries on,
     * which is right — one dead source should not lose the work of the others. What was
     * missing is any way for the **caller** to know it happened, and that gap had a
     * measured cost: a 429 on the embedding quota made the campaign's memory answer
     * «nothing», the scene agent concluded the moment was unrecorded, and that verdict
     * was cached and drawn. An answer assembled over a broken source is not the same
     * claim as an answer assembled over a whole one, and only the caller can decide
     * what to do about the difference.
     */
    toolFailures?: string[];
}

/**
 * The exact resumable state of a provider-native agent conversation.
 *
 * Gemini's `Content[]` and `Part[]` are deliberately kept as JSON values here
 * rather than flattened into our debug transcript. Function-call ids, thought
 * signatures and function responses are part of Gemini's protocol; translating
 * them to a generic message format would make a checkpoint look portable while
 * quietly changing the next request.
 */
export interface GeminiAgentCheckpoint {
    version: 1;
    format: 'gemini-chat';
    provider: 'gemini';
    model: string;
    state: 'continue' | 'complete';
    history: any[];
    nextMessage?: string | any[];
    output?: any;
    usedTools: string[];
    toolCallCount: number;
    finalWithoutTools: boolean;
    /** The model called a tool after being told the budget was spent: the cache has to go. */
    calledPastBudget?: boolean;
    turns: number;
    transcript: any[];
    /** Usage received since this invocation started, for crash-safe accounting. */
    usage: AgentUsage;
    /** Set after that usage has been appended to the ledger on a failed attempt. */
    usageAccounted?: boolean;
    /** Whether the history depended on a Gemini cachedContent resource. */
    cacheBacked: boolean;
}

export interface AnthropicAgentCheckpoint {
    version: 1;
    format: 'anthropic-messages';
    provider: 'anthropic';
    model: string;
    state: 'continue' | 'complete';
    /** Exact Messages API payload, including tool_use/tool_result blocks. */
    messages: any[];
    output?: any;
    usedTools: string[];
    toolCallCount: number;
    finalWithoutTools: boolean;
    turns: number;
    transcript: any[];
    usage: AgentUsage;
    usageAccounted?: boolean;
}

export interface OpenAICompatibleAgentCheckpoint {
    version: 1;
    format: 'openai-compatible';
    provider: 'openai' | 'ollama';
    model: string;
    state: 'continue' | 'complete';
    /** Exact Chat Completions messages, including tool_call_id replies. */
    messages: any[];
    output?: any;
    usedTools: string[];
    toolCallCount: number;
    finalWithoutTools: boolean;
    schemaRetried: boolean;
    turns: number;
    usage: AgentUsage;
    usageAccounted?: boolean;
}

export interface CodeAgentCheckpoint {
    version: 1;
    format: 'programmatic-code';
    provider: AIProvider;
    model: string;
    state: 'execute' | 'continue' | 'complete';
    prompt: string;
    /** Present when the paid model reply still has to be executed locally. */
    pendingCode?: string;
    pendingContent?: string;
    pendingThinking?: string;
    output?: any;
    transcript: any[];
    turns: number;
    usage: AgentUsage;
    usageAccounted?: boolean;
}

/**
 * The resumable state of a run on the Interactions transport.
 *
 * Shorter than its `gemini-chat` twin by the whole conversation, and that is the
 * point rather than an economy: the history lives on Google's side, and
 * `interactionId` is the handle to it. What stays here is only what this loop
 * counts and Google does not — the tool budget, which tools were used, whether the
 * budget has been closed — plus the usage, for the same crash-safe accounting.
 *
 * The trade is real and worth naming: a checkpoint that points at server state is
 * only as durable as that state. `store` has a retention of its own, so a job
 * parked for longer than that starts over from the prompt rather than continuing.
 */
export interface GeminiInteractionsCheckpoint {
    version: 1;
    format: 'gemini-interactions';
    provider: 'gemini';
    model: string;
    state: 'continue' | 'complete';
    interactionId: string | null;
    /** Every interaction this run stored, deleted once the answer is safe. */
    storedIds?: string[];
    nextInput?: string | any[];
    output?: any;
    usedTools: string[];
    toolCallCount: number;
    finalWithoutTools: boolean;
    /** The model called a tool after being told the budget was spent: tool_choice goes to `none`. */
    calledPastBudget?: boolean;
    turns: number;
    transcript: any[];
    usage: AgentUsage;
    usageAccounted?: boolean;
}

export type AgentCheckpoint =
    | GeminiAgentCheckpoint
    | GeminiInteractionsCheckpoint
    | AnthropicAgentCheckpoint
    | OpenAICompatibleAgentCheckpoint
    | CodeAgentCheckpoint;

/**
 * Usage from provider replies that existed before a later turn failed.
 *
 * A multi-turn agent can pay for a tool request and then lose the following
 * answer to a 503. Throwing only the provider error erased the paid first turn,
 * so the durable job restarted it and the ledger called the whole attempt free.
 * Carrying the accumulator on the error lets callers record the partial work
 * and, crucially, refuse a replay that has no durable conversation checkpoint.
 */
export interface AgentProgressError extends Error {
    agentUsage?: AgentUsage;
    agentCheckpoint?: AgentCheckpoint;
}

export function agentUsageFromError(error: unknown): AgentUsage | null {
    const usage = error && typeof error === 'object'
        ? (error as AgentProgressError).agentUsage
        : null;
    return usage && (usage.input > 0 || usage.output > 0) ? usage : null;
}

export function attachAgentUsage<T>(error: T, usage: AgentUsage): T {
    if (!error || typeof error !== 'object' || (usage.input === 0 && usage.output === 0)) return error;
    (error as unknown as AgentProgressError).agentUsage = { ...usage };
    return error;
}

export function agentCheckpointFromError(error: unknown): AgentCheckpoint | null {
    const checkpoint = error && typeof error === 'object'
        ? (error as AgentProgressError).agentCheckpoint
        : null;
    return checkpoint?.version === 1 ? checkpoint : null;
}

export function attachAgentCheckpoint<T>(error: T, checkpoint: AgentCheckpoint | undefined): T {
    if (!error || typeof error !== 'object' || !checkpoint) return error;
    (error as unknown as AgentProgressError).agentCheckpoint = checkpoint;
    return error;
}

function preserveAgentUsage(source: unknown, target: unknown): void {
    const usage = agentUsageFromError(source);
    if (usage) attachAgentUsage(target, usage);
    const checkpoint = agentCheckpointFromError(source);
    if (checkpoint) attachAgentCheckpoint(target, checkpoint);
}

function buildNativeTools(tools: AgentTool[]): any[] {
    return tools.map(tool => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description,
            parameters: {
                type: 'object',
                properties: Object.fromEntries(
                    Object.entries(tool.parameters).map(([name, description]) => [
                        name,
                        { type: 'string', description }
                    ])
                ),
                required: Object.keys(tool.parameters).filter(name => !['limit', 'chars'].includes(name)),
                additionalProperties: false
            }
        }
    }));
}

/**
 * The Ollama node this run talks to.
 *
 * `resolved` is the address the route already picked for the table
 * (`creds.baseUrl`, from `resolveOllamaBaseUrl`, which honours the guild's
 * `ollama.remoteUrl`). It wins over everything: without it this function fell
 * back to the instance's `ai.config.json`, so a table that set its own PC in
 * the settings page had the whole agentic flow sent to the operator's node —
 * `http://ollama:11434` on a Docker install, which resolves nowhere else.
 */
async function getOllamaNativeBaseUrl(resolved?: string): Promise<string> {
    // loadAiConfig is cached internally: calling it again here costs nothing.
    const cfg = loadAiConfig();
    const override = process.env.OLLAMA_NATIVE_BASE_URL;
    if (override) return stripV1Suffix(override).replace(/\/$/, '');
    if (resolved) return stripV1Suffix(resolved).replace(/\/$/, '');

    for (const url of [cfg.ollama.remoteUrl, cfg.ollama.localUrl]) {
        const baseUrl = stripV1Suffix(url).replace(/\/$/, '');
        if (await checkOllamaAlive(baseUrl)) return baseUrl;
    }

    return stripV1Suffix(cfg.ollama.remoteUrl).replace(/\/$/, '');
}

/**
 * The context window a run will actually be given, for callers that must size their prompt before
 * making the call. Non-Ollama providers keep the historical constant: their prompt caps were tuned
 * against it, and their real window is orders of magnitude larger than anything it would bound.
 *
 * On Ollama this is the one place that **measures**: it loads the model at the best value known
 * for that node and steps down only if Ollama spilled layers to CPU. That load is the one the run
 * was about to do anyway, so the measurement is close to free — and it is deliberately not inside
 * `resolveAgentNumCtx`, which `runAgent` calls once per fragment (4xN times a session) and must
 * stay a plain lookup.
 *
 * `AGENTIC_LOCAL_CONTEXT_PROBE=false` skips the load and resolves from the stored value alone.
 */
// Re-exported from where it now lives: it gates the measurement, and the
// resolver needs it too — and the resolver cannot import this file.
export { localContextProbeEnabled };


export async function agentContextWindow(
    provider: AIProvider,
    model: string,
    resolvedBaseUrl?: string,
    safeContextTokens?: number,
): Promise<number> {
    if (provider !== 'ollama') return DEFAULT_AGENT_NUM_CTX;
    const baseUrl = await getOllamaNativeBaseUrl(resolvedBaseUrl);

    let probeFailure: Error | undefined;
    if (localContextProbeEnabled()) {
        try {
            const architectural = await architecturalContextFor(model, baseUrl);
            await ensureMeasuredContext(baseUrl, model, DEFAULT_AGENT_NUM_CTX, { architectural });
        } catch (e: any) {
            probeFailure = e instanceof Error ? e : new Error(String(e));
            // Never let sizing take the run down: resolveAgentNumCtx below still answers.
            console.warn(`[Agent] Context probe skipped: ${e?.message || e}`);
        }
    }

    try {
        // `measureOnMiss: false`: the climb above is this function's own, and a
        // second one inside the resolver would only double the wait.
        return await resolveAgentNumCtx(model, baseUrl, safeContextTokens, { measureOnMiss: false });
    } catch (error) {
        if (probeFailure?.name === 'LocalModelNotInstalledError') throw probeFailure;
        throw error;
    }
}

/** Sampling temperature for the agentic loop: 0 unless `AGENTIC_TEMPERATURE` names another. */
function agentTemperature(): number {
    const raw = Number(process.env.AGENTIC_TEMPERATURE);
    return Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

async function unloadOllamaModel(model: string, resolvedBaseUrl?: string): Promise<void> {
    const cfg = loadAiConfig();
    // The table's own node first: on a Docker install the config URLs name the
    // operator's container, which is not where this model was ever loaded.
    const urls = [...new Set([resolvedBaseUrl, cfg.ollama.remoteUrl, cfg.ollama.localUrl].filter(Boolean) as string[])]
        .map(stripV1Suffix);

    for (const baseUrl of urls) {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000);
            await fetchWithoutDeadline(`${baseUrl}/api/generate`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model, prompt: '', stream: false, keep_alive: 0 }),
                signal: controller.signal
            });
            clearTimeout(timeoutId);
        } catch {
            // Best effort: an unload must not fail the pipeline.
        }
    }
}

export async function unloadAgentModel(model: string, resolvedBaseUrl?: string): Promise<void> {
    await unloadOllamaModel(model, resolvedBaseUrl);
}

export async function runAgent(options: AgentRunOptions): Promise<AgentRunResult> {
    // One switch to give every local phase the same thinking level, for measuring it.
    //
    // On the table's own machine «unset» is not neutral: it falls through to the model's own
    // default, and a hybrid reasoning model thinks until it stops wanting to. Measured on
    // 2026-09-05 with qwen36-moe-q4kxl on an RTX 5060 Ti, against a session of two sentences:
    // 18.332 generated tokens on one Analyst turn that never produced an answer, and 21.476 on
    // the quest lifecycle of a campaign whose open-quest list came back empty. The same Analyst
    // turn at `medium` cost 688.
    //
    // Read here rather than added as one env var per phase, because both the native loop below
    // and codeMode take this same field — and because acquiring a knob a phase at a time is how
    // the Analyst came to be the only one that had one. Unset changes nothing, a call site that
    // has chosen a level keeps it, and no level is written into the code as policy: what the
    // right one is per phase is exactly what there is no measurement for yet.
    const fleetEffort = process.env.AGENTIC_REASONING_EFFORT as AgentRunOptions['reasoningEffort'];
    if (fleetEffort && options.provider === 'ollama' && !options.reasoningEffort) {
        options = { ...options, reasoningEffort: fleetEffort };
    }

    // Programmatic tool calling: the model writes one script instead of negotiating turn by turn.
    // Checked before the provider dispatch because it replaces the loop itself, not the transport —
    // all five providers reach it through the single `generateText` dispatcher. Default is `json`:
    // a table that has chosen nothing keeps exactly the behaviour it had.
    if (agentToolCallingMode(options.scope) === 'code') {
        return await runCodeModeAgent(options);
    }

    // Gemini and Anthropic always use their respective native SDKs: uniform flows,
    // no opt-in via env var (the old AGENTIC_GEMINI_NATIVE_API has been removed).
    // Which of Gemini's two APIs answers is a different question, and that one IS the
    // table's: `chats` and `interactions` differ in what a request may carry, not only
    // in how it is spelled. Default `chats`, so a table that has chosen nothing keeps
    // the behaviour it had.
    if (options.provider === 'gemini') {
        try {
            return geminiTransport(options.scope) === 'interactions'
                ? await runGeminiInteractionsAgent(options)
                : await runGeminiNativeAgent(options);
        } catch (error) {
            const wrapped = asProviderCallError(options.provider, options.model, error) ?? error;
            preserveAgentUsage(error, wrapped);
            throw wrapped;
        }
    }
    if (options.provider === 'anthropic') {
        try {
            return await runAnthropicNativeAgent(options);
        } catch (error) {
            const wrapped = asProviderCallError(options.provider, options.model, error) ?? error;
            preserveAgentUsage(error, wrapped);
            throw wrapped;
        }
    }

    const resumed = (options.provider === 'openai' || options.provider === 'ollama')
        && options.checkpoint?.provider === options.provider
        && options.checkpoint.format === 'openai-compatible'
        && options.checkpoint.model === options.model
        && options.checkpoint.version === 1
        ? options.checkpoint
        : null;
    if (resumed?.state === 'complete') {
        return {
            output: resumed.output ?? null,
            transcript: resumed.messages,
            turns: resumed.turns,
            usage: resumed.usageAccounted ? newAgentUsage(0) : { ...resumed.usage },
            checkpoint: resumed,
        };
    }

    const toolsByName = new Map(options.tools.map(tool => [tool.name, tool]));
    const userPrompt = inlineCachedPrefix(options);
    const transcript: any[] = resumed?.messages ?? [
        { role: 'system', content: options.systemPrompt },
        { role: 'user', content: userPrompt }
    ];
    const usage = resumed
        ? (resumed.usageAccounted ? newAgentUsage(0) : { ...resumed.usage })
        : newAgentUsage(options.systemPrompt.length + userPrompt.length);
    let usedTool = Boolean(resumed?.usedTools.length);
    const usedTools = new Set<string>(resumed?.usedTools ?? []);
    let toolCallCount = resumed?.toolCallCount ?? 0;
    const nativeTools = buildNativeTools(options.tools);
    const useOllamaNativeApi = options.provider === 'ollama' && process.env.AGENTIC_OLLAMA_NATIVE_API !== 'false';
    const isCloudLegacyProvider = isPaidCloudProvider(options.provider);
    const effectiveMaxToolCalls = isCloudLegacyProvider
        ? parseInt(process.env.AGENTIC_GEMINI_MAX_TOOL_CALLS || String(options.maxToolCalls ?? 3), 10)
        : options.maxToolCalls;
    let finalWithoutTools = resumed?.finalWithoutTools ?? false;
    /**
     * One retry, and only one. The retry works by taking the tools away, which is what lets the
     * transport constrain the decoding — so if the shape is still wrong afterwards, the transport
     * ignored the schema and asking a third time would only burn turns. Accepting the second
     * answer is no worse than today, where a malformed one reaches a normaliser that reads what it
     * can and returns empty.
     */
    let schemaRetried = resumed?.schemaRetried ?? false;
    let completedTurns = resumed?.turns ?? 0;
    let lastCheckpoint: OpenAICompatibleAgentCheckpoint | undefined = resumed ?? undefined;
    const checkpointEnabled = Boolean(options.onCheckpoint || resumed);

    const checkpoint = async (
        state: 'continue' | 'complete',
        output?: any,
    ): Promise<OpenAICompatibleAgentCheckpoint | undefined> => {
        if (!checkpointEnabled || (options.provider !== 'openai' && options.provider !== 'ollama')) return undefined;
        const durable: OpenAICompatibleAgentCheckpoint = {
            version: 1,
            format: 'openai-compatible',
            provider: options.provider,
            model: options.model,
            state,
            messages: structuredClone(transcript),
            ...(state === 'complete' ? { output } : {}),
            usedTools: [...usedTools],
            toolCallCount,
            finalWithoutTools,
            schemaRetried,
            turns: completedTurns,
            usage: { ...usage },
            usageAccounted: false,
        };
        lastCheckpoint = durable;
        try {
            await options.onCheckpoint?.(durable);
        } catch (error) {
            throw attachAgentUsage(attachAgentCheckpoint(error, durable), usage);
        }
        return durable;
    };

    // Resolved lazily and memoised for the whole run: every turn wants the same number, and the
    // node lookup behind it is only worth paying for once (and not at all for non-Ollama providers).
    let numCtxOnce: Promise<number> | null = null;
    const agentNumCtx = (): Promise<number> => {
        if (!numCtxOnce) {
            numCtxOnce = getOllamaNativeBaseUrl(options.creds.baseUrl)
                .then(baseUrl => resolveAgentNumCtx(options.model, baseUrl, options.contextTokens));
        }
        return numCtxOnce;
    };

    for (let turn = 0; turn < options.maxTurns; turn++) {
        const activeTools = finalWithoutTools ? [] : nativeTools;
        const requestOptions: any = {
            model: options.model,
            messages: transcript
        };

        if (activeTools.length > 0) {
            requestOptions.tools = activeTools;
            requestOptions.tool_choice = options.requireToolUse && !usedTool ? 'required' : 'auto';
            if (options.provider === 'openai' && isOpenAIReasoningModel(options.model)) {
                requestOptions.reasoning_effort = 'none';
            }
        }

        if (options.provider === 'openai' && options.jsonMode) {
            if (options.outputSchema) {
                // Structured Outputs: JSON Schema + strict mode (gpt-4o-2024-08-06+).
                // Replaces the old json_object, which only guaranteed valid JSON,
                // not adherence to the schema.
                requestOptions.response_format = {
                    type: 'json_schema',
                    json_schema: {
                        name: 'output',
                        strict: true,
                        schema: toFullyRequiredJsonSchema(options.outputSchema)
                    }
                };
            } else {
                // Fall back to the old JSON mode for calls without a schema.
                requestOptions.response_format = { type: 'json_object' };
            }
        } else if (options.provider === 'ollama') {
            const ctx = await agentNumCtx();
            // No `num_predict`: Ollama's own default (-1, generate until the context is full)
            // applies. There used to be a ceiling of min(32.768, ctx/2) here, a stop for the
            // repetition loop that made session 17's analyst emit 151.000 tokens over 71 minutes
            // against a real answer of ~20.000. It was removed because every model routed here now
            // reasons before it answers and pays the thinking out of that same count: what was
            // written as a limit on length had become a limit on thinking, and truncated the
            // answers it was meant to protect. A runaway is now invisible again until somebody
            // notices it by hand — an accepted risk, not an oversight.
            requestOptions.options = { num_ctx: ctx };
            // Structured Outputs: when no tools are active, the model
            // has to produce the final answer. We pass the full JSON schema
            // rather than the plain "json" string to guarantee adherence.
            if (options.jsonMode && activeTools.length === 0) {
                requestOptions.format = options.outputSchema || 'json';
            }        }

        let response: any;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                response = useOllamaNativeApi
                    ? await createOllamaNativeChatCompletion({
                        baseUrl: await getOllamaNativeBaseUrl(options.creds.baseUrl),
                        model: options.model,
                        messages: transcript,
                        tools: activeTools,
                        numCtx: await agentNumCtx(),
                        // Greedy is the right default for extraction, but it is the wrong regime
                        // for a reasoning model: Qwen 3.8 asks for 0.6 in thinking mode, and at
                        // temperature 0 with no repetition penalty a long thought is free to fall
                        // into a loop it can never leave. Overridable so a run can use the
                        // model's own recommendation without changing what every table gets.
                        temperature: options.temperature ?? agentTemperature(),
                        format: requestOptions.format,
                        toolChoice: requestOptions.tool_choice,
                        // `reasoningEffort` reaches Gemini/Anthropic/the non-agentic Ollama path
                        // (llm/generate.ts) but was never translated here: every agentic Ollama
                        // call kept thinking on regardless of the value passed. Same mapping as
                        // generate.ts: 'low' fully disables thinking, 'medium'/'high' pass through
                        // as Ollama's own `think` level strings (its `/api/chat` field, not a given
                        // model's chat-template vocabulary — confirmed live, see generate.ts).
                        ...(options.reasoningEffort === 'low' ? { think: false }
                            : options.reasoningEffort === 'medium' ? { think: 'medium' as const }
                            : options.reasoningEffort === 'high' ? { think: 'high' as const }
                            : options.reasoningEffort === 'max' ? { think: 'max' as const }
                            : {})
                    })
                    : await options.client.chat.completions.create(requestOptions);
                break;
            } catch (error: any) {
                const status = error?.status || error?.code;
                const retryable = status === 429 || (typeof status === 'number' && status >= 500);
                if (!retryable || attempt === 3) {
                    throw attachAgentUsage(attachAgentCheckpoint(
                        asProviderCallError(options.provider, options.model, error) ?? error,
                        lastCheckpoint,
                    ), usage);
                }
                const waitMs = attempt * 3000;
                console.warn(`[Agent:${options.name}] ⚠️ chiamata modello fallita (${status}); retry ${attempt}/3 tra ${waitMs}ms`);
                await new Promise(resolve => setTimeout(resolve, waitMs));
            }
        }
        const message = response.choices?.[0]?.message || {};
        const content = message.content || '';
        const toolCalls = message.tool_calls || [];

        transcript.push({
            role: 'assistant',
            content,
            ...(toolCalls.length ? { tool_calls: toolCalls } : {})
        });

        addAgentUsage(usage, {
            input: response.usage?.prompt_tokens || 0,
            output: response.usage?.completion_tokens || 0,
            // OpenAI's automatic prompt caching, reported inside prompt_tokens. This loop read
            // straight past it, so a discounted prompt was billed at the full rate on every
            // OpenAI agentic turn.
            cached: response.usage?.prompt_tokens_details?.cached_tokens || 0,
        }, content.length);
        completedTurns++;

        if (toolCalls.length > 0) {
            for (const call of toolCalls) {
                if (effectiveMaxToolCalls && toolCallCount >= effectiveMaxToolCalls) {
                    finalWithoutTools = true;
                    // Every tool_call_id MUST have a matching response, even when it was
                    // not executed (hard OpenAI constraint: "An assistant message with
                    // 'tool_calls' must be followed by tool messages responding to each
                    // tool_call_id" — a `break` here left the last tool_calls of a
                    // parallel batch unanswered, a 400 on every following turn).
                    // Same pattern already used in agent/anthropicNative.ts for the same case.
                    transcript.push({
                        role: 'tool',
                        tool_call_id: call.id,
                        tool_name: call.function?.name,
                        content: JSON.stringify({ error: TOOL_BUDGET_SPENT })
                    });
                    continue;
                }
                const name = call.function?.name;
                const tool = toolsByName.get(name);
                let args: Record<string, any> = {};
                try {
                    // The two APIs disagree on this field. OpenAI-compatible endpoints send the
                    // arguments as a JSON *string*; Ollama's native `/api/chat` sends the parsed
                    // **object**. Parsing the object as text threw inside safeJsonParse, was
                    // swallowed, and left `{}` — so on the local path every tool ran with no
                    // arguments at all: `search_session_rag` searched for nothing and
                    // `find_entities` answered `[]`, while the log cheerfully showed the call
                    // being made. Accept both shapes.
                    const raw = call.function?.arguments;
                    args = (typeof raw === 'string' ? safeJsonParse(raw) : raw) || {};
                } catch {
                    args = {};
                }
                console.log(`[Agent:${options.name}] 🔧 tool_call ${name} ${JSON.stringify(args).substring(0, 500)}`);

                if (!tool) {
                    transcript.push({
                        role: 'tool',
                        tool_call_id: call.id,
                        tool_name: name,
                        content: JSON.stringify({ error: unknownTool(name) })
                    });
                    continue;
                }

                try {
                    const result = await tool.run(args);
                    usedTool = true;
                    usedTools.add(name);
                    toolCallCount++;
                    // No arbitrary cap. A tool answers with what it found; cutting it is how the
                    // model came to believe the session says nothing about the crown it spends
                    // three hours on. The only real bound is the model's own window — a result
                    // larger than that is not a quality trade, it is a failed call — so the budget
                    // is a share of it, which on a 262k window never bites, and on a small one
                    // still keeps the loop alive.
                    const { content: resultText, count } = toolResultEnvelope(result);
                    // The preview is not decoration. A tool that fails here does not throw, it
                    // answers `[]` — and for months the only trace of `find_entities` returning
                    // nothing for an NPC that existed was a `2 chars` sliding past in the log.
                    // The arguments have always been printed; what came back was not.
                    console.log(`[Agent:${options.name}] ✅ tool_result ${name} ${count} risultati, ${resultText.length} chars ${resultText.substring(0, 300)}`);
                    transcript.push({
                        role: 'tool',
                        tool_call_id: call.id,
                        tool_name: name,
                        content: resultText
                    });
                } catch (error: any) {
                    console.warn(`[Agent:${options.name}] ⚠️ tool_error ${name}: ${error?.message || String(error)}`);
                    transcript.push({
                        role: 'tool',
                        tool_call_id: call.id,
                        tool_name: name,
                        content: JSON.stringify({ error: error?.message || String(error) })
                    });
                }
            }
            await checkpoint('continue');
            continue;
        }

        const parsed = safeJsonParse(content);
        if (!parsed || typeof parsed !== 'object') {
            transcript.push({
                role: 'user',
                content: JSON_ONLY
            });
            await checkpoint('continue');
            continue;
        }

        // A model that answers while it still has tool budget answers **unconstrained**: Ollama
        // will not enforce a schema on a request that carries tools (ollama/ollama#8095, closed
        // as "expected"), and this loop only drops the tools once the budget is spent. Measured on
        // session 1: the quest-lifecycle agent used two of its three calls, answered with the third
        // still available, and filed its decisions under `quest_updates`. `normalizeLifecycleOutput`
        // reads `decisions`, found none, and the whole extraction was lost on a key name.
        //
        // Spending the budget is what turns constrained decoding on, so that is what a missing key
        // buys: one extra generation, and only when the shape is actually wrong.
        //
        // Provider-agnostic on purpose, but honest about what it delivers. On `openai` the schema
        // is already enforced strictly and this never fires. On a `:cloud` model reached through
        // an Ollama node the schema is accepted and not enforced — measured: the node returns 200
        // and the model answers its own shape — so there the retry is a clearer request and
        // nothing more.
        //
        // **The tool gates come first, and the first version of this got that wrong.** Correcting
        // the shape works by taking the tools away, so running it before those gates left the loop
        // demanding a tool the model could no longer call: on session 2 the quest agent had its key
        // fixed, was then told «you produced the final JSON without using a tool», and repeated the
        // corrected answer until the turns ran out. The wrong key was fixed and the result was lost
        // anyway. A shape is only worth correcting on an answer that would otherwise be accepted.
        const toolGatesSatisfied = !(options.requireToolUse && !usedTool)
            && (options.requiredTools || []).every(toolName => usedTools.has(toolName));
        // Gated on "not a tool request", not on "action is 'final' or absent": a domain schema can
        // (and quest-lifecycle's does) have its own top-level `action` field — CREATE/STATUS_CHANGE/
        // NO_CHANGE — which collided with this loop's control-plane sentinel of the same name. The
        // model answered with its best guess at the schema shape (flat, `action` at top level, no
        // `decisions` key), and because `action` held "CREATE" rather than 'final'/absent, this
        // check never ran: every turn fell straight into the generic "azione non valida" branch far
        // below, which says nothing about the actual shape problem, and the agent burned its whole
        // turn budget re-wording the same wrong guess before falling back to the non-agentic path.
        // Anything that is not a well-formed `{"action":"tool","tool":"<name>"}` request is a
        // candidate final answer, whatever its own `action` field happens to say.
        const looksLikeToolRequest = parsed.action === 'tool' && typeof parsed.tool === 'string';
        if (!looksLikeToolRequest && options.outputSchema && !schemaRetried && toolGatesSatisfied) {
            const missing = missingRequiredKeys(options.outputSchema, parsed);
            if (missing.length > 0) {
                schemaRetried = true;
                finalWithoutTools = true;
                console.warn(`[Agent:${options.name}] ⚠️ risposta senza ${missing.join(', ')}; richiedo senza tool, con lo schema imposto`);
                transcript.push({
                    role: 'user',
                    content: missingSchemaKeys(missing)
                });
                await checkpoint('continue');
                continue;
            }
        }

        if (parsed.action === 'final') {
            if (options.requireToolUse && !usedTool) {
                transcript.push({
                    role: 'user',
                    content: TOOL_REQUIRED_FIRST
                });
                await checkpoint('continue');
                continue;
            }
            const missingTools = (options.requiredTools || []).filter(toolName => !usedTools.has(toolName));
            if (missingTools.length > 0) {
                transcript.push({
                    role: 'user',
                    content: missingRequiredTools(missingTools)
                });
                await checkpoint('continue');
                continue;
            }
            // `parsed.output || {}` threw the answer away whenever the model signalled the end
            // and put the payload at the top level — `{"action":"final","present_npcs":[…]}` —
            // instead of nesting it under `output`. Both shapes are the model saying the same
            // thing, and the wrapper is our convention, not something the schema states. The
            // discarded case returned `{}`, which the Analyst reads as "no useful signal" and
            // answers by falling back to the legacy path: a whole extraction, generated and
            // paid for, silently replaced by a second run.
            const finalOutput = parsed.output ?? withoutAction(parsed);
            const contentIssues = validateAgentOutputContent(options, finalOutput);
            if (contentIssues.length > 0) {
                transcript.push({
                    role: 'user',
                    content: incompleteAnswer(contentIssues)
                });
                await checkpoint('continue');
                continue;
            }
            if (options.provider === 'ollama' && (options.unloadAfter || process.env.OLLAMA_UNLOAD_AFTER_AGENT === 'true')) {
                await unloadOllamaModel(options.model, options.creds.baseUrl);
            }
            const finalCheckpoint = await checkpoint('complete', finalOutput);
            return {
                output: finalOutput,
                transcript,
                turns: completedTurns,
                usage,
                ...(finalCheckpoint ? { checkpoint: finalCheckpoint } : {}),
            };
        }

        if (!parsed.action) {
            if (options.requireToolUse && !usedTool) {
                transcript.push({
                    role: 'user',
                    content: FINAL_WITHOUT_TOOLS
                });
                await checkpoint('continue');
                continue;
            }
            const missingTools = (options.requiredTools || []).filter(toolName => !usedTools.has(toolName));
            if (missingTools.length > 0) {
                transcript.push({
                    role: 'user',
                    content: missingRequiredTools(missingTools)
                });
                await checkpoint('continue');
                continue;
            }
            const contentIssues = validateAgentOutputContent(options, parsed);
            if (contentIssues.length > 0) {
                transcript.push({
                    role: 'user',
                    content: incompleteAnswer(contentIssues)
                });
                await checkpoint('continue');
                continue;
            }
            if (options.provider === 'ollama' && (options.unloadAfter || process.env.OLLAMA_UNLOAD_AFTER_AGENT === 'true')) {
                await unloadOllamaModel(options.model, options.creds.baseUrl);
            }
            const finalCheckpoint = await checkpoint('complete', parsed);
            return {
                output: parsed,
                transcript,
                turns: completedTurns,
                usage,
                ...(finalCheckpoint ? { checkpoint: finalCheckpoint } : {}),
            };
        }

        if (parsed.action !== 'tool' || typeof parsed.tool !== 'string') {
            transcript.push({
                role: 'user',
                content: INVALID_ACTION
            });
            await checkpoint('continue');
            continue;
        }

        const tool = toolsByName.get(parsed.tool);
        if (!tool) {
            transcript.push({
                role: 'user',
                content: JSON.stringify({ tool: parsed.tool, error: unknownTool() })
            });
            await checkpoint('continue');
            continue;
        }

        try {
            const result = await tool.run(parsed.args || {});
            usedTool = true;
            transcript.push({
                role: 'user',
                content: JSON.stringify({
                    tool: parsed.tool,
                    result
                })
            });
        } catch (error: any) {
            transcript.push({
                role: 'user',
                content: JSON.stringify({
                    tool: parsed.tool,
                    error: error?.message || String(error)
                })
            });
        }
        await checkpoint('continue');
    }

    if (options.provider === 'ollama' && (options.unloadAfter || process.env.OLLAMA_UNLOAD_AFTER_AGENT === 'true')) {
        await unloadOllamaModel(options.model, options.creds.baseUrl);
    }

    return {
        output: null,
        transcript,
        turns: completedTurns,
        usage,
        ...(lastCheckpoint ? { checkpoint: lastCheckpoint } : {}),
    };
}
