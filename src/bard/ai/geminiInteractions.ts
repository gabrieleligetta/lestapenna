import type { GoogleGenAI } from '@google/genai';
import { getGeminiAi } from './geminiClient';
import { CLOUD_TIMEOUT_MS } from './providerFactory';
import { classifyProviderError } from './providerErrors';
import type { ResolvedCredentials, ServiceTier } from './types';

/**
 * The Interactions transport: one request shape, and what a reply spends.
 *
 * This file is deliberately thin. It holds the three translations between our
 * vocabulary and Google's — tools, usage, the request itself — and nothing about
 * how an agent loop, an image or a transcription uses them. Those are three
 * different callers of the same door.
 *
 * The client is `getGeminiAi`: not a second factory. That function is the one
 * place `reveal()` is called for Gemini, and `tests/unit/services/secretExposure.test.ts`
 * asserts the size of that set — a copy here would be a copy of the thing the
 * test exists to prevent.
 *
 * The factory lives in a dependency-neutral module so the transport and the
 * generation façade do not depend on each other.
 */

/** What the SDK's `interactions.create` returns, in the shape this project reads. */
export interface InteractionReply {
    id: string;
    status: string;
    steps: any[];
    output_text?: string;
    usage?: GeminiInteractionUsage;
    errors?: Array<{ code?: string; message?: string }>;
}

interface GeminiInteractionUsage {
    total_input_tokens?: number;
    total_output_tokens?: number;
    total_thought_tokens?: number;
    total_cached_tokens?: number;
    output_tokens_by_modality?: Array<{ modality?: string; tokens?: number }>;
}

/** A tool as this project declares it, reduced to what Interactions needs. */
export interface FunctionToolShape {
    name: string;
    description: string;
    parameters: Record<string, string>;
}

/**
 * Our tools, as Interactions declares them.
 *
 * Flatter than `generateContent`'s: no `functionDeclarations` wrapper and no
 * `parametersJsonSchema` key — `{type:'function', name, description, parameters}`,
 * one entry per tool. The schema built here is the same one
 * `agent/geminiNative.ts#buildFunctionDeclarations` builds, including the rule
 * that `limit` and `chars` are the only optional arguments: a model that may
 * omit a required field will, and then the tool runs on a default nobody chose.
 */
export function toFunctionTools(tools: FunctionToolShape[]): any[] {
    return tools.map(tool => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: {
            type: 'object',
            properties: Object.fromEntries(
                Object.entries(tool.parameters).map(([name, description]) => [
                    name,
                    { type: 'string', description },
                ]),
            ),
            required: Object.keys(tool.parameters).filter(name => !['limit', 'chars'].includes(name)),
            additionalProperties: false,
        },
    }));
}

/**
 * What a reply spent, in the shape `addAgentUsage` folds in.
 *
 * **`total_output_tokens` excludes `total_thought_tokens`.** Measured twice against
 * the live API — `75+19+99=193` and `211+25+74=310`, both matching the reported
 * `total_tokens` only when the thoughts are added. `generateContent` behaves the
 * same way — see `generateContentOutputTokens` below. Reading the field named
 * `output` and stopping there would have under-reported
 * billable output by more than half on the first of those two, silently, on the
 * table's own provider account. Deliberation is output and is billed as output.
 *
 * `cached` stays a **subset** of input, as it is everywhere else here and as
 * `pricingSource.ts#costUsdFor` assumes.
 */
export function usageFrom(usage: GeminiInteractionUsage | undefined): {
    input: number;
    output: number;
    cached: number;
} {
    return {
        input: usage?.total_input_tokens ?? 0,
        output: (usage?.total_output_tokens ?? 0) + (usage?.total_thought_tokens ?? 0),
        cached: usage?.total_cached_tokens ?? 0,
    };
}

