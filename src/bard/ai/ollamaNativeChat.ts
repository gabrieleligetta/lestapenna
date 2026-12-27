import { safeJsonParse } from '../helpers';
import { postJsonLinesWithoutDeadline, postJsonWithoutDeadline } from './localTransport';

export interface OllamaNativeChatParams {
    baseUrl: string;
    model: string;
    messages: any[];
    numCtx: number;
    tools?: any[];
    format?: string | Record<string, any>;
    toolChoice?: string;
    temperature?: number;
    numPredict?: number;
    // Ollama's own `/api/chat` validates this field itself before it ever reaches a model's chat
    // template — confirmed by a live 400: `invalid think value: "xhigh" (must be "high", "medium",
    // "low", "max", true, or false)`. That is Ollama's generic contract, translated internally per
    // model; a model card's own vocabulary for its levels (Unsloth documents Qwen3.8 as
    // low/medium/xhigh/none) describes a different layer and is not what this field accepts.
    think?: boolean | 'low' | 'medium' | 'high' | 'max';
    /**
     * Ask for the top-N alternatives at every generated token position (`logprobs` + `top_logprobs`
     * on `/api/chat`, valid 0..20). It is what lets a caller read a decision off the distribution
     * instead of trusting a number the model writes about itself.
     *
     * Only this endpoint returns them. Measured 2026-09-21 against the table PC (Ollama 0.34.2,
     * Qwen3.8-27B IQ3_S): Ollama *Cloud* answers `"logprobs": null` to the identical request, so a
     * caller must treat their absence as normal and fall back rather than fail.
     */
    logprobs?: number;
    keepAlive?: string | number;
    /** Override the env-controlled diagnostic stream, mainly for tests. */
    diagnosticStream?: boolean;
    streamHeartbeatMs?: number;
    streamStallMs?: number;
    streamMaxMs?: number;
    /**
     * Opt-in diagnostic only: log at most this many characters from the new thinking emitted
     * since the previous heartbeat. Zero keeps reasoning private and preserves the old logs.
     */
    streamThinkingPreviewChars?: number;
}

function envFlag(name: string): boolean {
    return /^(1|true|yes|on)$/i.test(process.env[name] || '');
}

function positiveEnvMs(name: string, fallback: number): number {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** Ollama's native endpoint wants tool arguments as objects and no OpenAI call ids. */
function sanitizeMessages(messages: any[]): any[] {
    return messages.map(message => {
        if (message.role === 'tool') {
            return {
                role: 'tool',
                content: message.content || '',
                ...(message.tool_name ? { tool_name: message.tool_name } : {})
            };
        }
        if (message.role === 'assistant') {
            return {
                role: 'assistant',
                content: message.content || '',
                ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {})
            };
        }
        return { role: message.role, content: message.content || '' };
    });
}

/**
 * One native Ollama chat request, adapted to the small OpenAI-shaped response the callers use.
 *
 * This is not interchangeable with `/v1/chat/completions`: Ollama's compatibility endpoint has
 * no OpenAI field for a context window and ignores the native `options` object. Only `/api/chat`
 * accepts `options.num_ctx`, so every local call that depends on the measured window must pass
 * through here — agentic and non-agentic alike.
 */
