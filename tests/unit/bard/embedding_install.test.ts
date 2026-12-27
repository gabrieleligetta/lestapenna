const listOllamaModels = jest.fn();
const fetchWithoutDeadline = jest.fn();

jest.mock('../../../src/bard/ai/resolver', () => ({
    listOllamaModels: (...args: unknown[]) => listOllamaModels(...args),
    stripV1Suffix: (url: string) => url.replace(/\/v1\/?$/, ''),
    clearHealthCache: jest.fn(),
}));
jest.mock('../../../src/bard/ai/localTransport', () => ({
    fetchWithoutDeadline: (...args: unknown[]) => fetchWithoutDeadline(...args),
}));
jest.mock('../../../src/bard/ai/transcription', () => ({ resolveRemoteMachine: jest.fn(() => null) }));
jest.mock('../../../src/services/wake/machine', () => ({ ensureTableMachineAwake: jest.fn() }));

import { ensureLocalEmbeddingModel } from '../../../src/bard/ai/embeddingRuntime';

describe('local embedding installation', () => {
    beforeEach(() => jest.clearAllMocks());

    it('does not pull an already installed model', async () => {
        listOllamaModels.mockResolvedValue([{ name: 'qwen3-embedding:0.6b' }]);
        await expect(ensureLocalEmbeddingModel(
            { guildId: 'g1' }, 'http://table/ollama/v1', 'qwen3-embedding:0.6b',
        )).resolves.toBe('already-installed');
        expect(fetchWithoutDeadline).not.toHaveBeenCalled();
    });

    it('asks the companion Ollama proxy to pull a missing model', async () => {
        listOllamaModels.mockResolvedValue([]);
        fetchWithoutDeadline.mockResolvedValue(new Response('{}', { status: 200 }));
        await expect(ensureLocalEmbeddingModel(
            { guildId: 'g1' }, 'http://table/ollama/v1', 'qwen3-embedding:0.6b',
        )).resolves.toBe('installed');
        expect(fetchWithoutDeadline).toHaveBeenCalledWith(
            'http://table/ollama/api/pull',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ model: 'qwen3-embedding:0.6b', stream: false }),
            }),
        );
    });
});
