import { FunctionCallingConfigMode, GoogleGenAI, type FunctionDeclaration, type Part } from '@google/genai';
import { mustLeaveCache, toolOfferFor } from './toolBudget';
import { describeProviderError } from '../ai/providerErrors';
import { safeJsonParse } from '../helpers';
import { isRetryableGeminiError } from '../geminiNativeGenerate';
import { transientRetryBudget, transientBackoffMs } from '../llm/retry';
import { addAgentUsage, attachAgentCheckpoint, attachAgentUsage, inlineCachedPrefix, newAgentUsage, toolResultEnvelope, validateAgentOutputContent, withoutAction } from './runtime';
import { explicitCacheEnabled } from '../ai/resolver';
import { acquireCache, forgetCache, isMissingCacheError, type CacheHandle } from '../ai/geminiCache';
import type { AgentRunOptions, AgentRunResult, AgentTool, GeminiAgentCheckpoint } from './runtime';
import { getPooled, poolCacheKey } from '../ai/clientPool';
import { CLOUD_TIMEOUT_MS, fingerprintOf } from '../ai/providerFactory';
import type { ResolvedCredentials } from '../ai/types';
import { protectProviderClient } from '../ai/protectedClient';
import { geminiTemperature, generateContentOutputTokens } from '../ai/geminiInteractions';
import {
    ENOUGH_TOOLS,
    JSON_ONLY,
    TOOL_REQUIRED_FIRST,
    incompleteAnswer,
    missingRequiredTools,
    unknownTool,
} from './steering';

/** The table's Gemini client, from the pool: never an environment singleton. */
function getGeminiAgentClient(creds: ResolvedCredentials): GoogleGenAI {
    const cacheKey = poolCacheKey(['gemini-agent', fingerprintOf(creds)]);
    return protectProviderClient(getPooled(cacheKey, creds.scope.guildId, () => new GoogleGenAI({
        apiKey: creds.apiKey?.reveal() ?? '',
        // See `getGeminiAi`: the SDK has no default timeout, and an agentic run
        // is the worst place to discover that — it is the flow that holds a job
        // slot for a whole chain of turns.
        httpOptions: { timeout: CLOUD_TIMEOUT_MS },
    })), creds);
}

/**
 * The temperature, only when a call site actually chose one.
 *
 * It used to default to 0 here, which was right when this was written and is wrong
 * now: Google's Gemini 3 guide says «we strongly recommend keeping the temperature
 * parameter at its default value of 1.0», because setting it below «may lead to
 * unexpected behavior, such as looping or degraded performance, particularly in
 * complex mathematical or reasoning tasks» — and no exception is carved out for
 * deterministic extraction. Every model this project routes to is Gemini 3.
 *
 * What made the zero look necessary is done by other means anyway: the output is
 * pinned by `responseJsonSchema`, and the refusal to invent is enforced by the
 * evidence-or-nothing shape of the prompts, not by the sampler.
 */
function temperatureConfig(options: AgentRunOptions): { temperature?: number } {
    const temperature = geminiTemperature(options.model, options.temperature);
    return temperature !== undefined ? { temperature } : {};
}

function buildFunctionDeclarations(tools: AgentTool[]): FunctionDeclaration[] {
    return tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        parametersJsonSchema: {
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
    }));
}

/**
 * A tool's answer, whole, in the shape every other provider uses.
 *
 * This used to cut at 2500 characters and — the part that made it worse than losing data — hand
 * the *broken string* over as `output` when it did, so the model received half a JSON document and
 * had to guess the rest. `toolResultEnvelope` is the same `{count, results}` the Ollama path
 * returns, so a tool answers the same way whoever is asking.
 */
function resultToPart(name: string, id: string | undefined, result: any): Part {
    const { content } = toolResultEnvelope(result);
    return {
        functionResponse: {
            id,
            name,
            response: { output: safeJsonParse(content) || content }
        } as any
    };
}

