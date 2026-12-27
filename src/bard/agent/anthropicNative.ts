import Anthropic from '@anthropic-ai/sdk';
import { toolOfferFor } from './toolBudget';
import { addAgentUsage, attachAgentCheckpoint, attachAgentUsage, inlineCachedPrefix, newAgentUsage, toolResultEnvelope, validateAgentOutputContent, withoutAction } from './runtime';
import { safeJsonParse } from '../helpers';
import { anthropicClient, isRetryableAnthropicError, supportsTemperature } from '../anthropicNativeGenerate';
import { toFullyRequiredJsonSchema } from './outputSchemas';

/**
 * Claude Sonnet 5/Fable 5 have adaptive thinking ON BY DEFAULT (no `thinking`
 * field to set in order to enable it). Official docs (platform.claude.com,
 * tool-use guide): "tool_choice: any/tool ... not supported [with extended thinking]
 * and will result in an error" — here we use `tool_choice: any` every time
 * requireToolUse forces the turn (see below). Thinking must be disabled explicitly
 * only on those turns, not on the one with tool_choice:auto (final answer),
 * where adaptive thinking can still help quality.
 */
function usesAdaptiveThinkingByDefault(model: string): boolean {
    return model.startsWith('claude-sonnet-5') || model.startsWith('claude-fable-5');
}
import type { AgentRunOptions, AgentRunResult, AgentTool, AnthropicAgentCheckpoint } from './runtime';
import type { ResolvedCredentials } from '../ai/types';
import {
    ENOUGH_TOOLS,
    JSON_ONLY,
    TOOL_BUDGET_SPENT,
    TOOL_REQUIRED_FIRST,
    incompleteAnswer,
    missingRequiredTools,
    unknownTool,
} from './steering';

/**
 * How many tokens one agentic answer may be.
 *
 * 16384 for everything was a single constant shared by the Analyst's whole-session extraction and
 * the Writer's narration, against a provider ceiling of 128.000 (`resolver.ts` PROVIDER_CONTEXT_LIMITS).
 * The largest legitimate extraction measured on production material is 22.944 tokens — above the
 * old cap — so an answer could be cut off and look merely short.
 */
const DEFAULT_MAX_TOKENS = parseInt(process.env.ANTHROPIC_AGENT_MAX_TOKENS || '', 10) || 64_000;

/** The table's Anthropic client, from the pool: never an environment singleton. */
const getAnthropicAi = (creds: ResolvedCredentials) => anthropicClient(creds, 'agent');

function buildAnthropicTools(tools: AgentTool[]): Anthropic.Tool[] {
    return tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        input_schema: {
            type: 'object',
            properties: Object.fromEntries(
                Object.entries(tool.parameters).map(([name, description]) => [
                    name,
                    { type: 'string', description }
                ])
            ),
            required: Object.keys(tool.parameters).filter(name => !['limit', 'chars'].includes(name))
        }
    }));
}

/**
 * Native agentic tool-calling loop for Claude, mirroring runGeminiNativeAgent
 * (./geminiNative.ts) but on Anthropic's Messages API — which, unlike the
 * OpenAI-compatible bridge and the Gemini SDK, is stateless: every call has to resend the
 * whole `messages` array, and every `tool_use` block MUST receive a matching `tool_result`
 * in the immediately following `user` message (tool_results must come first in the
 * content array, any text after) — a format constraint verified on
 * platform.claude.com/docs, not deducible by analogy from Gemini/OpenAI.
 */
