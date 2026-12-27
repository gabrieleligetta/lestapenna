import { safeJsonParse } from '../helpers';
import { isRetryableGeminiError } from '../geminiNativeGenerate';
import { transientRetryBudget, transientBackoffMs } from '../llm/retry';
import { mustLeaveCache, toolOfferFor } from './toolBudget';
import { describeProviderError } from '../ai/providerErrors';
import {
    addAgentUsage,
    attachAgentCheckpoint,
    attachAgentUsage,
    inlineCachedPrefix,
    newAgentUsage,
    toolResultEnvelope,
    validateAgentOutputContent,
    withoutAction,
} from './runtime';
import type { AgentRunOptions, AgentRunResult, GeminiInteractionsCheckpoint } from './runtime';
import {
    createInteraction,
    deleteInteractions,
    functionCallsOf,
    functionResultStep,
    isMissingInteractionError,
    outputTextOf,
    toFunctionTools,
    usageFrom,
    type InteractionReply,
} from '../ai/geminiInteractions';
import { serviceTierFor } from '../ai/resolver';
import {
    ENOUGH_TOOLS,
    JSON_ONLY,
    TOOL_REQUIRED_FIRST,
    incompleteAnswer,
    missingRequiredTools,
    unknownTool,
} from './steering';

/**
 * The same agent loop, over `interactions.create`.
 *
 * It answers the identical `AgentRunOptions` contract as `runGeminiNativeAgent` and
 * keeps every guarantee that file arrived at the hard way: a tool budget that becomes
 * a fact rather than advice, a result for every call the model made, a final answer
 * that is refused when it used no tool or skipped a required one, and a checkpoint
 * written before another paid turn may start.
 *
 * **Two things it does not carry over, both deliberate.**
 *
 * The explicit cache is gone, because Interactions has no `cached_content`: server-side
 * state (`previous_interaction_id`) is the mechanism here instead. The invariant block
 * is therefore folded into the prompt by `inlineCachedPrefix` — the same path a
 * cache-off run has always taken, so a run on this transport stays byte-comparable
 * with one on the other.
 *
 * **`tool_choice` stays `auto`, because changing it loses the cache.** Google's implicit
 * cache reads back the whole conversation on a continuation, and nothing at all when
 * `tool_choice` differs from the turn before: 4 of 4 hits unchanged, 0 of 2 after
 * auto → none (gemini-3.8-flash, 2026-11-25). Gemini 4 has no other cache. So this loop
 * follows the rule the explicit cache already has: `forced` is the refusal, below, of a
 * final answer that used no tool, and only a model that calls past its budget gets
 * `none`. It also keeps `any` away from a response schema, which is a 400 here too.
 */
