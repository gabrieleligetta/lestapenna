/**
 * The agent loop over `interactions.create`.
 *
 * A second transport is only safe while it keeps the guarantees the first one arrived
 * at by being wrong first: every tool call answered, a budget that becomes a fact
 * rather than advice, and a checkpoint written before another paid turn may start.
 * The transport-specific part — that the conversation lives on Google's side and the
 * checkpoint is a handle to it rather than a copy of it — is asserted here too,
 * because that is the thing a reader of the other file would not expect.
 *
 * `createInteraction` is stubbed: this exercises the loop, not the wire.
 */

jest.mock('../../../src/bard/ai/geminiInteractions', () => {
    const actual = jest.requireActual('../../../src/bard/ai/geminiInteractions');
    return { ...actual, createInteraction: jest.fn(), deleteInteractions: jest.fn() };
});

import { runGeminiInteractionsAgent } from '../../../src/bard/agent/geminiInteractions';
import { ENOUGH_TOOLS } from '../../../src/bard/agent/steering';
import { createInteraction, deleteInteractions } from '../../../src/bard/ai/geminiInteractions';
import { inlineCachedPrefix, type AgentRunOptions } from '../../../src/bard/agent/runtime';

const create = createInteraction as jest.Mock;
const forget = deleteInteractions as jest.Mock;

const reply = (id: string, over: Record<string, any> = {}) => ({
    id,
    status: 'completed',
    steps: [],
    usage: { total_input_tokens: 100, total_output_tokens: 10, total_thought_tokens: 40 },
    ...over,
});

const callStep = (id: string, name: string, args: Record<string, any>) =>
    ({ type: 'function_call', id, name, arguments: args });

function options(over: Partial<AgentRunOptions> = {}): AgentRunOptions {
    return {
        name: 'Test',
        client: {} as any,
        model: 'gemini-3.1-pro',
        provider: 'gemini',
        creds: { provider: 'gemini', apiKey: null, source: 'none', scope: {} } as any,
        scope: { guildId: 'g1', campaignId: 1 },
        systemPrompt: 'system',
        userPrompt: 'user',
        tools: [],
        maxTurns: 4,
        ...over,
    } as AgentRunOptions;
}

beforeEach(() => { create.mockReset(); forget.mockReset(); });