export async function createOllamaNativeChatCompletion(params: OllamaNativeChatParams): Promise<any> {
    if (!params.baseUrl) throw new Error('Ollama native chat requires a resolved base URL');

    // The adaptive-KV llama.cpp fork is served by `llama-server`, not Ollama. Bench runs can point
    // the exact same agent loop at that already-loaded model through its OpenAI-compatible endpoint
    // without pretending it implements `/api/chat`. This is deliberately an explicit process env:
    // tenant configuration keeps describing the table's normal Ollama node, while a one-off kernel
    // comparison opts into the fork and cannot accidentally become a production route.
    const llamaCppBaseUrl = process.env.LLAMA_CPP_CHAT_BASE_URL?.replace(/\/v1\/?$/, '').replace(/\/+$/, '');
    if (llamaCppBaseUrl) {
        return createLlamaCppChatCompletion(llamaCppBaseUrl, params);
    }

    const baseUrl = params.baseUrl.replace(/\/v1\/?$/, '').replace(/\/+$/, '');
    const options: Record<string, number> = { num_ctx: params.numCtx };
    if (params.temperature !== undefined) options.temperature = params.temperature;
    if (params.numPredict !== undefined) options.num_predict = params.numPredict;

    const diagnosticStream = params.diagnosticStream ?? envFlag('OLLAMA_DIAGNOSTIC_STREAM');
    const body: any = {
        model: params.model,
        messages: sanitizeMessages(params.messages),
        stream: diagnosticStream,
        options,
        keep_alive: params.keepAlive ?? process.env.OLLAMA_KEEP_ALIVE ?? '60m'
    };
    if (params.tools?.length) body.tools = params.tools;
    if (params.format) body.format = params.format;
    if (params.think !== undefined) body.think = params.think;
    if (params.logprobs) {
        body.logprobs = true;
        body.top_logprobs = params.logprobs;
    }
    // Kept as an explicit, measured-later field. Unknown fields are ignored by Ollama, while the
    // prompt still enforces required tool use for builds that do not implement it.
    if (params.toolChoice) body.tool_choice = params.toolChoice;

    if (diagnosticStream) {
        return createStreamingCompletion(`${baseUrl}/api/chat`, body, params);
    }

    const response = await postJsonWithoutDeadline(`${baseUrl}/api/chat`, body);
    if (!response.ok) {
        const error = new Error(`Ollama native chat HTTP ${response.status}: ${response.text}`) as Error & { status?: number };
        error.status = response.status;
        throw error;
    }

    const json = safeJsonParse(response.text);
    if (!json || typeof json !== 'object') {
        throw new Error('Ollama native chat returned invalid JSON');
    }

    return {
        // Preserve Ollama's stop condition in the OpenAI-shaped response. In particular,
        // `length` must not be lost: a thinking model can consume num_predict before it emits
        // its final JSON, leaving an empty message that callers would otherwise turn into `{}`.
        choices: [{ message: json.message || {}, finish_reason: json.done_reason || null }],
        // Ollama puts these at the top level, not under the choice; keep them reachable without
        // inventing a second response shape for the one caller that asks.
        ...(json.logprobs ? { logprobs: json.logprobs } : {}),
        usage: {
            prompt_tokens: json.prompt_eval_count || 0,
            completion_tokens: json.eval_count || 0
        }
    };
}

/** Adapt Ollama-native options to llama-server's OpenAI-compatible chat endpoint. */
async function createLlamaCppChatCompletion(baseUrl: string, params: OllamaNativeChatParams): Promise<any> {
    const body: any = {
        model: params.model,
        messages: params.messages,
        stream: false,
        cache_prompt: true,
    };
    if (params.tools?.length) body.tools = params.tools;
    if (params.toolChoice) body.tool_choice = params.toolChoice;
    if (params.temperature !== undefined) body.temperature = params.temperature;
    if (params.numPredict !== undefined) body.max_tokens = params.numPredict;

    // llama-server exposes the same phase distinction through the OpenAI `reasoning_effort`
    // field. Omitted stays the model/template default; Ollama's explicit false maps to `none`.
    //
    // Unlike Ollama, which remaps onto its own vocabulary, llama-server hands the string to the
    // model's Jinja chat template, so the accepted values are the model's. Qwen 3.8 raises on
    // anything outside its own set: `Unexpected reasoning effort high. Supported types are xhigh
    // (default), medium, and low.` — a 500, not a 400. Our top two levels therefore both mean
    // that model's top level.
    // ponytail: one map for the template we serve; read the supported list off the exception if a
    // second architecture ever disagrees.
    const LLAMA_CPP_EFFORT: Record<string, string> = { low: 'low', medium: 'medium', high: 'xhigh', max: 'xhigh' };
    if (params.think === false) body.reasoning_effort = 'none';
    else if (typeof params.think === 'string') body.reasoning_effort = LLAMA_CPP_EFFORT[params.think] ?? params.think;

    if (params.format === 'json') {
        body.response_format = { type: 'json_object' };
    } else if (params.format && typeof params.format === 'object') {
        body.response_format = {
            type: 'json_schema',
            json_schema: { name: 'output', strict: true, schema: params.format }
        };
    }

    // Same opt-in diagnostic as the Ollama branch, and needed more here: a reasoning model on a
    // full window can spend twenty minutes inside one call, and from outside a long thought is
    // indistinguishable from a loop. Streaming only changes how the answer arrives — it is
    // accumulated and handed to the agent exactly as the buffered path would.
    if (params.diagnosticStream ?? envFlag('OLLAMA_DIAGNOSTIC_STREAM')) {
        return createStreamingCompletion(
            `${baseUrl}/v1/chat/completions`,
            { ...body, stream: true, stream_options: { include_usage: true } },
            params,
            'sse',
        );
    }

    const response = await postJsonWithoutDeadline(`${baseUrl}/v1/chat/completions`, body);
    if (!response.ok) {
        const error = new Error(`llama.cpp chat HTTP ${response.status}: ${response.text}`) as Error & { status?: number };
        error.status = response.status;
        throw error;
    }

    const json = safeJsonParse(response.text);
    if (!json || typeof json !== 'object' || !Array.isArray(json.choices)) {
        throw new Error('llama.cpp chat returned invalid JSON');
    }
    return json;
}

