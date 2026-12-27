const fetchWithoutDeadline = jest.fn();
const resolveRemoteMachine = jest.fn();
const currentGpuLease = jest.fn();
const compatibleCreate = jest.fn();
const resolveEmbedding = jest.fn();

jest.mock('../../../src/bard/ai/resolver', () => ({
    clearHealthCache: jest.fn(),
    listOllamaModels: jest.fn(),
    stripV1Suffix: (url: string) => url.replace(/\/v1\/?$/, ''),
}));
jest.mock('../../../src/bard/ai/embeddings', () => ({
    resolveEmbedding: (...args: unknown[]) => resolveEmbedding(...args),
}));
jest.mock('../../../src/bard/ai/transcription', () => ({
    resolveRemoteMachine: (...args: unknown[]) => resolveRemoteMachine(...args),
}));
jest.mock('../../../src/bard/ai/localTransport', () => ({
    // `/gpu/state` reads the companion through the same unpooled transport as everything else
    // addressed to that machine, so it no longer has a `global.fetch` of its own — the two stubs
    // are kept apart here rather than in the code under test.
    fetchWithoutDeadline: (...args: unknown[]) => (String(args[0]).endsWith('/gpu/state')
        ? (global.fetch as any)(...args)
        : fetchWithoutDeadline(...args)),
}));
jest.mock('../../../src/bard/ai/gpuLease', () => ({
    currentGpuLease: () => currentGpuLease(),
}));
jest.mock('../../../src/services/wake/machine', () => ({ ensureTableMachineAwake: jest.fn() }));
jest.mock('../../../src/bard/ai/providerFactory', () => ({
    createProviderClient: () => ({ embeddings: { create: (...args: unknown[]) => compatibleCreate(...args) } }),
}));
jest.mock('../../../src/monitor', () => ({ monitor: { logAIRequestWithCost: jest.fn() } }));

import {
    CpuEmbeddingUnavailableError,
    embedOnLocalNode,
} from '../../../src/bard/ai/embeddingRuntime';
import { embedText } from '../../../src/bard/llm/embeddings';

const SCOPE = { guildId: 'guild-cpu', campaignId: 2 };
const BASE_URL = 'http://table.test/ollama/v1';
const MODEL = 'qwen3-embedding:0.6b';
const MACHINE = {
    url: 'http://table.test',
    connectTimeoutMs: 1000,
    authHeaders: { 'x-auth-token': 'secret' },
};

function ps(models: string[]): Response {
    return new Response(JSON.stringify({ models: models.map(name => ({ name })) }), { status: 200 });
}

function embedded(): Response {
    return new Response(JSON.stringify({ embeddings: [[0.1, 0.2]], prompt_eval_count: 3 }), { status: 200 });
}

function nativeBody(): any {
    const call = fetchWithoutDeadline.mock.calls.find(([url]) => String(url).endsWith('/api/embed'));
    return JSON.parse(call?.[1]?.body ?? '{}');
}

