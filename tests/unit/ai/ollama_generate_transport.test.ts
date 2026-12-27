const mockNativeChat = jest.fn();
const mockCompatChat = jest.fn();

jest.mock('../../../src/bard/ai/resolver', () => ({
    resolveAgentNumCtx: jest.fn().mockResolvedValue(262_144)
}));
jest.mock('../../../src/bard/ai/ollamaNativeChat', () => ({
    createOllamaNativeChatCompletion: (...args: any[]) => mockNativeChat(...args)
}));
jest.mock('../../../src/monitor', () => ({
    monitor: { logAIRequestWithCost: jest.fn() }
}));
jest.mock('../../../src/bard/geminiNativeGenerate', () => ({
    shouldUseGeminiNative: () => false,
    resolveLightModel: (_provider: string, model: string) => model,
    generateGeminiNativeJson: jest.fn(),
    generateGeminiNativeText: jest.fn()
}));
jest.mock('../../../src/bard/anthropicNativeGenerate', () => ({
    shouldUseAnthropicNative: () => false,
    generateAnthropicNativeJson: jest.fn(),
    generateAnthropicNativeText: jest.fn()
}));

import { generateJson } from '../../../src/bard/llm/generate';
import { resolveAgentNumCtx } from '../../../src/bard/ai/resolver';

describe('non-agentic Ollama generation', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockNativeChat.mockResolvedValue({
            choices: [{ message: { content: '{"entities":[]}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 3 }
        });
    });

    it('uses native /api/chat so num_ctx is not discarded by the compatibility endpoint', async () => {
        const result = await generateJson({
            route: {
                client: { chat: { completions: { create: mockCompatChat } } },
                model: 'qwen36-moe-q4kxl:latest',
                provider: 'ollama',
                creds: {
                    provider: 'ollama',
                    baseUrl: 'http://table-pc:11434/v1',
                    scope: { guildId: 'g1', campaignId: 2 }
                },
                scope: { guildId: 'g1', campaignId: 2 }
            } as any,
            label: 'metadata',
            system: 'system',
            prompt: 'session transcript',
            maxTokensNative: 8_000
        });

        expect(mockCompatChat).not.toHaveBeenCalled();
        expect(mockNativeChat).toHaveBeenCalledWith({
            baseUrl: 'http://table-pc:11434/v1',
            model: 'qwen36-moe-q4kxl:latest',
            messages: [
                { role: 'system', content: 'system' },
                { role: 'user', content: 'session transcript' }
            ],
            numCtx: 262_144,
            numPredict: 8_000,
            format: 'json'
        });
        expect(result.parsed).toEqual({ entities: [] });
        expect(result.finishReason).toBe('stop');
    });

    it('disables Ollama thinking for low-effort structured extraction', async () => {
        await generateJson({
            route: {
                client: { chat: { completions: { create: mockCompatChat } } },
                model: 'qwen36-moe-q4kxl:latest', provider: 'ollama',
                creds: { provider: 'ollama', baseUrl: 'http://table-pc:11434/v1' },
                scope: { guildId: 'g1', campaignId: 2 }
            } as any,
            label: 'metadata', system: 'system', prompt: 'session transcript',
            maxTokensNative: 8_000, reasoningEffort: 'low'
        });

        expect(mockNativeChat).toHaveBeenCalledWith(expect.objectContaining({ think: false }));
    });

    it('applies the temperature and context ceiling stored beside the phase model', async () => {
        await generateJson({
            route: {
                client: { chat: { completions: { create: mockCompatChat } } },
                model: 'bonsai-2', provider: 'ollama',
                creds: { provider: 'ollama', baseUrl: 'http://table-pc:11434/v1' },
                scope: { guildId: 'g1', campaignId: 2 },
                temperature: 0.5,
                contextTokens: 131_072,
            } as any,
            label: 'metadata', system: 'system', prompt: 'session transcript',
            temperature: 0,
        });

        expect(resolveAgentNumCtx).toHaveBeenCalledWith('bonsai-2', 'http://table-pc:11434/v1', 131_072);
        expect(mockNativeChat).toHaveBeenCalledWith(expect.objectContaining({ temperature: 0.5 }));
    });

    it('rejects a JSON response truncated before its final answer', async () => {
        mockNativeChat.mockResolvedValueOnce({
            choices: [{ message: { content: '' }, finish_reason: 'length' }],
            usage: { prompt_tokens: 12, completion_tokens: 8_000 }
        });

        await expect(generateJson({
            route: {
                client: { chat: { completions: { create: mockCompatChat } } },
                model: 'qwen36-moe-q4kxl:latest', provider: 'ollama',
                creds: { provider: 'ollama', baseUrl: 'http://table-pc:11434/v1' },
                scope: { guildId: 'g1', campaignId: 2 }
            } as any,
            label: 'metadata', system: 'system', prompt: 'session transcript',
            maxTokensNative: 8_000
        })).rejects.toThrow(/JSON output truncated/);
    });
});