/**
 * Merge one OpenAI streaming `tool_calls` delta into the accumulator.
 *
 * SSE splits a single call across chunks — the id and name arrive once, the arguments in pieces —
 * and only `index` ties them together. Concatenating in arrival order instead would interleave two
 * parallel calls into one unparseable argument string.
 */
function mergeToolCallDelta(into: any[], delta: any[]): void {
    for (const part of delta) {
        const at = typeof part.index === 'number' ? part.index : into.length;
        const target = into[at] ?? (into[at] = { index: at, type: 'function', function: { name: '', arguments: '' } });
        if (part.id) target.id = part.id;
        if (part.type) target.type = part.type;
        if (part.function?.name) target.function.name = part.function.name;
        if (typeof part.function?.arguments === 'string') target.function.arguments += part.function.arguments;
    }
}

/**
 * `ndjson` is Ollama's own `/api/chat`; `sse` is the OpenAI-compatible endpoint that llama-server
 * speaks. One heartbeat, one bounded thinking preview, one stall watchdog for both — the diagnostic
 * is worth having precisely on the long local runs, and those are the ones served by the fork.
 */
async function createStreamingCompletion(
    url: string,
    body: any,
    params: OllamaNativeChatParams,
    wire: 'ndjson' | 'sse' = 'ndjson',
): Promise<any> {
    const startedAt = Date.now();
    const heartbeatMs = params.streamHeartbeatMs ?? positiveEnvMs('OLLAMA_STREAM_HEARTBEAT_MS', 30_000);
    // Zero/empty means diagnostics only. Set this explicitly when a stalled stream must fail.
    const stallMs = params.streamStallMs ?? positiveEnvMs('OLLAMA_STREAM_STALL_MS', 0);
    const maxMs = params.streamMaxMs ?? positiveEnvMs('OLLAMA_STREAM_MAX_MS', 0);
    const thinkingPreviewChars = params.streamThinkingPreviewChars ?? (
        envFlag('OLLAMA_STREAM_LOG_THINKING')
            ? positiveEnvMs('OLLAMA_STREAM_THINKING_PREVIEW_CHARS', 1_200)
            : 0
    );
    const controller = new AbortController();
    const message: any = { role: 'assistant', content: '' };
    const toolCalls: any[] = [];
    let thinking = '';
    let lastThinkingPreviewAt = 0;
    let chunks = 0;
    let lastProgressAt = startedAt;
    let finalChunk: any = null;

    console.log(
        `[Ollama/Stream] ▶️ diagnostica attiva · heartbeat ${heartbeatMs}ms` +
        `${stallMs ? ` · stall ${stallMs}ms` : ' · stall disattivato'}` +
        `${maxMs ? ` · max ${maxMs}ms` : ' · limite tempo disattivato'}` +
        `${thinkingPreviewChars ? ` · thinking preview ${thinkingPreviewChars} chars` : ''}`
    );

    // The preview is deliberately incremental, bounded and JSON-escaped. Incremental means the
    // log can be followed live without repeating an ever-growing tail; bounded means a runaway
    // reasoning loop cannot turn diagnostics into another resource problem; JSON escaping keeps
    // model-produced newlines/control characters from forging log entries. This may contain table
    // transcript data, so it is strictly opt-in and disabled by default.
    const logThinkingDelta = (): void => {
        if (!thinkingPreviewChars || thinking.length <= lastThinkingPreviewAt) return;
        const delta = thinking.slice(lastThinkingPreviewAt);
        lastThinkingPreviewAt = thinking.length;
        const omitted = Math.max(0, delta.length - thinkingPreviewChars);
        const preview = delta.slice(-thinkingPreviewChars);
        console.log(
            `[Ollama/Thinking] Δ ${delta.length} chars` +
            `${omitted ? ` (${omitted} iniziali omessi)` : ''}: ${JSON.stringify(preview)}`
        );
    };
    const heartbeat = setInterval(() => {
        const now = Date.now();
        const idleMs = now - lastProgressAt;
        console.log(
            `[Ollama/Stream] ⏳ ${Math.floor((now - startedAt) / 1000)}s · ` +
            `${chunks} chunk · output ${message.content.length} chars · thinking ${thinking.length} chars · ` +
            `ultimo avanzamento ${Math.floor(idleMs / 1000)}s fa`
        );
        logThinkingDelta();
        if (stallMs && idleMs >= stallMs) {
            controller.abort(new Error(`Ollama diagnostic stream stalled for ${idleMs}ms`));
        }
    }, heartbeatMs);
    const maxTimer = maxMs ? setTimeout(() => {
        controller.abort(new Error(`Ollama diagnostic stream exceeded absolute limit of ${maxMs}ms`));
    }, maxMs) : null;

    try {
        const response = await postJsonLinesWithoutDeadline(url, body, rawLine => {
            let line = rawLine.trim();
            if (wire === 'sse') {
                // Comments, blank separators and the terminator carry no payload.
                if (!line || line.startsWith(':')) return;
                if (!line.startsWith('data:')) return;
                line = line.slice(5).trim();
                if (line === '[DONE]') return;
            }

            const json = safeJsonParse(line);
            if (!json || typeof json !== 'object') {
                throw new Error(`Ollama native chat returned an invalid ${wire.toUpperCase()} chunk after ${chunks} chunks`);
            }
            if (json.error) {
                const detail = typeof json.error === 'string' ? json.error : JSON.stringify(json.error);
                throw new Error(`Ollama native chat stream error: ${detail}`);
            }

            chunks++;
            lastProgressAt = Date.now();

            if (wire === 'sse') {
                const choice = json.choices?.[0];
                const fragment = choice?.delta || {};
                if (typeof fragment.content === 'string') message.content += fragment.content;
                // llama-server emits the thinking of a reasoning model here; some builds use
                // `thinking` instead. Both are the same stream, so accumulate either.
                const reasoning = fragment.reasoning_content ?? fragment.thinking;
                if (typeof reasoning === 'string') thinking += reasoning;
                if (Array.isArray(fragment.tool_calls)) mergeToolCallDelta(toolCalls, fragment.tool_calls);
                if (fragment.role) message.role = fragment.role;
                // Usage rides a trailing chunk with no choices, so keep both halves.
                if (choice?.finish_reason) finalChunk = { ...(finalChunk || {}), done_reason: choice.finish_reason };
                if (json.usage) finalChunk = { ...(finalChunk || {}), usage: json.usage };
                return;
            }

            const fragment = json.message || {};
            if (typeof fragment.content === 'string') message.content += fragment.content;
            if (typeof fragment.thinking === 'string') thinking += fragment.thinking;
            if (Array.isArray(fragment.tool_calls)) toolCalls.push(...fragment.tool_calls);
            if (fragment.role) message.role = fragment.role;
            if (json.done) finalChunk = json;
        }, { signal: controller.signal });

        if (!response.ok) {
            const error = new Error(`Ollama native chat HTTP ${response.status}: ${response.text}`) as Error & { status?: number };
            error.status = response.status;
            throw error;
        }
        if (!finalChunk) {
            throw new Error(`Ollama native chat stream ended without a final done chunk (${chunks} chunks)`);
        }

        // A short generation may finish before the first heartbeat; do not lose its only preview.
        logThinkingDelta();
        if (thinking) message.thinking = thinking;
        // Index-keyed merging can leave holes if a build numbers its calls sparsely.
        const merged = toolCalls.filter(Boolean);
        if (merged.length) message.tool_calls = merged;
        const promptTokens = finalChunk.usage?.prompt_tokens ?? finalChunk.prompt_eval_count ?? 0;
        const outputTokens = finalChunk.usage?.completion_tokens ?? finalChunk.eval_count ?? 0;
        const elapsedSeconds = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
        console.log(
            `[Ollama/Stream] ✅ ${elapsedSeconds}s · ${chunks} chunk · ` +
            `prompt ${promptTokens} tok · output ${outputTokens} tok · ` +
            `content ${message.content.length} chars · thinking ${thinking.length} chars · ` +
            `stop ${finalChunk.done_reason || 'unknown'}`
        );

        return {
            choices: [{ message, finish_reason: finalChunk.done_reason || null }],
            usage: { prompt_tokens: promptTokens, completion_tokens: outputTokens }
        };
    } finally {
        clearInterval(heartbeat);
        if (maxTimer) clearTimeout(maxTimer);
    }
}
