/**
 * What an agent loop says it spent has to be what the provider said it spent.
 *
 * Four paths reach a provider — the OpenAI-compatible loop, the two native ones, and the
 * programmatic-tool-calling flow — and each of them accumulates its own `usage`, which is the
 * object the call site turns into money. On 23-08-2026 two of the four were quietly dropping the
 * `cached` count: the discount the table had already paid for was never credited, and roughly
 * 188.000 tokens on one session were billed at the full rate. Nothing in the suite could see it,
 * because nothing compared what a loop *returns* with what the provider *declared*.
 *
 * So that is the whole of this file: declare a known usage at the seam each path really uses, and
 * assert the result matches it field for field. `cached` is deliberately non-zero everywhere,
 * because zero is exactly the value a forgotten field produces.
 */

const mockGenerateText: any = jest.fn();
jest.mock('../../../src/bard/llm/generate', () => ({
    generateText: (...args: any[]) => mockGenerateText(...args),
}));

const mockGeminiSend: any = jest.fn();
let mockGeminiHistory: any[] = [];
const mockGeminiCreate: any = jest.fn((params: any) => ({
    sendMessage: (...args: any[]) => mockGeminiSend(...args),
    getHistory: () => structuredClone(mockGeminiHistory.length ? mockGeminiHistory : (params.history ?? [])),
}));
jest.mock('@google/genai', () => ({
    FunctionCallingConfigMode: { ANY: 'ANY', AUTO: 'AUTO', NONE: 'NONE' },
    GoogleGenAI: class {
        chats = { create: (...args: any[]) => mockGeminiCreate(...args) };
        models = { generateContent: (...a: any[]) => mockGeminiSend(...a) };
    },
}));

const mockAnthropicCreate: any = jest.fn();
jest.mock('@anthropic-ai/sdk', () => ({
    __esModule: true,
    default: class {
        messages = { create: (...a: any[]) => mockAnthropicCreate(...a) };
    },
}));

import { runAgent } from '../../../src/bard/agent/runtime';
import { runCodeModeAgent } from '../../../src/bard/agent/codeMode';

const FINAL = JSON.stringify({ action: 'final', output: { ok: true } });

/** A usable credential: an unusable one is refused before any provider is reached. */
function creds(provider: string) {
    return {
        provider, apiKey: { reveal: () => 'test-key' }, source: 'guild',
        secretKey: null, scope: { guildId: 'g1' },
    } as any;
}

function options(provider: string, client: any = {}) {
    return {
        name: 'Test',
        client,
        model: 'm-test',
        provider,
        creds: creds(provider),
        scope: { guildId: 'g1', campaignId: 1 },
        systemPrompt: 'system',
        userPrompt: 'user',
        tools: [],
        maxTurns: 2,
    } as any;
}

