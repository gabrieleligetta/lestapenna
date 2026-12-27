import { clearHealthCache, resolveAgentNumCtx, DEFAULT_AGENT_NUM_CTX } from '../../../src/bard/ai/resolver';
import { localModelContextRepository } from '../../../src/db';

// The local-node probes go through `fetchWithoutDeadline` (one unpooled connection per call, see
// localTransport.ts), so the stub below is what `global.fetch` used to be for them.
jest.mock('../../../src/bard/ai/localTransport', () => ({
    ...jest.requireActual('../../../src/bard/ai/localTransport'),
    fetchWithoutDeadline: (...args: unknown[]) => (global.fetch as any)(...args),
}));


/**
 * The context window asked of Ollama used to be the literal 32768 repeated at six call sites,
 * tied to nothing the hardware or the model reported. `/api/show` states what the GGUF actually
 * declares, so the model's architecture caps the request and the env var stays the tuning knob.
 *
 * `resolveAgentNumCtx` throws when neither the env override nor a measurement is available
 * (resolver.ts — a deliberate hardening against a silent 32k fallback), so every test below that
 * isn't specifically about that guard seeds a measurement to stand in for a real
 * `npm run ai:probe-context` run.
 */

const originalFetch = global.fetch;
const NODE = 'http://table-pc:11434';

function declaresContextLength(contextLength: number): jest.Mock {
    const mock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ model_info: { 'qwen3.context_length': contextLength, 'qwen3.block_count': 40 } })
    });
    global.fetch = mock as unknown as typeof fetch;
    return mock;
}

function measured(model: string, usable: number): void {
    localModelContextRepository.save({
        node_key: NODE,
        model,
        usable_context: usable,
        architectural_context: null,
        ollama_version: '0.32.15',
        source: 'ladder'
    });
}

describe('resolveAgentNumCtx', () => {
    beforeEach(() => {
        clearHealthCache();
        delete process.env.AGENTIC_OLLAMA_NUM_CTX;
        localModelContextRepository.forget(NODE, 'qwen3:8b');
        localModelContextRepository.forget(NODE, 'qwen3:14b');
        localModelContextRepository.forget(NODE, 'missing:model');
    });

    afterAll(() => {
        global.fetch = originalFetch;
        delete process.env.AGENTIC_OLLAMA_NUM_CTX;
        localModelContextRepository.forget(NODE, 'qwen3:8b');
        localModelContextRepository.forget(NODE, 'qwen3:14b');
        localModelContextRepository.forget(NODE, 'missing:model');
    });

    it('throws when neither an override nor a measurement is available', async () => {
        declaresContextLength(8192);
        await expect(resolveAgentNumCtx('qwen3:8b', NODE)).rejects.toThrow(/Could not measure the usable context/);
    });

    it('caps the request at what the model declares', async () => {
        measured('qwen3:8b', 1_000_000);
        declaresContextLength(8192);
        await expect(resolveAgentNumCtx('qwen3:8b', NODE)).resolves.toBe(8192);
    });

    it('does not inflate the request just because the model could hold more', async () => {
        measured('qwen3:14b', DEFAULT_AGENT_NUM_CTX);
        declaresContextLength(131072);
        await expect(resolveAgentNumCtx('qwen3:14b', NODE)).resolves.toBe(DEFAULT_AGENT_NUM_CTX);
    });

    it('treats the env var as the knob and the model as the ceiling', async () => {
        process.env.AGENTIC_OLLAMA_NUM_CTX = '65536';
        declaresContextLength(131072);
        await expect(resolveAgentNumCtx('qwen3:14b', NODE)).resolves.toBe(65536);

        clearHealthCache();
        declaresContextLength(8192);
        await expect(resolveAgentNumCtx('qwen3:8b', NODE)).resolves.toBe(8192);
    });

    it('lets a VRAM-derived safe context tighten the ceiling further', async () => {
        // The seam for GET /llm/capabilities: nothing supplies this yet, but when the host-side
        // probe lands it must be able to shrink the window without touching this function.
        measured('qwen3:14b', 1_000_000);
        declaresContextLength(131072);
        await expect(resolveAgentNumCtx('qwen3:14b', NODE, 12000)).resolves.toBe(12000);
    });

    it('ignores a safe context that is absent or nonsensical', async () => {
        measured('qwen3:14b', DEFAULT_AGENT_NUM_CTX);
        declaresContextLength(131072);
        await expect(resolveAgentNumCtx('qwen3:14b', NODE, 0)).resolves.toBe(DEFAULT_AGENT_NUM_CTX);
        await expect(resolveAgentNumCtx('qwen3:14b', NODE, undefined)).resolves.toBe(DEFAULT_AGENT_NUM_CTX);
    });

    it('falls back to the measured value when the node cannot be reached', async () => {
        measured('qwen3:14b', DEFAULT_AGENT_NUM_CTX);
        global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
        await expect(resolveAgentNumCtx('qwen3:14b', NODE)).resolves.toBe(DEFAULT_AGENT_NUM_CTX);
    });

    it('falls back to the measured value when the node answers without model_info', async () => {
        measured('qwen3:14b', DEFAULT_AGENT_NUM_CTX);
        global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) }) as unknown as typeof fetch;
        await expect(resolveAgentNumCtx('qwen3:14b', NODE)).resolves.toBe(DEFAULT_AGENT_NUM_CTX);
    });

    it('falls back to the measured value on a non-2xx answer', async () => {
        measured('missing:model', DEFAULT_AGENT_NUM_CTX);
        global.fetch = jest.fn().mockResolvedValue({ ok: false, json: async () => ({}) }) as unknown as typeof fetch;
        await expect(resolveAgentNumCtx('missing:model', NODE)).resolves.toBe(DEFAULT_AGENT_NUM_CTX);
    });

    it('asks the node once per model within the cache window', async () => {
        measured('qwen3:8b', 1_000_000);
        const mock = declaresContextLength(8192);
        await resolveAgentNumCtx('qwen3:8b', NODE);
        await resolveAgentNumCtx('qwen3:8b', NODE);
        expect(mock).toHaveBeenCalledTimes(1);
    });

    it('ignores a trailing /v1 so the OpenAI-compatible URL hits the native endpoint', async () => {
        measured('qwen3:8b', 1_000_000);
        const mock = declaresContextLength(8192);
        await resolveAgentNumCtx('qwen3:8b', `${NODE}/v1`);
        expect(mock.mock.calls[0][0]).toBe(`${NODE}/api/show`);
    });
});