export async function runGeminiInteractionsAgent(options: AgentRunOptions): Promise<AgentRunResult> {
    const toolsByName = new Map(options.tools.map(tool => [tool.name, tool]));
    const functionTools = toFunctionTools(options.tools);
    const activeModel = options.model;
    const serviceTier = serviceTierFor(options.scope);

    const resumed = options.checkpoint?.provider === 'gemini'
        && options.checkpoint.format === 'gemini-interactions'
        && options.checkpoint.model === activeModel
        && options.checkpoint.version === 1
        ? options.checkpoint
        : null;

    // A final answer is checkpointed before it leaves this function. If the process
    // died between that write and storing the result, returning it here closes the
    // exchange without asking Google to write it again.
    if (resumed?.state === 'complete') {
        return {
            output: resumed.output ?? null,
            transcript: resumed.transcript,
            turns: resumed.turns,
            usage: resumed.usageAccounted ? newAgentUsage(0) : { ...resumed.usage },
            checkpoint: resumed,
        };
    }

    const userPrompt = inlineCachedPrefix(options);
    const usage = resumed
        ? (resumed.usageAccounted ? newAgentUsage(0) : { ...resumed.usage })
        : newAgentUsage(options.systemPrompt.length + userPrompt.length);
    const transcript: any[] = resumed?.transcript ?? [
        { role: 'system', content: options.systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    let usedTool = Boolean(resumed?.usedTools.length);
    const usedTools = new Set<string>(resumed?.usedTools ?? []);
    const toolFailures = new Set<string>();
    let toolCallCount = resumed?.toolCallCount ?? 0;
    let finalWithoutTools = resumed?.finalWithoutTools ?? false;
    let calledPastBudget = resumed?.calledPastBudget ?? false;
    const maxToolCalls = parseInt(
        process.env.AGENTIC_GEMINI_MAX_TOOL_CALLS || String(options.maxToolCalls ?? 3),
        10,
    );
    let nextInput: string | any[] = resumed?.nextInput ?? userPrompt;
    // The handle to the conversation Google is keeping. Null on the first turn, and
    // null again once the stored state is gone, when the run starts over.
    let previousInteractionId: string | null = resumed?.interactionId ?? null;
    /** Everything this run left on Google's side, to be forgotten once the answer is safe. */
    const storedIds: string[] = [...(resumed?.storedIds ?? [])];
    let completedTurns = resumed?.turns ?? 0;
    let lastCheckpoint: GeminiInteractionsCheckpoint | undefined = resumed ?? undefined;
    const checkpointEnabled = Boolean(options.onCheckpoint || resumed);

    const checkpoint = async (
        state: 'continue' | 'complete',
        output?: any,
    ): Promise<GeminiInteractionsCheckpoint | undefined> => {
        if (!checkpointEnabled) return undefined;
        const durable: GeminiInteractionsCheckpoint = {
            version: 1,
            format: 'gemini-interactions',
            provider: 'gemini',
            model: activeModel,
            state,
            interactionId: previousInteractionId,
            storedIds: [...storedIds],
            ...(state === 'continue' ? { nextInput } : {}),
            ...(state === 'complete' ? { output } : {}),
            usedTools: [...usedTools],
            toolCallCount,
            finalWithoutTools,
            calledPastBudget,
            turns: completedTurns,
            transcript: [...transcript],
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

    /** Closes the run: the answer is made durable first, Google's copy goes second. */
    const finish = async (output: any): Promise<AgentRunResult> => {
        const finalCheckpoint = await checkpoint('complete', output);
        await deleteInteractions(options.creds, storedIds);
        return {
            output,
            transcript,
            turns: completedTurns,
            usage,
            ...(finalCheckpoint ? { checkpoint: finalCheckpoint } : {}),
            ...(toolFailures.size > 0 ? { toolFailures: [...toolFailures] } : {}),
        };
    };

    for (let turn = 0; turn < options.maxTurns; turn++) {
        let reply: InteractionReply | null = null;
        let lastError: any = null;
        const retryBudget = transientRetryBudget();

        for (let attempt = 1; attempt <= retryBudget; attempt++) {
            // `none` is the API's own «you cannot call functions», and it costs the cache: it
            // is for a model that keeps calling after being told the budget is spent.
            const offer = toolOfferFor({
                budgetSpent: finalWithoutTools,
                usedTool,
                requireToolUse: options.requireToolUse,
            });
            const toolChoice = mustLeaveCache(offer, calledPastBudget) ? 'none' : 'auto';
            try {
                reply = await createInteraction(options.creds, {
                    model: activeModel,
                    input: nextInput,
                    // Every turn, continuations included: `previous_interaction_id` carries
                    // only inputs and outputs. Google scopes `system_instruction`, `tools`
                    // and `generation_config` to the single interaction, so sending it on
                    // the first turn alone left every later turn without it.
                    systemInstruction: options.systemPrompt,
                    tools: functionTools,
                    toolChoice,
                    // Not defaulted to 0. Google's own Gemini 3 guide: "we strongly
                    // recommend keeping the temperature parameter at its default value
                    // of 1.0", because below it the model may loop or degrade on
                    // reasoning — and every model this project routes to is Gemini 3.
                    // Sent only when a call site has decided otherwise on purpose.
                    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
                    ...(options.jsonMode && options.outputSchema
                        ? { responseSchema: options.outputSchema }
                        : {}),
                    // `max` is Ollama's own top tier with no verified Gemini equivalent,
                    // so it clamps to the highest level this provider is known to accept.
                    ...(options.reasoningEffort
                        ? { thinkingLevel: options.reasoningEffort === 'max' ? 'high' : options.reasoningEffort }
                        : {}),
                    ...(previousInteractionId ? { previousInteractionId } : {}),
                    ...(serviceTier ? { serviceTier } : {}),
                    store: true,
                });
                lastError = null;
                break;
            } catch (error: any) {
                lastError = error;
                // Google's copy of the conversation is gone, and with it the prompt, the
                // transcript and the calls `nextInput` answers: sent alone, that is a set of
                // tool results with nothing to belong to. The run starts over. The attempt
                // that hit a dead handle is not charged against the budget, because no
                // request was ever answered; what the lost turns cost stays in `usage`.
                if (previousInteractionId && isMissingInteractionError(error)) {
                    console.warn(`[Agent:${options.name}] ↩️ Google no longer has the interaction, starting over from the prompt`);
                    previousInteractionId = null;
                    nextInput = userPrompt;
                    usedTool = false;
                    usedTools.clear();
                    toolCallCount = 0;
                    finalWithoutTools = false;
                    calledPastBudget = false;
                    attempt--;
                    continue;
                }
                if (!isRetryableGeminiError(error)) {
                    throw attachAgentUsage(attachAgentCheckpoint(error, lastCheckpoint), usage);
                }
                // See the twin in geminiNative.ts: no attempt follows the last one, so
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

        // No second model to slide onto: the retry budget is the whole defence, and past
        // it the error is thrown so the durable layer can park the job and come back to
        // this same model whenever the provider recovers.
        if (lastError || !reply) {
            throw attachAgentUsage(
                attachAgentCheckpoint(lastError ?? new Error('the provider returned no interaction'), lastCheckpoint),
                usage,
            );
        }

        previousInteractionId = reply.id;
        storedIds.push(reply.id);
        const content = outputTextOf(reply);
        const functionCalls = functionCallsOf(reply);
        addAgentUsage(usage, usageFrom(reply.usage), content.length);

        transcript.push({
            role: 'assistant',
            content,
            ...(functionCalls.length ? {
                tool_calls: functionCalls.map(call => ({
                    id: call.id,
                    type: 'function',
                    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                })),
            } : {}),
        });
        completedTurns++;

        if (functionCalls.length > 0) {
            // Every call the model made gets an answer, budget or no budget. A call left
            // unanswered because the loop stopped early at the cap used to strand the
            // whole turn — and the cap notice is an addition beside the real results,
            // never a replacement for them: the model used to be told to answer «using
            // the gathered evidence» in the same breath that evidence was discarded.
            const steps: any[] = [];
            for (const call of functionCalls) {
                const name = call.name || '';
                const args = call.arguments;

                if (toolCallCount >= maxToolCalls) {
                    if (finalWithoutTools) calledPastBudget = true;
                    steps.push(functionResultStep(call.id, name, JSON.stringify({ error: 'Tool call limit reached for this turn.' }), true));
                    continue;
                }

                const tool = toolsByName.get(name);
                console.log(`[Agent:${options.name}] 🔧 gemini_tool_call ${name} ${JSON.stringify(args).substring(0, 500)}`);

                if (!tool) {
                    steps.push(functionResultStep(call.id, name, JSON.stringify({ error: unknownTool(name) }), true));
                    continue;
                }

                try {
                    const result = await tool.run(args);
                    usedTool = true;
                    usedTools.add(name);
                    toolCallCount++;
                    const { content: resultText, count } = toolResultEnvelope(result);
                    console.log(`[Agent:${options.name}] ✅ gemini_tool_result ${name} ${count} risultati, ${resultText.length} chars`);
                    steps.push(functionResultStep(call.id, name, resultText));
                    transcript.push({ role: 'tool', tool_name: name, content: resultText });
                } catch (error: any) {
                    console.warn(`[Agent:${options.name}] ⚠️ gemini_tool_error ${name}: ${error?.message || String(error)}`);
                    toolFailures.add(name);
                    steps.push(functionResultStep(call.id, name, JSON.stringify({ error: error?.message || String(error) }), true));
                }
            }

            if (toolCallCount >= maxToolCalls) {
                // Inside the last result, not as a `user_input` step of its own: Google does not
                // document the two together, and the pair loses the implicit cache of the whole
                // conversation (0 hits of 3 against 9 of 9, gemini-3.8-flash, 2026-11-25).
                const last = steps[steps.length - 1];
                last.result = `${last.result}\n\n${ENOUGH_TOOLS}`;
                // …and a model that calls again anyway gets tool_choice `none`.
                finalWithoutTools = true;
            }

            nextInput = steps;
            await checkpoint('continue');
            continue;
        }

        const parsed = safeJsonParse(content);
        if (!parsed || typeof parsed !== 'object') {
            nextInput = JSON_ONLY;
            await checkpoint('continue');
            continue;
        }

        if (parsed.action === 'final') {
            if (options.requireToolUse && !usedTool) {
                nextInput = TOOL_REQUIRED_FIRST;
                await checkpoint('continue');
                continue;
            }
            const finalOutput = parsed.output ?? withoutAction(parsed);
            const contentIssues = validateAgentOutputContent(options, finalOutput);
            if (contentIssues.length > 0) {
                nextInput = incompleteAnswer(contentIssues);
                await checkpoint('continue');
                continue;
            }
            return finish(finalOutput);
        }

        if (options.requireToolUse && !usedTool) {
            nextInput = TOOL_REQUIRED_FIRST;
            await checkpoint('continue');
            continue;
        }
        const missingTools = (options.requiredTools || []).filter(toolName => !usedTools.has(toolName));
        if (missingTools.length > 0) {
            nextInput = missingRequiredTools(missingTools);
            await checkpoint('continue');
            continue;
        }

        const finalContentIssues = validateAgentOutputContent(options, parsed);
        if (finalContentIssues.length > 0) {
            nextInput = incompleteAnswer(finalContentIssues);
            await checkpoint('continue');
            continue;
        }

        return finish(parsed);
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