describe('an agent loop reports the usage its provider declared', () => {
    beforeEach(() => {
        mockGenerateText.mockReset();
        mockGeminiSend.mockReset();
        mockGeminiCreate.mockClear();
        mockGeminiHistory = [];
        mockAnthropicCreate.mockReset();
    });

    // The path that was still dropping `cached` when this file was written. OpenAI reports its
    // automatic prompt caching in prompt_tokens_details, inside prompt_tokens — so a loop that
    // reads only prompt_tokens bills a discounted prompt at the full rate.
    it('openai-compatible loop: keeps prompt_tokens_details.cached_tokens', async () => {
        const client = {
            chat: {
                completions: {
                    create: jest.fn().mockResolvedValue({
                        choices: [{ message: { content: FINAL } }],
                        usage: {
                            prompt_tokens: 1000,
                            completion_tokens: 50,
                            prompt_tokens_details: { cached_tokens: 800 },
                        },
                    }),
                },
            },
        };

        const result = await runAgent(options('openai', client));

        expect(result.usage.input).toBe(1000);
        expect(result.usage.output).toBe(50);
        expect(result.usage.cached).toBe(800);
    });

    it('gemini native loop: keeps cachedContentTokenCount', async () => {
        mockGeminiSend.mockResolvedValue({
            text: FINAL,
            functionCalls: [],
            usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 50, cachedContentTokenCount: 800 },
        });

        const result = await runAgent(options('gemini'));

        expect(result.usage.input).toBe(1000);
        expect(result.usage.output).toBe(50);
        expect(result.usage.cached).toBe(800);
    });

    it('gemini resumes its native history after a later turn fails', async () => {
        const oldRetries = process.env.AI_TRANSIENT_RETRIES;
        process.env.AI_TRANSIENT_RETRIES = '1';
        const lookup = jest.fn().mockResolvedValue([{ name: 'Retore delle Spore' }]);
        const history = [
            { role: 'user', parts: [{ text: 'question' }] },
            { role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'lookup', args: { q: 'Retore' } } }] },
        ];
        mockGeminiHistory = history;
        mockGeminiSend
            .mockResolvedValueOnce({
                text: '',
                functionCalls: [{ id: 'call-1', name: 'lookup', args: { q: 'Retore' } }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
            })
            .mockRejectedValueOnce(Object.assign(new Error('high demand'), { status: 503 }));

        let checkpoint: any;
        try {
            await runAgent({
                ...options('gemini'),
                tools: [{ name: 'lookup', description: 'lookup', parameters: { q: 'query' }, run: lookup }],
                onCheckpoint: (value: any) => { checkpoint = value; },
            });
            throw new Error('expected provider failure');
        } catch (error: any) {
            checkpoint = error.agentCheckpoint;
        }

        expect(lookup).toHaveBeenCalledTimes(1);
        expect(checkpoint).toMatchObject({
            provider: 'gemini',
            state: 'continue',
            history,
            toolCallCount: 1,
            turns: 1,
        });
        expect(checkpoint.nextMessage[0].functionResponse).toMatchObject({
            id: 'call-1',
            name: 'lookup',
        });

        mockGeminiSend.mockReset();
        mockGeminiSend.mockResolvedValue({
            text: FINAL,
            functionCalls: [],
            usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
        });
        const result = await runAgent({
            ...options('gemini'),
            tools: [{ name: 'lookup', description: 'lookup', parameters: { q: 'query' }, run: lookup }],
            checkpoint: { ...checkpoint, usageAccounted: true },
        });

        const resumedCreate = mockGeminiCreate.mock.calls.at(-1)?.[0];
        expect(resumedCreate.history).toEqual(history);
        expect(mockGeminiSend.mock.calls[0][0].message).toEqual(checkpoint.nextMessage);
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(result.output).toEqual({ ok: true });
        expect(result.usage.input).toBe(40);
        if (oldRetries === undefined) delete process.env.AI_TRANSIENT_RETRIES;
        else process.env.AI_TRANSIENT_RETRIES = oldRetries;
    });

    it('anthropic native loop: keeps cache_read_input_tokens', async () => {
        mockAnthropicCreate.mockResolvedValue({
            content: [{ type: 'text', text: FINAL }],
            usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 800 },
        });

        const result = await runAgent(options('anthropic'));

        expect(result.usage.input).toBe(1000);
        expect(result.usage.output).toBe(50);
        expect(result.usage.cached).toBe(800);
    });

    it('anthropic resumes Messages API tool results without executing the tool again', async () => {
        const lookup = jest.fn().mockResolvedValue([{ name: 'Retore delle Spore' }]);
        mockAnthropicCreate.mockResolvedValueOnce({
            content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'Retore' } }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 100, output_tokens: 20 },
        });
        const first = await runAgent({
            ...options('anthropic'),
            maxTurns: 1,
            tools: [{ name: 'lookup', description: 'lookup', parameters: { q: 'query' }, run: lookup }],
            onCheckpoint: () => undefined,
        });

        expect(first.output).toBeNull();
        expect(first.checkpoint).toMatchObject({
            provider: 'anthropic',
            state: 'continue',
            toolCallCount: 1,
        });
        const checkpoint = { ...first.checkpoint!, usageAccounted: true } as any;
        let resumedMessages: any[] = [];
        mockAnthropicCreate.mockImplementationOnce(async (params: any) => {
            resumedMessages = structuredClone(params.messages);
            return {
                content: [{ type: 'text', text: FINAL }],
                stop_reason: 'end_turn',
                usage: { input_tokens: 40, output_tokens: 10 },
            };
        });
        const second = await runAgent({
            ...options('anthropic'),
            maxTurns: 1,
            tools: [{ name: 'lookup', description: 'lookup', parameters: { q: 'query' }, run: lookup }],
            checkpoint,
        });

        expect(resumedMessages[resumedMessages.length - 1].content[0]).toMatchObject({
            type: 'tool_result',
            tool_use_id: 'toolu_1',
        });
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(second.output).toEqual({ ok: true });
        expect(second.usage.input).toBe(40);
    });

    it.each(['openai', 'ollama'] as const)(
        '%s resumes its compatible tool-call messages without executing the tool again',
        async (provider) => {
            const oldNative = process.env.AGENTIC_OLLAMA_NATIVE_API;
            const oldNumCtx = process.env.AGENTIC_OLLAMA_NUM_CTX;
            const oldFetch = global.fetch;
            if (provider === 'ollama') {
                process.env.AGENTIC_OLLAMA_NATIVE_API = 'false';
                process.env.AGENTIC_OLLAMA_NUM_CTX = '8192';
                global.fetch = jest.fn(async () => ({
                    ok: true,
                    json: async () => ({ model_info: { 'test.context_length': 32768 } }),
                })) as any;
            }
            const lookup = jest.fn().mockResolvedValue([{ name: 'Retore delle Spore' }]);
            let resumedMessages: any[] = [];
            const create = jest.fn()
                .mockResolvedValueOnce({
                    choices: [{ message: {
                        content: '',
                        tool_calls: [{
                            id: 'call_1', type: 'function',
                            function: { name: 'lookup', arguments: JSON.stringify({ q: 'Retore' }) },
                        }],
                    } }],
                    usage: { prompt_tokens: 100, completion_tokens: 20 },
                })
                .mockImplementationOnce(async (params: any) => {
                    resumedMessages = structuredClone(params.messages);
                    return {
                        choices: [{ message: { content: FINAL } }],
                        usage: { prompt_tokens: 40, completion_tokens: 10 },
                    };
                });
            const client = { chat: { completions: { create } } };
            const firstOptions = options(provider, client);
            if (provider === 'ollama') firstOptions.creds.baseUrl = 'http://ollama.test';

            const first = await runAgent({
                ...firstOptions,
                maxTurns: 1,
                tools: [{ name: 'lookup', description: 'lookup', parameters: { q: 'query' }, run: lookup }],
                onCheckpoint: () => undefined,
            });
            expect(first.checkpoint).toMatchObject({
                provider,
                state: 'continue',
                toolCallCount: 1,
            });

            const second = await runAgent({
                ...firstOptions,
                maxTurns: 1,
                tools: [{ name: 'lookup', description: 'lookup', parameters: { q: 'query' }, run: lookup }],
                checkpoint: { ...first.checkpoint!, usageAccounted: true } as any,
            });

            expect(resumedMessages[resumedMessages.length - 1]).toMatchObject({
                role: 'tool',
                tool_call_id: 'call_1',
            });
            expect(lookup).toHaveBeenCalledTimes(1);
            expect(second.output).toEqual({ ok: true });
            expect(second.usage.input).toBe(40);

            if (provider === 'ollama') {
                if (oldNative === undefined) delete process.env.AGENTIC_OLLAMA_NATIVE_API;
                else process.env.AGENTIC_OLLAMA_NATIVE_API = oldNative;
                if (oldNumCtx === undefined) delete process.env.AGENTIC_OLLAMA_NUM_CTX;
                else process.env.AGENTIC_OLLAMA_NUM_CTX = oldNumCtx;
                global.fetch = oldFetch;
            }
        },
    );

    // Code mode reaches its provider through the shared dispatcher rather than an SDK, so the seam
    // is `generateText` — and the field it dropped came back through there already resolved. Driven
    // directly rather than through `runAgent`, whose switch is a table setting: which flow a guild
    // chose is a different question from whether the flow counts what it spent.
    it('code mode: keeps the cached count the dispatcher resolved', async () => {
        mockGenerateText.mockResolvedValue({
            content: '```js\nanswer({ ok: true });\n```',
            usage: { input: 1000, output: 50, cached: 800 },
        });

        const result = await runCodeModeAgent(options('gemini'));

        expect(result.usage.input).toBe(1000);
        expect(result.usage.output).toBe(50);
        expect(result.usage.cached).toBe(800);
    });

    it('code mode resumes a paid script at local execution without generating it again', async () => {
        mockGenerateText.mockResolvedValue({
            content: '```js\nanswer({ ok: true });\n```',
            usage: { input: 100, output: 20, cached: 0 },
        });

        let checkpoint: any;
        try {
            await runCodeModeAgent({
                ...options('gemini'),
                onCheckpoint: (value: any) => {
                    checkpoint = value;
                    if (value.state === 'execute') throw new Error('checkpoint storage unavailable');
                },
            });
            throw new Error('expected checkpoint persistence failure');
        } catch (error: any) {
            checkpoint = error.agentCheckpoint;
        }

        expect(checkpoint).toMatchObject({
            format: 'programmatic-code',
            provider: 'gemini',
            state: 'execute',
            pendingCode: 'answer({ ok: true });',
            turns: 1,
        });

        const result = await runCodeModeAgent({
            ...options('gemini'),
            checkpoint: { ...checkpoint, usageAccounted: true },
        });

        expect(mockGenerateText).toHaveBeenCalledTimes(1);
        expect(result.output).toEqual({ ok: true });
        expect(result.usage.input).toBe(0);
        expect(result.checkpoint).toMatchObject({ state: 'complete' });
    });
});