function createGeminiAgentChat(
    ai: GoogleGenAI,
    model: string,
    options: AgentRunOptions,
    functionDeclarations: FunctionDeclaration[],
    cachedContent?: string,
    history?: any[]
): any {
    // With a cache, `systemInstruction`, `tools` and `toolConfig` are the cache's and may not be
    // repeated here: the API answers 400 if they are. They were put there at creation time.
    const config: any = cachedContent
        ? { ...temperatureConfig(options), cachedContent }
        : {
            systemInstruction: options.systemPrompt,
            ...temperatureConfig(options),
            tools: [{ functionDeclarations }],
            toolConfig: {
                functionCallingConfig: {
                    mode: options.requireToolUse ? FunctionCallingConfigMode.ANY : FunctionCallingConfigMode.AUTO
                }
            }
        };

    // Structured Outputs: forces valid JSON via a schema (equivalent to
    // OpenAI's response_format, but validated against a precise schema).
    // Requires Gemini 3 series models (gemini-3.x) to work with tools.
    // NEVER together with functionCallingConfig.mode ANY: the Gemini API rejects with a 400
    // "Forced function calling (ANY mode) with a response mime type: 'application/json'
    // is unsupported" — so the schema has to be omitted while tool use is forced
    // (mode ANY above, when requireToolUse is true), the same turn on which it would
    // otherwise be applied alongside. It also holds at creation: turn 1 will have mode ANY
    // if requireToolUse is true (usedTool always starts false).
    if (options.jsonMode && options.outputSchema && (cachedContent || !options.requireToolUse)) {
        config.responseJsonSchema = options.outputSchema;
        config.responseMimeType = 'application/json';
    }

    // Optional cost/quality lever (default undefined = today's behaviour,
    // thinkingLevel "high"): deliberately not set here for Analyst/Writer
    // (complex reasoning, it needs empirical validation before being lowered).
    // `max` is Ollama's own top tier (see AgentRunOptions.reasoningEffort) with no verified Gemini
    // equivalent, so it clamps to the highest level this provider is known to accept.
    if (options.reasoningEffort) {
        config.thinkingConfig = { thinkingLevel: options.reasoningEffort === 'max' ? 'high' : options.reasoningEffort };
    }

    return ai.chats.create({ model, config, ...(history?.length ? { history } : {}) });
}

