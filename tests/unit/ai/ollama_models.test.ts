import { clearHealthCache, isOllamaAlive, listOllamaModels } from '../../../src/bard/ai/resolver';

// The local-node probes go through `fetchWithoutDeadline` (one unpooled connection per call, see
// localTransport.ts), so the stub below is what `global.fetch` used to be for them.
jest.mock('../../../src/bard/ai/localTransport', () => ({
    ...jest.requireActual('../../../src/bard/ai/localTransport'),
    fetchWithoutDeadline: (...args: unknown[]) => (global.fetch as any)(...args),
}));


/**
 * What is installed on the table's own Ollama node.
 *
 * No catalogue can know this — the models on someone's home PC are known only
 * by that PC — so `/api/tags` is the only truthful source, and the one call
 * answers both «is it up?» and «what is on it?».
 */

const originalFetch = global.fetch;

function answerWith(body: unknown, ok = true): void {
    global.fetch = jest.fn().mockResolvedValue({
        ok,
        json: async () => body,
    }) as unknown as typeof fetch;
}

describe('Ollama installed models', () => {
    beforeEach(() => {
        clearHealthCache();
    });

    afterAll(() => {
        global.fetch = originalFetch;
    });

    it('reads the tags the node reports, with what each weighs on it', async () => {
        answerWith({
            models: [
                { name: 'qwen3:14b', size: 9_000_000_000 },
                { name: 'gemma3:12b', size: 8_200_000_000 },
            ],
        });

        // The size used to be discarded by the parse. It is the number that
        // decides whether a 20GB model can load on a 16GB card, and nothing
        // else in the settings page could know it.
        await expect(listOllamaModels('http://pc:11434/v1')).resolves.toEqual([
            { name: 'qwen3:14b', sizeMb: 8583 },
            { name: 'gemma3:12b', sizeMb: 7820 },
        ]);
    });

    it('reports an absent or nonsensical size as unknown, never as zero', async () => {
        answerWith({ models: [{ name: 'a' }, { name: 'b', size: 0 }, { name: 'c', size: 'big' }] });

        await expect(listOllamaModels('http://pc:11434/v1')).resolves.toEqual([
            { name: 'a', sizeMb: null },
            { name: 'b', sizeMb: null },
            { name: 'c', sizeMb: null },
        ]);
    });

    it('asks the native API, not the OpenAI-compatible one', async () => {
        answerWith({ models: [] });

        await listOllamaModels('http://pc:11434/v1');

        expect(global.fetch).toHaveBeenCalledWith(
            'http://pc:11434/api/tags',
            expect.anything(),
        );
    });

    it('distinguishes a node that is up but empty from one that is unreachable', async () => {
        answerWith({ models: [] });
        await expect(listOllamaModels('http://empty:11434')).resolves.toEqual([]);

        clearHealthCache();
        global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
        await expect(listOllamaModels('http://off:11434')).resolves.toBeNull();
    });

    it('treats a non-2xx answer as unreachable', async () => {
        answerWith({}, false);
        await expect(listOllamaModels('http://broken:11434')).resolves.toBeNull();
    });

    it('ignores entries without a usable name', async () => {
        answerWith({ models: [{ name: 'qwen3:8b', size: 5_000_000_000 }, {}, { name: 42 }] });

        await expect(listOllamaModels('http://pc:11434')).resolves.toEqual([
            { name: 'qwen3:8b', sizeMb: 4768 },
        ]);
    });

    it('answers liveness from the same call rather than a second one', async () => {
        answerWith({ models: [{ name: 'qwen3:8b' }] });

        await listOllamaModels('http://pc:11434');
        await expect(isOllamaAlive('http://pc:11434')).resolves.toBe(true);

        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('caches the outcome so a settings page does not hammer a home PC', async () => {
        answerWith({ models: [{ name: 'qwen3:8b' }] });

        await listOllamaModels('http://pc:11434');
        await listOllamaModels('http://pc:11434');

        expect(global.fetch).toHaveBeenCalledTimes(1);
    });
});