export async function runAnthropicNativeAgent(options: AgentRunOptions): Promise<AgentRunResult> {
    const toolsByName = new Map(options.tools.map(tool => [tool.name, tool]));
    const anthropicTools = buildAnthropicTools(options.tools);
    const userPrompt = inlineCachedPrefix(options);
    const resumed = options.checkpoint?.provider === 'anthropic'
        && options.checkpoint.format === 'anthropic-messages'
        && options.checkpoint.model === options.model
        && options.checkpoint.version === 1
        ? options.checkpoint
        : null;
    if (resumed?.state === 'complete') {
        return {
            output: resumed.output ?? null,
            transcript: resumed.transcript,
            turns: resumed.turns,
            usage: resumed.usageAccounted ? newAgentUsage(0) : { ...resumed.usage },
            checkpoint: resumed,
        };
    }
    const usage = resumed
        ? (resumed.usageAccounted ? newAgentUsage(0) : { ...resumed.usage })
        : newAgentUsage(options.systemPrompt.length + userPrompt.length);

    const messages: Anthropic.MessageParam[] = resumed?.messages as Anthropic.MessageParam[] ?? [
        { role: 'user', content: userPrompt }
    ];
    // A "flat" transcript for logging/debug only, in the same shape used by the other providers.
    const transcript: any[] = resumed?.transcript ?? [
        { role: 'system', content: options.systemPrompt },
        { role: 'user', content: userPrompt }
    ];

    const ai = getAnthropicAi(options.creds);
    let usedTool = Boolean(resumed?.usedTools.length);
    const usedTools = new Set<string>(resumed?.usedTools ?? []);
    let toolCallCount = resumed?.toolCallCount ?? 0;
    /** Set when the tool budget runs out; from then on tool_choice is `none`. */
    let finalWithoutTools = resumed?.finalWithoutTools ?? false;
    const maxToolCalls = parseInt(process.env.AGENTIC_ANTHROPIC_MAX_TOOL_CALLS || String(options.maxToolCalls ?? 3), 10);
    let completedTurns = resumed?.turns ?? 0;
    let lastCheckpoint: AnthropicAgentCheckpoint | undefined = resumed ?? undefined;
    const checkpointEnabled = Boolean(options.onCheckpoint || resumed);

    const checkpoint = async (state: 'continue' | 'complete', output?: any): Promise<AnthropicAgentCheckpoint | undefined> => {
        if (!checkpointEnabled) return undefined;
        const durable: AnthropicAgentCheckpoint = {
            version: 1,
            format: 'anthropic-messages',
            provider: 'anthropic',
            model: options.model,
            state,
            messages: structuredClone(messages),
            ...(state === 'complete' ? { output } : {}),
            usedTools: [...usedTools],
            toolCallCount,
            finalWithoutTools,
            turns: completedTurns,
            transcript: structuredClone(transcript),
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

    for (let turn = 0; turn < options.maxTurns; turn++) {
        // Once the budget is spent the tools stop being offered at all: leaving them
        // on the table with a "you have used enough" note is advice, and a model
        // that keeps calling them collects an error per call and loses a turn per
        // round — which is how a thorough model reached maxTurns with no final
        // answer. Mirrors `finalWithoutTools` in the OpenAI-compat loop.
        const offer = toolOfferFor({ budgetSpent: finalWithoutTools, usedTool, requireToolUse: options.requireToolUse });
        const toolChoice: Anthropic.ToolChoice = offer === 'forbidden'
            ? { type: 'none' }
            : offer === 'forced' ? { type: 'any' } : { type: 'auto' };

        let response: Anthropic.Message | undefined;
        let lastError: any;
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const createParams: any = {
                    model: options.model,
                    max_tokens: DEFAULT_MAX_TOKENS,
                    // Prompt caching: the systemPrompt (which often includes the WORLD MANIFESTO,
                    // typically above the 1024-token minimum cacheable threshold) is identical
                    // on every turn of THIS multi-turn call — additive and safe, below
                    // the threshold the API simply does not cache, no error.
                    system: [
                        { type: 'text', text: options.systemPrompt, cache_control: { type: 'ephemeral' } }
                    ],
                    messages,
                    tools: anthropicTools,
                    tool_choice: toolChoice
                };
                if (supportsTemperature(options.model)) {
                    createParams.temperature = options.temperature ?? 0;
                }
                // Only when tool use is FORCED: `none` also differs from `auto`, but it
                // marks the turn that writes the final answer — the one turn where
                // thinking earns its keep, so it must not be switched off here.
                if (toolChoice.type === 'any' && usesAdaptiveThinkingByDefault(options.model)) {
                    createParams.thinking = { type: 'disabled' };
                }
                const outputConfig: Record<string, any> = {};
                // Structured Outputs: forces valid JSON via a schema (equivalent to
                // OpenAI's response_format, but validated against a precise schema).
                if (options.jsonMode && options.outputSchema) {
                    // toFullyRequiredJsonSchema reduces the "optionals" (Anthropic limit: 24),
                    // but it is NOT enough for ANALYST_OUTPUT_SCHEMA: the same transformation
                    // blows the "union-typed" parameters past the SEPARATE limit of 16 —
                    // the two limits conflict for this schema, and no transformation
                    // satisfies both (verified with real API errors on 2026-07-12,
                    // see outputSchemas.ts and agentic-model-tests/LEADERBOARD.md). That is why
                    // Claude Sonnet 5/Anthropic is excluded as an Analyst provider: the call
                    // below will fail with a 400 until ANALYST_OUTPUT_SCHEMA is split
                    // into smaller schemas. It stays valid for WRITER_OUTPUT_SCHEMA (few
                    // properties, well under both limits).
                    outputConfig.format = { type: 'json_schema', schema: toFullyRequiredJsonSchema(options.outputSchema) };
                }
                // Cost/quality lever: not set by default (undefined = today's
                // behaviour, "high"). It should be applied by call sites only for simple
                // classification/extraction tasks, never for Analyst/Writer (see runtime.ts).
                // `max` is Ollama's own top tier with no verified Anthropic equivalent, so it
                // clamps to the highest level this provider is known to accept.
                if (options.reasoningEffort) {
                    outputConfig.effort = options.reasoningEffort === 'max' ? 'high' : options.reasoningEffort;
                }
                if (Object.keys(outputConfig).length > 0) {
                    createParams.output_config = outputConfig;
                }
                response = await ai.messages.create(createParams);
                lastError = null;
                break;
            } catch (error: any) {
                lastError = error;
                if (!isRetryableAnthropicError(error)) {
                    throw attachAgentUsage(attachAgentCheckpoint(error, lastCheckpoint), usage);
                }
                const waitMs = attempt * 3000;
                console.warn(`[Agent:${options.name}] ⚠️ chiamata Claude fallita (${error?.status || error?.code || 'unknown'}); retry ${attempt}/2 tra ${waitMs}ms`);
                await new Promise(resolve => setTimeout(resolve, waitMs));
            }
        }
        if (lastError) throw attachAgentUsage(attachAgentCheckpoint(lastError, lastCheckpoint), usage);
        if (!response) {
            throw new Error(`[Agent:${options.name}] No response from Claude (${options.model})`);
        }

        const textBlocks = response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text');
        const toolUseBlocks = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
        const content = textBlocks.map(b => b.text).join('');

        addAgentUsage(usage, {
            input: response.usage?.input_tokens || 0,
            output: response.usage?.output_tokens || 0,
            cached: (response.usage as any)?.cache_read_input_tokens || 0,
        }, content.length);

        // The whole content array (text + tool_use) has to be echoed back as it is in
        // the history, not just the text: Claude needs it for the following turn.
        messages.push({ role: 'assistant', content: response.content as any });

        transcript.push({
            role: 'assistant',
            content,
            ...(toolUseBlocks.length ? {
                tool_calls: toolUseBlocks.map(b => ({
                    id: b.id,
                    type: 'function',
                    function: { name: b.name, arguments: JSON.stringify(b.input || {}) }
                }))
            } : {})
        });
        completedTurns++;

        if (response.stop_reason === 'tool_use' && toolUseBlocks.length > 0) {
            const resultBlocks: Anthropic.ToolResultBlockParam[] = [];

            for (const block of toolUseBlocks) {
                const name = block.name;
                const args = (block.input || {}) as Record<string, any>;

                if (toolCallCount >= maxToolCalls) {
                    // Every tool_use MUST have a matching tool_result, even when it was not executed.
                    resultBlocks.push({ type: 'tool_result', tool_use_id: block.id, content: TOOL_BUDGET_SPENT, is_error: true });
                    continue;
                }

                const tool = toolsByName.get(name);
                console.log(`[Agent:${options.name}] 🔧 anthropic_tool_call ${name} ${JSON.stringify(args).substring(0, 500)}`);

                if (!tool) {
                    resultBlocks.push({ type: 'tool_result', tool_use_id: block.id, content: unknownTool(name), is_error: true });
                    continue;
                }

                try {
                    const result = await tool.run(args);
                    usedTool = true;
                    usedTools.add(name);
                    toolCallCount++;
                    // Whole, and in the shape every other provider uses: this cut at 2500
                    // characters, straight through the JSON, so the model was handed a document
                    // that ended mid-word and could not tell a short answer from a truncated one.
                    const { content: resultText, count } = toolResultEnvelope(result);
                    console.log(`[Agent:${options.name}] ✅ anthropic_tool_result ${name} ${count} risultati, ${resultText.length} chars`);
                    resultBlocks.push({ type: 'tool_result', tool_use_id: block.id, content: resultText });
                    transcript.push({ role: 'tool', tool_name: name, content: resultText });
                } catch (error: any) {
                    console.warn(`[Agent:${options.name}] ⚠️ anthropic_tool_error ${name}: ${error?.message || String(error)}`);
                    resultBlocks.push({ type: 'tool_result', tool_use_id: block.id, content: error?.message || String(error), is_error: true });
                }
            }

            const userContent: Anthropic.ContentBlockParam[] = [...resultBlocks];
            if (toolCallCount >= maxToolCalls) {
                userContent.push({ type: 'text', text: ENOUGH_TOOLS });
                finalWithoutTools = true;
            }
            messages.push({ role: 'user', content: userContent });
            await checkpoint('continue');
            continue;
        }

        const parsed = safeJsonParse(content);
        if (!parsed || typeof parsed !== 'object') {
            messages.push({ role: 'user', content: JSON_ONLY });
            await checkpoint('continue');
            continue;
        }

        if (parsed.action === 'final') {
            if (options.requireToolUse && !usedTool) {
                messages.push({ role: 'user', content: TOOL_REQUIRED_FIRST });
                await checkpoint('continue');
                continue;
            }
            const missingTools = (options.requiredTools || []).filter(toolName => !usedTools.has(toolName));
            if (missingTools.length > 0) {
                messages.push({ role: 'user', content: missingRequiredTools(missingTools) });
                await checkpoint('continue');
                continue;
            }
            const finalOutput = parsed.output ?? withoutAction(parsed);
            const contentIssues = validateAgentOutputContent(options, finalOutput);
            if (contentIssues.length > 0) {
                messages.push({
                    role: 'user',
                    content: incompleteAnswer(contentIssues)
                });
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
            };
        }

        if (options.requireToolUse && !usedTool) {
            messages.push({ role: 'user', content: TOOL_REQUIRED_FIRST });
            await checkpoint('continue');
            continue;
        }
        const missingTools = (options.requiredTools || []).filter(toolName => !usedTools.has(toolName));
        if (missingTools.length > 0) {
            messages.push({ role: 'user', content: missingRequiredTools(missingTools) });
            await checkpoint('continue');
            continue;
        }

        const finalContentIssues = validateAgentOutputContent(options, parsed);
        if (finalContentIssues.length > 0) {
            messages.push({
                role: 'user',
                content: incompleteAnswer(finalContentIssues)
            });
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
        };
    }

    return { output: null, transcript, turns: completedTurns, usage, checkpoint: lastCheckpoint };
}