export async function runGeminiNativeAgent(options: AgentRunOptions): Promise<AgentRunResult> {
    const toolsByName = new Map(options.tools.map(tool => [tool.name, tool]));
    const functionDeclarations = buildFunctionDeclarations(options.tools);
    const ai = getGeminiAgentClient(options.creds);
    // One model, the one the table chose. The fallback chain that used to live here is gone for
    // the reasons written where it was defined (bard/geminiNativeGenerate.ts) — and one of them
    // is the cache below, which belongs to exactly one model and cannot follow a failover.
    const activeModel = options.model;
    const resumed = options.checkpoint?.provider === 'gemini'
        && options.checkpoint.format === 'gemini-chat'
        && options.checkpoint.model === activeModel
        && options.checkpoint.version === 1
        ? options.checkpoint
        : null;

    // A final answer is checkpointed before it leaves this function. If the
    // process died between that write and storing the chat message, returning it
    // here closes the exchange without asking Gemini to write it again.
    if (resumed?.state === 'complete') {
        return {
            output: resumed.output ?? null,
            transcript: resumed.transcript,
            turns: resumed.turns,
            usage: resumed.usageAccounted
                ? newAgentUsage(0)
                : { ...resumed.usage },
            checkpoint: resumed,
        };
    }

    // The session's invariant block, uploaded once instead of once per turn. `null` means the
    // table said no, the block was too small, or the API refused — in all three the block is
    // folded back into the prompt and this run is byte-identical to one that never asked.
    let cache: CacheHandle | null = options.cachedPrefix && explicitCacheEnabled(options.scope)
        ? await acquireCache({
            creds: options.creds,
            model: activeModel,
            key: options.cachedPrefix.key,
            sessionId: options.cachedPrefix.sessionId,
            text: options.cachedPrefix.text,
            systemInstruction: options.systemPrompt,
            tools: [{ functionDeclarations }],
        })
        : null;
    const inlinedPrompt = inlineCachedPrefix(options);
    let userPrompt = cache ? options.userPrompt : inlinedPrompt;

    const usage = resumed
        ? (resumed.usageAccounted ? newAgentUsage(0) : { ...resumed.usage })
        : newAgentUsage(options.systemPrompt.length + inlinedPrompt.length);
    const transcript: any[] = resumed?.transcript ?? [
        { role: 'system', content: options.systemPrompt },
        { role: 'user', content: userPrompt }
    ];
    let resumedHistory = resumed?.history;
    // A history produced behind cachedContent does not contain the invariant
    // block. If that cache expired between durable attempts, seed the block as
    // an explicit first user turn exactly like leaveCache() does in-process.
    if (resumed?.cacheBacked && !cache && options.cachedPrefix) {
        resumedHistory = [
            { role: 'user', parts: [{ text: options.cachedPrefix.text }] },
            ...(resumedHistory ?? []),
        ];
    }
    let chat = createGeminiAgentChat(
        ai,
        activeModel,
        options,
        functionDeclarations,
        cache?.name,
        resumedHistory,
    );

    /**
     * Leaves the cache behind, keeping the conversation.
     *
     * Needed because two things a cache cannot express are things this loop needs: the tool mode
     * is frozen at creation, so `FunctionCallingConfigMode.NONE` is unreachable while cached, and
     * a cache belongs to exactly one model, so a failover invalidates it. Both are rare and both
     * are recoverable the same way — rebuild the chat without the cache, re-seeding it with the
     * invariant block as its first turn (two consecutive `user` turns, which the API accepts)
     * followed by everything said since.
     *
     * The turns that follow pay full price for the block. That is the correct trade: they are the
     * last ones, and the alternative is losing a guard that was put there for a measured failure.
     */
    const leaveCache = (reason: string): void => {
        if (!cache) return;
        console.log(`[Agent:${options.name}] ↩️ esco dalla cache (${reason}): i turni restanti pagano il blocco per intero.`);
        const history = [{ role: 'user', parts: [{ text: options.cachedPrefix!.text }] }, ...chat.getHistory()];
        cache = null;
        userPrompt = inlinedPrompt;
        chat = createGeminiAgentChat(ai, activeModel, options, functionDeclarations, undefined, history);
    };

    let usedTool = Boolean(resumed?.usedTools.length);
    const usedTools = new Set<string>(resumed?.usedTools ?? []);
    const toolFailures = new Set<string>();
    let toolCallCount = resumed?.toolCallCount ?? 0;
    /**
     * Set once the tool budget is spent, and it is what stops the loop from
     * starving itself.
     *
     * Telling the model "you have used enough tools" while still handing it the
     * function declarations is advice, not a constraint: it kept calling them,
     * collected a "limit reached" error for each, and burned a turn per round —
     * so a model that verifies thoroughly (gemini-3.1-pro on a long session) could
     * spend every turn it had and reach maxTurns with no final JSON at all, while
     * a model that calls one tool and answers never noticed the problem existed.
     * The OpenAI-compat loop in runtime.ts has always had this (`finalWithoutTools`);
     * both native paths were missing it.
     */
    let finalWithoutTools = resumed?.finalWithoutTools ?? false;
    /** See `mustLeaveCache`: the one thing that justifies giving the cache up. */
    let calledPastBudget = resumed?.calledPastBudget ?? false;
    const maxToolCalls = parseInt(process.env.AGENTIC_GEMINI_MAX_TOOL_CALLS || String(options.maxToolCalls ?? 3), 10);
    let nextMessage: string | Part[] = (resumed?.nextMessage as string | Part[] | undefined) ?? userPrompt;
    let completedTurns = resumed?.turns ?? 0;
    let lastCheckpoint: GeminiAgentCheckpoint | undefined = resumed ?? undefined;
    const checkpointEnabled = Boolean(options.onCheckpoint || resumed);

    const checkpoint = async (
        state: 'continue' | 'complete',
        output?: any,
    ): Promise<GeminiAgentCheckpoint | undefined> => {
        if (!checkpointEnabled) return undefined;
        const durable: GeminiAgentCheckpoint = {
            version: 1,
            format: 'gemini-chat',
            provider: 'gemini',
            model: activeModel,
            state,
            history: chat.getHistory(true),
            ...(state === 'continue' ? { nextMessage } : {}),
            ...(state === 'complete' ? { output } : {}),
            usedTools: [...usedTools],
            toolCallCount,
            finalWithoutTools,
            calledPastBudget,
            turns: completedTurns,
            transcript: [...transcript],
            usage: { ...usage },
            usageAccounted: false,
            cacheBacked: Boolean(cache),
        };
        lastCheckpoint = durable;
        try {
            await options.onCheckpoint?.(durable);
        } catch (error) {
            throw attachAgentUsage(attachAgentCheckpoint(error, durable), usage);
        }
        return durable;
    };

    for (let turn = 0; turn < options.maxTurns; turn++) {
        // NONE is the API's own "you cannot call functions": the budget stops being
        // a request and becomes a fact, so the only move left is the final answer.
        const offer = toolOfferFor({ budgetSpent: finalWithoutTools, usedTool, requireToolUse: options.requireToolUse });
        // A cache freezes the tool mode at AUTO, so of the three offers only one is a real loss.
        // `forced` is not: the loop already refuses a final answer that used no tool, which is the
        // same guarantee arrived at from the other side. `forbidden` is, and it is the guard
        // against a model spending every remaining turn re-calling tools it has no budget for —
        // but only a model that actually does that pays for it with the cache (`mustLeaveCache`).
        // Until then `forbidden` under a cache is ENOUGH_TOOLS plus AUTO, and every refused call
        // still gets its «limit reached» answer below.
        if (cache && mustLeaveCache(offer, calledPastBudget)) leaveCache('tool chiamato oltre il budget');
        const mode = offer === 'forbidden'
            ? FunctionCallingConfigMode.NONE
            : offer === 'forced'
                ? FunctionCallingConfigMode.ANY
                : FunctionCallingConfigMode.AUTO;
        let response: any;
        let lastError: any;
        const retryBudget = transientRetryBudget();

        for (let attempt = 1; attempt <= retryBudget; attempt++) {
            try {
                    // Same rule as at creation: with a cache these three fields are the cache's,
                    // and repeating them here is a 400.
                    const sendConfig: any = cache
                        ? { ...temperatureConfig(options), cachedContent: cache.name }
                        : {
                            // `sendMessage` replaces the chat's config, it does not merge with it
                            // (SDK 2.32 and 3.6 alike): what is left out here is not sent at all.
                            systemInstruction: options.systemPrompt,
                            ...temperatureConfig(options),
                            tools: [{ functionDeclarations }],
                            toolConfig: { functionCallingConfig: { mode } }
                        };
                    // We restate the schema in the per-message config too: the config
                    // of sendMessage could override the one set when the chat was
                    // created. NEVER together with mode ANY (see the comment in
                    // createGeminiAgentChat) — only when tool use is no longer forced,
                    // that is, on the turn when the model can really give the final answer.
                    if (options.jsonMode && options.outputSchema && (cache || mode !== FunctionCallingConfigMode.ANY)) {
                        sendConfig.responseJsonSchema = options.outputSchema;
                        sendConfig.responseMimeType = 'application/json';
                    }
                    if (options.reasoningEffort) {
                        // Same `max`-has-no-Gemini-equivalent clamp as createGeminiAgentChat above.
                        sendConfig.thinkingConfig = { thinkingLevel: options.reasoningEffort === 'max' ? 'high' : options.reasoningEffort };
                    }
                response = await chat.sendMessage({
                    message: nextMessage,
                    config: sendConfig
                });
                lastError = null;
                break;
            } catch (error: any) {
                lastError = error;
                // The cache expired under a long wait — its TTL is minutes and a retry budget set
                // to ride out an outage is hours. Not a failure: drop it, fold the block back into
                // the prompt, and let this attempt run again without spending one.
                if (cache && isMissingCacheError(error)) {
                    forgetCache(cache.name);
                    leaveCache('cache scaduta durante l\'attesa');
                    attempt--;
                    continue;
                }
                if (!isRetryableGeminiError(error)) {
                    throw attachAgentUsage(attachAgentCheckpoint(error, lastCheckpoint), usage);
                }
                // See the twin in geminiNativeGenerate.ts: no attempt follows the last one, so
                // sleeping after it only delays the failure.
                if (attempt === retryBudget) {
                    console.warn(`[Agent:${options.name}] ⚠️ ${activeModel} call fallita (${describeProviderError(error)}); esauriti ${retryBudget} tentativi`);
                    break;
                }
                const waitMs = transientBackoffMs(attempt, error);
                console.warn(`[Agent:${options.name}] ⚠️ ${activeModel} call fallita (${describeProviderError(error)}); retry ${attempt}/${retryBudget} tra ${waitMs}ms`);
                await new Promise(resolve => setTimeout(resolve, waitMs));
            }
        }

        // No second model to slide onto: the retry budget is the whole defence, and past it the
        // error is thrown so the durable layer can park the job and come back to this same model,
        // with this same cache key, whenever the provider recovers.
        if (lastError) {
            throw attachAgentUsage(attachAgentCheckpoint(lastError, lastCheckpoint), usage);
        }
        const content = response.text || '';
        const functionCalls = response.functionCalls || [];
        addAgentUsage(usage, {
            input: response.usageMetadata?.promptTokenCount || 0,
            output: generateContentOutputTokens(response.usageMetadata),
            cached: response.usageMetadata?.cachedContentTokenCount || 0,
        }, content.length);

        transcript.push({
            role: 'assistant',
            content,
            ...(functionCalls.length ? {
                tool_calls: functionCalls.map((call: any) => ({
                    id: call.id,
                    type: 'function',
                    function: { name: call.name, arguments: JSON.stringify(call.args || {}) }
                }))
            } : {})
        });
        completedTurns++;

        if (functionCalls.length > 0) {
            // Gemini requires a functionResponse for every functionCall made this turn
            // (it is not optional per-call, unlike the trailing "wrap up" text below) —
            // a call left unanswered because the loop stopped early at the cap used to
            // silently strand it. Every call gets a real result while under the cap, and
            // a "limit reached" response once at/over it, so none is ever left dangling.
            const parts: Part[] = [];
            for (const call of functionCalls) {
                const name = call.name || '';
                const args = (call.args || {}) as Record<string, any>;

                if (toolCallCount >= maxToolCalls) {
                    // Past the budget after being told so (not merely the tail of the turn that
                    // spent it): only now is leaving the cache worth its price.
                    if (finalWithoutTools) calledPastBudget = true;
                    parts.push(resultToPart(name, call.id, { error: 'Tool call limit reached for this turn.' }));
                    continue;
                }

                const tool = toolsByName.get(name);
                console.log(`[Agent:${options.name}] 🔧 gemini_tool_call ${name} ${JSON.stringify(args).substring(0, 500)}`);

                if (!tool) {
                    parts.push(resultToPart(name, call.id, { error: unknownTool(name) }));
                    continue;
                }

                try {
                    const result = await tool.run(args);
                    usedTool = true;
                    usedTools.add(name);
                    toolCallCount++;
                    const { content: resultText, count } = toolResultEnvelope(result);
                    console.log(`[Agent:${options.name}] ✅ gemini_tool_result ${name} ${count} risultati, ${resultText.length} chars`);
                    parts.push(resultToPart(name, call.id, result));
                    transcript.push({ role: 'tool', tool_name: name, content: resultText });
                } catch (error: any) {
                    console.warn(`[Agent:${options.name}] ⚠️ gemini_tool_error ${name}: ${error?.message || String(error)}`);
                    toolFailures.add(name);
                    parts.push(resultToPart(name, call.id, { error: error?.message || String(error) }));
                }
            }

            // The cap-reached notice is now an addition alongside the real results,
            // never a replacement for them — the model used to be told to answer
            // "using the gathered evidence" in the same breath that evidence was
            // thrown away, which is exactly what produced a confident "not recorded"
            // for data the tool had just successfully returned.
            if (toolCallCount >= maxToolCalls) {
                parts.push({ text: ENOUGH_TOOLS });
                // …and the next turn is sent with mode NONE, so this is the last
                // word on the subject rather than a suggestion the model can ignore.
                finalWithoutTools = true;
            }

            nextMessage = parts;
            await checkpoint('continue');
            continue;
        }

        const parsed = safeJsonParse(content);
        if (!parsed || typeof parsed !== 'object') {
            nextMessage = JSON_ONLY;
            await checkpoint('continue');
            continue;
        }

        if (parsed.action === 'final') {
            if (options.requireToolUse && !usedTool) {
                nextMessage = TOOL_REQUIRED_FIRST;
                await checkpoint('continue');
                continue;
            }
            const finalOutput = parsed.output ?? withoutAction(parsed);
            const contentIssues = validateAgentOutputContent(options, finalOutput);
            if (contentIssues.length > 0) {
                nextMessage = incompleteAnswer(contentIssues);
                await checkpoint('continue');
                continue;
            }
            const finalCheckpoint = await checkpoint('complete', finalOutput);
            return {
                output: finalOutput,
                transcript,
                turns: completedTurns,
                usage,
                ...(finalCheckpoint ? { checkpoint: finalCheckpoint } : {}),
                ...(toolFailures.size > 0 ? { toolFailures: [...toolFailures] } : {}),
            };
        }

        if (options.requireToolUse && !usedTool) {
            nextMessage = TOOL_REQUIRED_FIRST;
            await checkpoint('continue');
            continue;
        }
        const missingTools = (options.requiredTools || []).filter(toolName => !usedTools.has(toolName));
        if (missingTools.length > 0) {
            nextMessage = missingRequiredTools(missingTools);
            await checkpoint('continue');
            continue;
        }

        const finalContentIssues = validateAgentOutputContent(options, parsed);
        if (finalContentIssues.length > 0) {
            nextMessage = incompleteAnswer(finalContentIssues);
            await checkpoint('continue');
            continue;
        }

        const finalCheckpoint = await checkpoint('complete', parsed);
        return {
            output: parsed,
            transcript,
            turns: completedTurns,
            usage,
            ...(finalCheckpoint ? { checkpoint: finalCheckpoint } : {}),
            ...(toolFailures.size > 0 ? { toolFailures: [...toolFailures] } : {}),
        };
    }

    return {
        output: null,
        transcript,
        turns: completedTurns,
        usage,
        checkpoint: lastCheckpoint,
        ...(toolFailures.size > 0 ? { toolFailures: [...toolFailures] } : {}),
    };
}