/**
 * The temperature a Gemini call may carry, which from Gemini 3 on is 1.0 or more.
 *
 * Google's Gemini 3 guide: «we strongly recommend keeping the temperature parameter
 * at its default value of 1.0. Changing the temperature (setting it below 1.0) may
 * lead to unexpected behavior, such as looping or degraded performance». The
 * hardcoded zeros went on 2026-09-01; this is the same rule for the values that
 * still arrive from a call site written for another provider (`codeMode`'s `?? 0`,
 * the reconciler's 0, place detection's 0.1) or from a table's own setting. Here,
 * because all three Gemini paths pass through it — a guard per caller is the
 * version that misses the next one. Gemini 2.5 keeps whatever it was given.
 *
 * From Gemini 4 on it is not sent at all: the migration guide says to remove it, the
 * server ignores a value in range and answers 400 to one out of it.
 */
export function geminiTemperature(model: string, temperature: number | undefined): number | undefined {
    if (/^gemini-([4-9]|\d{2,})/.test(model)) return undefined;
    return temperature !== undefined && temperature < 1 && /^gemini-3/.test(model)
        ? undefined
        : temperature;
}

/**
 * Billable output of a `generateContent` reply, batch entries included.
 *
 * **`candidatesTokenCount` excludes `thoughtsTokenCount`**, exactly like the
 * Interactions transport above. This file used to say the opposite, and every
 * `generateContent` site read `candidatesTokenCount` alone. Measured against
 * prod on 2026-09-25: `gemini-3.8-flash` answered `17 + 3 + 178 = 198`
 * (prompt + candidates + thoughts = total). The Cloud Billing invoice for
 * 2026-09-24 showed billed output 2.3× to 6.5× what `ai_usage_log` recorded, on
 * four models, while input matched to within 1%.
 */
export function generateContentOutputTokens(usage: {
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
} | undefined): number {
    return (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0);
}

/**
 * The image tokens of a reply, or null when it did not say.
 *
 * `generateContent` reports one output figure for the whole answer, so an image
 * price had to be per-image or nothing. Interactions breaks the output down by
 * modality, which is the only way to bill a picture by what it actually cost.
 * Null and zero are different answers: null means the provider was silent.
 */
export function imageTokensOf(usage: GeminiInteractionUsage | undefined): number | null {
    const image = usage?.output_tokens_by_modality?.find(entry => entry.modality === 'image');
    return image?.tokens ?? null;
}

export interface InteractionRequest {
    model: string;
    /** A string, or the step/content array the multimodal and tool-result callers build. */
    input: string | any[];
    systemInstruction?: string;
    tools?: any[];
    /** Google's own vocabulary: `auto`, `any`, `none`. */
    toolChoice?: 'auto' | 'any' | 'none';
    /** A schema implies JSON; `jsonOutput` asks for JSON without constraining its shape. */
    responseSchema?: Record<string, any>;
    jsonOutput?: boolean;
    /**
     * Asks for a picture beside the words. Travels in `response_format`: the older pair,
     * `response_modalities` and `generation_config.image_config`, is deprecated in the SDK
     * («will be removed in a future release») and absent from the current guide.
     */
    image?: { aspect_ratio: string; image_size: string };
    thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
    /**
     * Absent from the SDK's own `GenerationConfig` type declarations, and accepted by
     * the live API all the same — probed both ways: inside `generation_config` it
     * answers 200, at the top level it answers «Unknown parameter 'temperature'».
     * Trusting the .d.ts here would have silently dropped the deterministic zero that
     * transcription and every extraction agent run on.
     */
    temperature?: number;
    /**
     * The caller's ceiling on generated output. It belongs in `generation_config`
     * beside `temperature`, and its absence here was not a smaller feature set but a
     * silent one: `generateContent` forwards the same field, so a table that switched
     * transport lost every cap the call sites had chosen on purpose — the 1500 tokens
     * of a moral reassessment among them — and paid for the difference.
     */
    maxOutputTokens?: number;
    previousInteractionId?: string;
    serviceTier?: ServiceTier;
    /** Server-side state, which is what `previousInteractionId` reads back. */
    store?: boolean;
    /**
     * Hand the work to Google's queue and poll for it, instead of holding a socket open.
     *
     * Defaults to on for everything except a request that asks for a picture, and that
     * exception is the API's, not a preference: every image model answers
     * «Model 'gemini-3-pro-image' does not support background interactions» with a 400.
     */
    background?: boolean;
}