describe('the agent loop on the Interactions transport', () => {
    it('starts over when Google no longer has the conversation', async () => {
        // The whole point of parking a job for days is that it can be resumed after
        // them, and Google's copy does not last that long. What the checkpoint holds is
        // the last message only: tool results whose calls, and whose transcript, were in
        // the copy that is gone. So the run begins again from the prompt.
        const expired = Object.assign(new Error('Interaction not found'), { status: 404 });
        create
            .mockRejectedValueOnce(expired)
            .mockResolvedValueOnce(reply('v1_new', { output_text: '{"action":"final","output":{"ok":true}}' }));

        const result = await runGeminiInteractionsAgent(options({
            checkpoint: {
                version: 1,
                format: 'gemini-interactions',
                provider: 'gemini',
                model: 'gemini-3.1-pro',
                state: 'continue',
                interactionId: 'v1_gone',
                nextInput: [{ type: 'function_result', call_id: 'call_1', name: 't', result: '[]' }],
                usedTools: ['t'],
                toolCallCount: 3,
                finalWithoutTools: true,
                calledPastBudget: true,
                turns: 2,
                transcript: [],
                usage: { input: 500, output: 50, inputChars: 0, outputChars: 0, cached: 0 },
                usageAccounted: false,
            } as any,
        }));

        expect(result.output).toEqual({ ok: true });
        // The dead handle went out once, and the retry opened a new conversation with
        // the prompt and a budget nobody has spent yet.
        expect(create.mock.calls[0][1].previousInteractionId).toBe('v1_gone');
        expect(create.mock.calls[1][1].previousInteractionId).toBeUndefined();
        expect(create.mock.calls[1][1].input).toBe('user');
        expect(create.mock.calls[1][1].toolChoice).toBe('auto');
        expect(create.mock.calls[1][1].systemInstruction).toBe('system');
        // What the lost turns cost was still spent.
        expect(result.usage.input).toBe(600);
    });

    it('asks Google to forget the conversation once the answer is safe, and not before', async () => {
        const order: string[] = [];
        forget.mockImplementation(async (_creds: unknown, ids: string[]) => { order.push(`forget ${ids.join()}`); });
        create
            .mockResolvedValueOnce(reply('v1_a', { status: 'requires_action', steps: [callStep('call_1', 't', {})] }))
            .mockResolvedValueOnce(reply('v1_b', { output_text: '{"done":true}' }));

        await runGeminiInteractionsAgent(options({
            tools: [{ name: 't', description: 'd', parameters: {}, run: jest.fn().mockResolvedValue([]) }],
            onCheckpoint: (checkpoint) => { order.push(checkpoint.state); },
        }));

        expect(order).toEqual(['continue', 'complete', 'forget v1_a,v1_b']);
    });

    it('keeps the conversation of a run that has not answered yet', async () => {
        create.mockResolvedValue(reply('v1_a', { status: 'requires_action', steps: [callStep('call_1', 't', {})] }));

        await runGeminiInteractionsAgent(options({
            maxTurns: 1,
            tools: [{ name: 't', description: 'd', parameters: {}, run: jest.fn().mockResolvedValue([]) }],
        }));

        expect(forget).not.toHaveBeenCalled();
    });

    it('does not mistake a tool result that mentions an interaction for a dead handle', async () => {
        // The predicate needs both halves. A 404 alone is any missing resource, and a
        // message alone would match prose — reopening a live conversation would throw
        // away every turn already paid for.
        const other = Object.assign(new Error('model not found'), { status: 404 });
        create.mockRejectedValue(other);

        await expect(runGeminiInteractionsAgent(options())).rejects.toThrow('model not found');
        expect(create).toHaveBeenCalledTimes(1);
    });

    it('answers every call the model made, then takes the final JSON', async () => {
        const search = jest.fn().mockResolvedValue([{ text: 'Tabita porge Kishot a Remi.' }]);
        create
            .mockResolvedValueOnce(reply('v1_a', {
                status: 'requires_action',
                steps: [{ type: 'thought' }, callStep('call_1', 'search_transcripts', { query: 'doll' })],
            }))
            .mockResolvedValueOnce(reply('v1_b', { output_text: '{"action":"final","output":{"recipient":"Remi"}}' }));

        const result = await runGeminiInteractionsAgent(options({
            tools: [{ name: 'search_transcripts', description: 'search', parameters: { query: 'q' }, run: search }],
            requireToolUse: true,
        }));

        expect(search).toHaveBeenCalledWith({ query: 'doll' });
        expect(result.output).toEqual({ recipient: 'Remi' });

        // The second request continues the first rather than restating it: the history
        // is Google's, and this is the handle to it.
        const second = create.mock.calls[1][1];
        expect(second.previousInteractionId).toBe('v1_a');
        // Google keeps inputs and outputs, not this: system_instruction is scoped to one
        // interaction, and a turn that omits it runs without it.
        expect(second.systemInstruction).toBe('system');
        expect(second.input).toEqual([{
            type: 'function_result',
            call_id: 'call_1',
            name: 'search_transcripts',
            result: expect.stringContaining('Tabita porge Kishot a Remi.'),
        }]);
    });

    it('never forces a tool beside a response schema, and refuses the answer instead', async () => {
        // `any` with a schema is a 400 («Forced function calling (ANY mode) with a response
        // mime type: 'application/json' is unsupported»), and changing tool_choice on the
        // next turn would lose the cache.
        create
            .mockResolvedValueOnce(reply('v1_a', { output_text: '{"ok":true}' }))
            .mockResolvedValueOnce(reply('v1_b', { output_text: '{"ok":true}' }));

        const result = await runGeminiInteractionsAgent(options({
            maxTurns: 2,
            jsonMode: true,
            outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
            requireToolUse: true,
            tools: [{ name: 't', description: 'd', parameters: {}, run: jest.fn() }],
        }));

        expect(create.mock.calls.map(call => call[1].toolChoice)).toEqual(['auto', 'auto']);
        expect(create.mock.calls[0][1].responseSchema).toBeDefined();
        // Two answers, no tool used: neither was accepted.
        expect(result.output).toBeNull();
    });

    it('keeps tool_choice still when the budget runs out, so the cache survives', async () => {
        // The implicit cache reads the whole conversation back only while tool_choice does
        // not change. Being told is enough for a model that listens…
        create
            .mockResolvedValueOnce(reply('v1_a', { status: 'requires_action', steps: [callStep('call_1', 't', {})] }))
            .mockResolvedValueOnce(reply('v1_b', { output_text: '{"done":true}' }));

        await runGeminiInteractionsAgent(options({
            tools: [{ name: 't', description: 'd', parameters: {}, run: jest.fn().mockResolvedValue([]) }],
            maxToolCalls: 1,
        }));

        expect(create.mock.calls.map(call => call[1].toolChoice)).toEqual(['auto', 'auto']);
    });

    it('says the budget is spent inside the last result, never as a step of its own', async () => {
        // A `user_input` step beside the results loses the implicit cache of the whole
        // conversation: 0 hits of 3 with it, 9 of 9 without (gemini-3.8-flash, 2026-11-25).
        create
            .mockResolvedValueOnce(reply('v1_a', {
                status: 'requires_action',
                steps: [callStep('call_1', 't', {}), callStep('call_2', 't', {})],
            }))
            .mockResolvedValueOnce(reply('v1_b', { output_text: '{"done":true}' }));

        await runGeminiInteractionsAgent(options({
            maxToolCalls: 2,
            tools: [{ name: 't', description: 'd', parameters: {}, run: jest.fn().mockResolvedValue([]) }],
        }));

        const input = create.mock.calls[1][1].input;
        expect(input.map((step: any) => step.type)).toEqual(['function_result', 'function_result']);
        expect(input[0].result).not.toContain(ENOUGH_TOOLS);
        expect(input[1].result.endsWith(ENOUGH_TOOLS)).toBe(true);
    });

    it('closes the tool budget as a fact for a model that ignores it', async () => {
        // …and a thorough one that keeps calling would spend every remaining turn on it.
        const run = jest.fn().mockResolvedValue([]);
        create
            .mockResolvedValueOnce(reply('v1_a', { status: 'requires_action', steps: [callStep('call_1', 't', {})] }))
            .mockResolvedValueOnce(reply('v1_b', { status: 'requires_action', steps: [callStep('call_2', 't', {})] }))
            .mockResolvedValueOnce(reply('v1_c', { output_text: '{"done":true}' }));

        await runGeminiInteractionsAgent(options({
            tools: [{ name: 't', description: 'd', parameters: {}, run }],
            maxToolCalls: 1,
        }));

        expect(create.mock.calls.map(call => call[1].toolChoice)).toEqual(['auto', 'auto', 'none']);
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('counts deliberation as output across turns', async () => {
        create
            .mockResolvedValueOnce(reply('v1_a', {
                status: 'requires_action',
                steps: [callStep('call_1', 't', {})],
            }))
            .mockResolvedValueOnce(reply('v1_b', { output_text: '{"done":true}' }));

        const result = await runGeminiInteractionsAgent(options({
            tools: [{ name: 't', description: 'd', parameters: {}, run: jest.fn().mockResolvedValue([]) }],
        }));

        // Two replies of 10 output + 40 thought each. Reading only the field named
        // `output` would report 20 for 100 tokens of billable output.
        expect(result.usage.output).toBe(100);
        expect(result.usage.input).toBe(200);
    });

    it('checkpoints a handle to the conversation, not a copy of it', async () => {
        const saved: any[] = [];
        create
            .mockResolvedValueOnce(reply('v1_a', {
                status: 'requires_action',
                steps: [callStep('call_1', 't', {})],
            }))
            .mockResolvedValueOnce(reply('v1_b', { output_text: '{"done":true}' }));

        await runGeminiInteractionsAgent(options({
            tools: [{ name: 't', description: 'd', parameters: {}, run: jest.fn().mockResolvedValue([]) }],
            onCheckpoint: (checkpoint) => { saved.push(checkpoint); },
        }));

        expect(saved[0]).toMatchObject({ format: 'gemini-interactions', state: 'continue', interactionId: 'v1_a' });
        expect(saved[saved.length - 1]).toMatchObject({ state: 'complete', output: { done: true } });
        // No `history` key: what makes this checkpoint small is also what makes it a
        // pointer at server state, and that distinction has to stay visible.
        expect(saved[0]).not.toHaveProperty('history');
    });

    it('sends the invariant block inline, byte for byte, so the two transports stay comparable', async () => {
        // There is no `cached_content` on an interaction, so the explicit cache is not
        // available here — and what makes a cache-on run comparable with a cache-off one
        // is that the second inlines the block unchanged. This transport is always the
        // second case, which is the whole basis for measuring it against the other.
        create.mockResolvedValue(reply('v1_a', { output_text: '{"done":true}' }));
        const cachedPrefix = { key: 'k', sessionId: 's', text: 'the transcript' };

        await runGeminiInteractionsAgent(options({ maxTurns: 1, cachedPrefix }));

        expect(create.mock.calls[0][1].input)
            .toBe(inlineCachedPrefix(options({ cachedPrefix })));
    });

    it('returns a completed checkpoint without asking the provider again', async () => {
        const result = await runGeminiInteractionsAgent(options({
            checkpoint: {
                version: 1,
                format: 'gemini-interactions',
                provider: 'gemini',
                model: 'gemini-3.1-pro',
                state: 'complete',
                interactionId: 'v1_a',
                output: { recipient: 'Remi' },
                usedTools: ['t'],
                toolCallCount: 1,
                finalWithoutTools: false,
                turns: 2,
                transcript: [],
                usage: { input: 1, output: 2, inputChars: 3, outputChars: 4, cached: 0 },
                usageAccounted: true,
            },
        }));

        expect(result.output).toEqual({ recipient: 'Remi' });
        expect(create).not.toHaveBeenCalled();
        // Already on the ledger: counting it again would bill the table twice for a
        // turn it paid for before the process died.
        expect(result.usage.output).toBe(0);
    });
});