describe('Ollama embedding placement', () => {
    const originalFetch = global.fetch;

    beforeEach(() => {
        jest.clearAllMocks();
        resolveRemoteMachine.mockReturnValue(MACHINE);
        currentGpuLease.mockReturnValue('session-20');
        resolveEmbedding.mockResolvedValue({
            provider: 'ollama',
            model: MODEL,
            dimension: 1024,
            creds: { provider: 'ollama', source: 'tenant', baseUrl: BASE_URL },
        });
        global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
            owner: 'ollama',
            lease: { holder: 'session-20', expiresAt: Date.now() + 60_000, queue: [] },
            capabilities: { cpuEmbeddingBypass: true },
        }), { status: 200 }));
    });

    afterAll(() => { global.fetch = originalFetch; });

    it('keeps a resident text model on the GPU and embeds on CPU', async () => {
        fetchWithoutDeadline.mockImplementation(async (url: string) =>
            String(url).endsWith('/api/ps') ? ps(['qwen36-moe-q4kxl']) : embedded());

        const result = await embedOnLocalNode(SCOPE, BASE_URL, MODEL, ['query']);

        expect(result.onCpu).toBe(true);
        expect(nativeBody()).toEqual({ model: MODEL, input: ['query'], options: { num_gpu: 0 } });
        const lastCall = fetchWithoutDeadline.mock.calls[fetchWithoutDeadline.mock.calls.length - 1];
        expect(lastCall?.[1]?.headers).toEqual(expect.objectContaining({
            'x-auth-token': 'secret',
        }));
    });

    it('uses CPU when ASR owns the card even if Ollama reports no resident model', async () => {
        fetchWithoutDeadline.mockImplementation(async (url: string) =>
            String(url).endsWith('/api/ps') ? ps([]) : embedded());
        (global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({
            owner: 'asr',
            lease: { holder: 'session-20', expiresAt: Date.now() + 60_000, queue: [] },
            capabilities: { cpuEmbeddingBypass: true },
        }), { status: 200 }));

        await expect(embedOnLocalNode(SCOPE, BASE_URL, MODEL, ['query']))
            .resolves.toEqual(expect.objectContaining({ onCpu: true }));
        expect(nativeBody().options).toEqual({ num_gpu: 0 });
    });

    it('uses the GPU when the companion and Ollama are both free', async () => {
        fetchWithoutDeadline.mockImplementation(async (url: string) =>
            String(url).endsWith('/api/ps') ? ps([]) : embedded());
        (global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({
            owner: null,
            lease: { holder: 'session-20', expiresAt: Date.now() + 60_000, queue: [] },
            capabilities: { cpuEmbeddingBypass: true },
        }), { status: 200 }));

        await expect(embedOnLocalNode(SCOPE, BASE_URL, MODEL, ['query']))
            .resolves.toEqual(expect.objectContaining({ onCpu: false }));
        expect(nativeBody()).toEqual({ model: MODEL, input: ['query'] });
    });

    it('chooses CPU conservatively when state is unavailable inside a lease', async () => {
        fetchWithoutDeadline.mockImplementation(async (url: string) =>
            String(url).endsWith('/api/ps') ? ps([]) : embedded());
        (global.fetch as jest.Mock).mockRejectedValue(new Error('state endpoint unavailable'));

        await embedOnLocalNode(SCOPE, BASE_URL, MODEL, ['query']);
        expect(nativeBody().options).toEqual({ num_gpu: 0 });
    });

    it('honours the explicit GPU placement used by the final RAG batch', async () => {
        fetchWithoutDeadline.mockImplementation(async (url: string) =>
            String(url).endsWith('/api/ps') ? ps(['qwen36-moe-q4kxl']) : embedded());

        await embedOnLocalNode(SCOPE, BASE_URL, MODEL, ['query'], 'gpu');
        expect(nativeBody().options).toBeUndefined();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('never falls back to the compatible GPU endpoint after a CPU failure', async () => {
        fetchWithoutDeadline.mockImplementation(async (url: string) => {
            if (String(url).endsWith('/api/ps')) return ps(['qwen36-moe-q4kxl']);
            return new Response('not enough system memory', { status: 503 });
        });

        await expect(embedText('query', SCOPE, 'query')).rejects.toThrow('fallback GPU vietato');
        expect(compatibleCreate).not.toHaveBeenCalled();
    });

    it('labels a failed CPU allocation distinctly', async () => {
        fetchWithoutDeadline.mockImplementation(async (url: string) => {
            if (String(url).endsWith('/api/ps')) return ps(['qwen36-moe-q4kxl']);
            return new Response('not enough system memory', { status: 503 });
        });

        await expect(embedOnLocalNode(SCOPE, BASE_URL, MODEL, ['query']))
            .rejects.toBeInstanceOf(CpuEmbeddingUnavailableError);
    });
});