/** How long to wait for a queued interaction, and how often to ask. */
const POLL_FIRST_MS = 2_000;
const POLL_MAX_MS = 10_000;
/** Consecutive refused polls tolerated before the failure is believed. */
const POLL_MAX_REFUSALS = 5;

/**
 * Whether a reply is still being worked on.
 *
 * `requires_action` is **not** in-progress: it means the model is waiting on a tool
 * result, which is the agent loop's turn to act. Polling through it would wait for
 * something only we can provide.
 *
 * `queued` is in Google's own Gemini 4 polling example and absent from its list of
 * states. Waiting on it costs nothing; reading it as an answer loses the turn.
 */
function stillWorking(reply: InteractionReply): boolean {
    return reply.status === 'in_progress' || reply.status === 'queued';
}

/**
 * One request, with the fields Google names rather than the ones we do.
 *
 * `service_tier` is legal here and an unknown field on the other transport. A forced
 * tool call (`tool_choice: 'any'`) beside a response schema is a 400 on both.
 */
export async function createInteraction(
    creds: ResolvedCredentials,
    request: InteractionRequest,
): Promise<InteractionReply> {
    const generationConfig: Record<string, unknown> = {};
    if (request.thinkingLevel) generationConfig.thinking_level = request.thinkingLevel;
    const temperature = geminiTemperature(request.model, request.temperature);
    if (temperature !== undefined) generationConfig.temperature = temperature;
    if (request.maxOutputTokens !== undefined) generationConfig.max_output_tokens = request.maxOutputTokens;
    if (request.toolChoice) generationConfig.tool_choice = request.toolChoice;

    // Never for a picture: the API refuses it outright, and a 400 here would read like
    // a broken request rather than a mode this model does not have.
    const drawsAPicture = Boolean(request.image);
    const background = request.background ?? !drawsAPicture;
    // Google's rule, not ours: «store=true is required for background interactions».
    // The single-shot callers ask for `store: false` on the reasoning that a call with
    // no next turn should leave nothing behind, and they are right about the intent and
    // wrong about what the API allows — every one of them 400'd the moment background
    // became the default. Queuing the work is worth more than not retaining it, so the
    // preference yields; it is stated here rather than at each call site because no
    // caller can be expected to know the two flags are coupled.
    const store = background ? true : request.store;

    const client: GoogleGenAI = getGeminiAi(creds);
    let created: InteractionReply;
    try {
        created = await (client as any).interactions.create({
            ...(background ? { background: true } : {}),
            model: request.model,
            input: request.input,
            ...(request.systemInstruction ? { system_instruction: request.systemInstruction } : {}),
            ...(request.tools?.length ? { tools: request.tools } : {}),
            ...(request.responseSchema || request.jsonOutput
                ? {
                    response_format: {
                        type: 'text',
                        mime_type: 'application/json',
                        ...(request.responseSchema ? { schema: request.responseSchema } : {}),
                    },
                }
                : {}),
            ...(request.image ? { response_format: [{ type: 'text' }, { type: 'image', ...request.image }] } : {}),
            ...(Object.keys(generationConfig).length ? { generation_config: generationConfig } : {}),
            ...(request.previousInteractionId
                ? { previous_interaction_id: request.previousInteractionId }
                : {}),
            ...(request.serviceTier ? { service_tier: request.serviceTier } : {}),
            ...(store === undefined ? {} : { store }),
        }) as InteractionReply;
    } catch (error) {
        // Google refuses the queue now and then for models that have it (flash and flash-lite,
        // forum report of September 2026, no fix published). The request itself is fine.
        if (background && /does not support background/i.test(classifyProviderError('gemini', error).raw)) {
            console.warn(`[Interactions] ${request.model} refuses the queue, retrying in the foreground`);
            return createInteraction(creds, { ...request, background: false });
        }
        throw error;
    }
    if (!background) return answered(created);

    try {
        return answered(await waitForInteraction(client, created));
    } finally {
        // Stored only because the queue requires it: the caller asked to keep nothing.
        if (request.store === false) await deleteInteractions(creds, [created.id]);
    }
}

/**
 * The reply, or the error it really is.
 *
 * A background request that Google could not serve is not a rejected promise: it comes
 * back 200 with `status: 'failed'` and no text. Read as an answer it is an empty one, and
 * the pipeline went on without it — a whole session replay lost its Scout, its manifesto
 * and its Analyst that way on 2026-11-25, while the same request in the foreground said
 * 503. 500 is what makes the retry and the durable queue see it; a refused payload is not
 * worth sending again.
 */
function answered(reply: InteractionReply): InteractionReply {
    const unfinished = stillWorking(reply);
    // Cut off by the token ceiling. The other transport hands the same cut text over and says
    // nothing; the callers parse or refuse it the same way, but the log has to show why.
    if (reply.status === 'incomplete' || reply.status === 'requires_continuation') {
        console.warn(`[Interactions] ${reply.id} ended ${reply.status}: the text may be cut`);
    }
    if (!unfinished && reply.status !== 'failed' && reply.status !== 'cancelled') return reply;
    const reason = reply.errors?.[0];
    throw Object.assign(
        new Error(`interaction ${unfinished ? 'not finished in time' : reply.status}: ${reason?.code ?? 'no code'} ${reason?.message ?? ''}`.trim()),
        { status: /invalid_argument/i.test(reason?.code ?? '') ? 400 : unfinished ? 504 : 500 },
    );
}

/**
 * Waits on a queued interaction.
 *
 * The reason this exists rather than a longer retry budget: measured against the live
 * API on a saturated model, a foreground request hung for ninety seconds and returned
 * nothing, while a background one sent seconds later was accepted immediately and
 * finished. Google's queue survives a spike that a held-open socket does not — so the
 * cost of a busy model becomes waiting instead of failing, and the durable layer stops
 * spending attempts on requests that were never going to be served.
 *
 * The wall-clock bound is the client's own, so a queue that never drains fails the same
 * way a hung socket would, rather than holding a job slot for ever.
 */
async function waitForInteraction(
    client: GoogleGenAI,
    created: InteractionReply,
): Promise<InteractionReply> {
    let reply = created;
    let wait = POLL_FIRST_MS;
    let refusals = 0;
    const until = Date.now() + CLOUD_TIMEOUT_MS;

    while (stillWorking(reply) && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, wait));
        wait = Math.min(wait * 2, POLL_MAX_MS);
        try {
            reply = await (client as any).interactions.get(reply.id) as InteractionReply;
            refusals = 0;
        } catch (error) {
            // A poll that fails is not a request that was wrong.
            //
            // `create` already accepted this payload — that is what returned the id we
            // are polling — so a 400 arriving now cannot be about the payload, whatever
            // it says. Measured: `interactions.get` on a background interaction carrying
            // function tools answers «Request contains an invalid argument» sometimes and
            // the very next call succeeds, on the same id, seconds apart. Classified as
            // BAD_REQUEST it is not retryable, so one flake killed the whole agent run —
            // and the appearance analysis of a character came back empty because of it.
            //
            // So every refusal is ridden out, not only the ones that look transient, and
            // the bound stays the clock: the wall-clock deadline above is what stops a
            // genuinely broken poll from spinning for ever.
            if (++refusals > POLL_MAX_REFUSALS) throw error;
            console.warn(`[Interactions] poll rifiutato (${refusals}/${POLL_MAX_REFUSALS}), riprovo: ${(error as Error).message?.slice(0, 120)}`);
        }
    }
    return reply;
}

/**
 * True when Google no longer has the conversation this request tried to continue.
 *
 * The twin of `geminiCache.ts#isMissingCacheError`, and it exists for the same reason:
 * server-side state is kept for a while, a parked job can outlive that while, and the
 * error that comes back is a plain 404 that the transient-retry classifier reads as
 * permanent.
 *
 * **The status is the whole test, because the words are not there.** Measured against
 * the live API with a well-formed id nobody owns:
 *
 *     status 404 · message «404 Requested entity was not found.»
 *     body {"error":{"message":"Requested entity was not found.","code":"not_found"}}
 *
 * The word «interaction» appears nowhere, so an earlier draft that required it in the
 * message never fired at all — the guard read as a fix and behaved as if it were
 * absent. `body` is checked too because this SDK carries the provider's words there
 * for some errors and in `message` for others; neither is reliable alone.
 *
 * Broad on purpose: a 404 from any other cause — a withdrawn model — costs exactly one
 * attempt, because the caller only consults this while it holds a handle and drops
 * that handle before retrying. The second 404 falls through to the normal classifier.
 */
export function isMissingInteractionError(error: any): boolean {
    const status = error?.status ?? error?.statusCode;
    if (status === 404) return true;

    const said = [
        error?.message,
        error?.cause?.message,
        typeof error?.body === 'string' ? error.body : '',
    ].filter(Boolean).join(' ').toLowerCase();
    return said.includes('requested entity was not found') || said.includes('not_found');
}

/**
 * Asks Google to forget stored interactions. Best effort: a copy that stays is kept for the
 * project's retention (55 days on the paid tier, unless the table shortened it), which is a
 * reason to try and never a reason to lose the answer that was just paid for.
 */
export async function deleteInteractions(creds: ResolvedCredentials, ids: string[]): Promise<void> {
    await Promise.allSettled(ids.map(async id => {
        const client: GoogleGenAI = getGeminiAi(creds);
        await (client as any).interactions.delete(id);
    }));
}

/** The function calls a reply is waiting on, in the order the model asked for them. */
export function functionCallsOf(reply: InteractionReply): Array<{
    id: string;
    name: string;
    arguments: Record<string, any>;
}> {
    return (reply.steps ?? [])
        .filter(step => step?.type === 'function_call')
        .map(step => ({
            id: step.id,
            name: step.name,
            arguments: step.arguments ?? {},
        }));
}

/**
 * A tool's answer, as a step the next request carries.
 *
 * `result` is sent as a string on purpose. The field accepts an object too, but the
 * live API rejected `{output: "…"}` with a bare «Invalid input received.» and accepted
 * the same payload serialised — and a 400 whose message names nothing is not something
 * to rediscover from production.
 */
export function functionResultStep(
    callId: string,
    name: string,
    result: string,
    isError = false,
): Record<string, unknown> {
    return {
        type: 'function_result',
        call_id: callId,
        name,
        result,
        ...(isError ? { is_error: true } : {}),
    };
}

/** The picture a reply carries, or null when it answered with words only. */
export function outputImageOf(reply: InteractionReply & { output_image?: any }): {
    data: string;
    mimeType: string;
} | null {
    const direct = reply.output_image;
    if (direct?.data) return { data: direct.data, mimeType: direct.mime_type ?? 'image/png' };

    for (const step of reply.steps ?? []) {
        for (const content of (step?.content ?? []) as any[]) {
            if (content?.type === 'image' && content.data) {
                return { data: content.data, mimeType: content.mime_type ?? 'image/png' };
            }
        }
    }
    return null;
}

/** The model's own words in a reply, ignoring thoughts and tool traffic. */
export function outputTextOf(reply: InteractionReply): string {
    if (reply.output_text) return reply.output_text;
    return (reply.steps ?? [])
        .filter(step => step?.type === 'model_output')
        .flatMap(step => (step.content ?? []) as any[])
        .filter(content => content?.type === 'text')
        .map(content => content.text as string)
        .join('');
}
