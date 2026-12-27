/**
 * The context window stopped being a constant and became a measurement.
 *
 * These tests pin the two things that make that safe. First, the direction: `resolveAgentNumCtx`
 * used to be a pure `min()`, and a `min()` cannot raise anything — a measured 131072 has to enter
 * as the *requested* value, or the code stays pinned at 32768 forever while holding proof that it
 * is wrong. Second, that an unmeasured node is now a hard stop rather than a silent 32k fallback
 * (see `resolver.ts#resolveAgentNumCtx`) — unless the env var override or an explicit safe ceiling
 * is what's speaking, in which case the historical constant is still reachable on purpose.
 */

// The measuring calls go through the deadline-free transport rather than the global `fetch` (undici
// would cut a legitimate long load at its own 300s). The stubs below still describe the node as a
// `fetch`, so the transport is routed back onto them instead of rewriting every case.
jest.mock('../../../src/bard/ai/localTransport', () => ({
    fetchWithoutDeadline: (url: any, init: any) => (global.fetch as any)(url, init),
    postJsonWithoutDeadline: async (url: any, payload: unknown) => {
        const response = await (global.fetch as any)(url, { method: 'POST', body: JSON.stringify(payload) });
        return { ok: response.ok, status: response.status ?? 200, text: await response.text() };
    },
}));

import { clearHealthCache, resolveAgentNumCtx, DEFAULT_AGENT_NUM_CTX } from '../../../src/bard/ai/resolver';
import { ensureMeasuredContext, measureUsableContext } from '../../../src/bard/ai/localContext';
import { localModelContextRepository } from '../../../src/db';

const originalFetch = global.fetch;
const NODE = 'http://table-pc:11434';
const MODEL = 'qwen3.5:9b';
const MB = 1024 * 1024;

/** `/api/show` is the only call resolveAgentNumCtx makes. */
function declaresContextLength(contextLength: number): void {
    global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ model_info: { 'qwen35.context_length': contextLength } })
    }) as unknown as typeof fetch;
}

function measured(usable: number, source: 'ladder' | 'session-verify' = 'ladder'): void {
    localModelContextRepository.save({
        node_key: NODE,
        model: MODEL,
        usable_context: usable,
        architectural_context: null,
        ollama_version: '0.32.15',
        source
    });
}

describe('a measured window becomes the request, not another ceiling', () => {
    beforeEach(() => {
        clearHealthCache();
        delete process.env.AGENTIC_OLLAMA_NUM_CTX;
        localModelContextRepository.forget(NODE, MODEL);
    });

    afterAll(() => {
        global.fetch = originalFetch;
        delete process.env.AGENTIC_OLLAMA_NUM_CTX;
        localModelContextRepository.forget(NODE, MODEL);
    });

    it('raises above the historical constant when the node was measured', async () => {
        measured(131072);
        declaresContextLength(262144);

        await expect(resolveAgentNumCtx(MODEL, NODE)).resolves.toBe(131072);
    });

    it('still lets the model architecture cap a measurement taken elsewhere', async () => {
        measured(131072);
        declaresContextLength(65536);

        await expect(resolveAgentNumCtx(MODEL, NODE)).resolves.toBe(65536);
    });

    it('keeps the env var as the knob that wins over the measurement', async () => {
        process.env.AGENTIC_OLLAMA_NUM_CTX = '16384';
        measured(131072);
        declaresContextLength(262144);

        await expect(resolveAgentNumCtx(MODEL, NODE)).resolves.toBe(16384);
    });

    it('fails loud on a node nobody ever measured, instead of silently degrading to the constant', async () => {
        declaresContextLength(262144);

        await expect(resolveAgentNumCtx(MODEL, NODE)).rejects.toThrow(/Could not measure the usable context/);
    });

    it('still falls back to the historical constant when explicitly overridden without a measurement', async () => {
        process.env.AGENTIC_OLLAMA_NUM_CTX = String(DEFAULT_AGENT_NUM_CTX);
        declaresContextLength(262144);

        await expect(resolveAgentNumCtx(MODEL, NODE)).resolves.toBe(DEFAULT_AGENT_NUM_CTX);
    });

    it('finds the measurement whatever the URL spelling', async () => {
        measured(131072);
        declaresContextLength(262144);

        // The OpenAI-compatible spelling and a trailing slash are the same node.
        await expect(resolveAgentNumCtx(MODEL, `${NODE}/v1/`)).resolves.toBe(131072);
    });
});

describe('the session measures by loading, and gives up window only when it must', () => {
    /**
     * `/api/ps` reports what the model needs against what landed on the GPU. Short means layers
     * went to CPU, which is the signal: that context did not fit.
     */
    function nodeThatFitsUpTo(limit: number): jest.Mock {
        const mock = jest.fn().mockImplementation(async (url: string, init?: any) => {
            if (String(url).endsWith('/api/ps')) {
                // An unload has to actually take effect here, or the code that waits for the VRAM
                // to come back spins until it gives up.
                if (!mock.loaded) return { ok: true, text: async () => JSON.stringify({ models: [] }) };
                const spilled = (mock.lastNumCtx as number) > limit;
                return {
                    ok: true,
                    text: async () => JSON.stringify({
                        models: [{ name: MODEL, size: 10000 * MB, size_vram: (spilled ? 6000 : 10000) * MB }]
                    })
                };
            }
            if (String(url).endsWith('/api/generate')) {
                const body = JSON.parse(init.body);
                if (body.keep_alive === 0) {
                    mock.loaded = false;
                    return { ok: true, text: async () => JSON.stringify({ response: '' }) };
                }
                mock.loaded = true;
                mock.lastNumCtx = body.options?.num_ctx;
                return { ok: true, text: async () => JSON.stringify({ response: 'ok', eval_count: 32, eval_duration: 1e9 }) };
            }
            return { ok: true, text: async () => JSON.stringify({ version: '0.32.15' }) };
        }) as any;
        global.fetch = mock as unknown as typeof fetch;
        return mock;
    }

    beforeEach(() => {
        clearHealthCache();
        localModelContextRepository.forget(NODE, MODEL);
    });

    afterAll(() => {
        global.fetch = originalFetch;
        localModelContextRepository.forget(NODE, MODEL);
    });

    it('keeps the target when it fits, and records it', async () => {
        measured(131072);
        nodeThatFitsUpTo(131072);

        await expect(ensureMeasuredContext(NODE, MODEL, DEFAULT_AGENT_NUM_CTX)).resolves.toBe(131072);
    });

    it('keeps the wide window when it merely spills into system RAM', async () => {
        // Speed is not the thing being protected. A narrower window means more chunks, and
        // continuity between chunks is where entities get duplicated and lost.
        measured(131072);
        nodeThatFitsUpTo(32768);

        await expect(ensureMeasuredContext(NODE, MODEL, DEFAULT_AGENT_NUM_CTX)).resolves.toBe(131072);
    });

    it('steps down on a spill only for a table that asked for speed', async () => {
        process.env.AGENTIC_LOCAL_CONTEXT_GPU_ONLY = 'true';
        try {
            measured(131072);
            nodeThatFitsUpTo(32768);

            await expect(ensureMeasuredContext(NODE, MODEL, DEFAULT_AGENT_NUM_CTX)).resolves.toBe(32768);
        } finally {
            delete process.env.AGENTIC_LOCAL_CONTEXT_GPU_ONLY;
        }
    });

    it('does not let a contended session lower what the full sweep found', async () => {
        measured(131072, 'ladder');
        nodeThatFitsUpTo(32768);

        await ensureMeasuredContext(NODE, MODEL, DEFAULT_AGENT_NUM_CTX);

        // The run used 32768, but the node's real ceiling is not redefined by one busy moment.
        expect(localModelContextRepository.get(NODE, MODEL)!.usable_context).toBe(131072);
    });

    it('falls back to the historical constant when the node does not answer', async () => {
        global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;

        await expect(ensureMeasuredContext(NODE, MODEL, DEFAULT_AGENT_NUM_CTX)).resolves.toBe(DEFAULT_AGENT_NUM_CTX);
    });
});

describe('the speed cliff is measured against the best rung, not the first', () => {
    /**
     * The first rung is a cold load and can be the slowest of the whole run. A MoE that spills
     * from rung one read 32 tok/s there and 65 two rungs later; anchoring on the first reported a
     * cliff at 512 on a model that was about to double its throughput.
     */
    function nodeWithSpeeds(speeds: Record<number, number>): void {
        global.fetch = jest.fn().mockImplementation(async (url: string, init?: any) => {
            if (String(url).endsWith('/api/generate')) {
                const body = JSON.parse(init.body);
                if (body.keep_alive === 0) { (global.fetch as any).loaded = false; return { ok: true, text: async () => '{}' }; }
                const numCtx = body.options?.num_ctx ?? 0;
                (global.fetch as any).loaded = true;
                (global.fetch as any).lastNumCtx = numCtx;
                const tps = speeds[numCtx] ?? 50;
                return { ok: true, text: async () => JSON.stringify({ response: 'ok', eval_count: tps, eval_duration: 1e9 }) };
            }
            if (String(url).endsWith('/api/ps')) {
                if (!(global.fetch as any).loaded) return { ok: true, text: async () => JSON.stringify({ models: [] }) };
                return { ok: true, text: async () => JSON.stringify({ models: [{ name: MODEL, size: 10000 * MB, size_vram: 10000 * MB }] }) };
            }
            return { ok: true, text: async () => JSON.stringify({ version: '0.32.15' }) };
        }) as unknown as typeof fetch;
    }

    afterAll(() => { global.fetch = originalFetch; });

    it('does not call a cold first rung a cliff when the next ones are faster', async () => {
        nodeWithSpeeds({ 512: 32, 1024: 58, 2048: 65, 4096: 64, 8192: 60, 16384: 56 });

        const sweep = await measureUsableContext(NODE, MODEL, { architectural: 16384 });

        expect(sweep.speedCliffFrom).toBeUndefined();
        expect(sweep.baselineTokensPerSecond).toBe(65);
    });

    it('still catches a real collapse, measured from the peak', async () => {
        nodeWithSpeeds({ 512: 32, 1024: 58, 2048: 65, 4096: 64, 8192: 20 });

        const sweep = await measureUsableContext(NODE, MODEL, { architectural: 8192 });

        expect(sweep.speedCliffFrom).toBe(8192);
    });
});

describe('a crashed climb is not a capacity measurement', () => {
    /**
     * Learned the hard way: on a shared GPU, llama-server crashed mid-sweep and the ladder wrote
     * the rung below the crash as the node's ceiling — recording a 16GB card as holding 4096.
     * A spill is capacity. A crash is a busy machine, and says nothing.
     */
    function nodeThatCrashesAbove(limit: number): void {
        global.fetch = jest.fn().mockImplementation(async (url: string, init?: any) => {
            if (String(url).endsWith('/api/generate')) {
                const body = JSON.parse(init.body);
                if (body.keep_alive === 0) { (global.fetch as any).loaded = false; return { ok: true, text: async () => '{}' }; }
                const numCtx = body.options?.num_ctx ?? 0;
                if (numCtx > limit) {
                    return { ok: false, status: 500, text: async () => JSON.stringify({ error: 'llama-server process has terminated: exit status 0xc0000409' }) };
                }
                (global.fetch as any).loaded = true;
                (global.fetch as any).lastNumCtx = numCtx;
                return { ok: true, text: async () => JSON.stringify({ response: 'ok', eval_count: 32, eval_duration: 1e9 }) };
            }
            if (String(url).endsWith('/api/ps')) {
                if (!(global.fetch as any).loaded) return { ok: true, text: async () => JSON.stringify({ models: [] }) };
                return { ok: true, text: async () => JSON.stringify({ models: [{ name: MODEL, size: 10000 * MB, size_vram: 10000 * MB }] }) };
            }
            return { ok: true, text: async () => JSON.stringify({ version: '0.32.15' }) };
        }) as unknown as typeof fetch;
    }

    afterAll(() => { global.fetch = originalFetch; });

    // The sweep retries an erroring rung once after a pause, so this outlives jest's 5s default.
    it('reports the crash instead of passing off the last good rung as the ceiling', async () => {
        nodeThatCrashesAbove(4096);

        const sweep = await measureUsableContext(NODE, MODEL, { architectural: 262144 });

        expect(sweep.stoppedBy).toBe('error');
        expect(sweep.usable).toBe(4096);
        expect(sweep.error).toContain('0xc0000409');
    }, 20000);

    it('does not accept a rung Ollama quietly served smaller than asked', async () => {
        // Nothing spills here — the model fits precisely because it is holding less context than
        // requested. Without checking what was granted, every rung would "fit" for ever.
        global.fetch = jest.fn().mockImplementation(async (url: string, init?: any) => {
            if (String(url).endsWith('/api/generate')) {
                const body = JSON.parse(init.body);
                if (body.keep_alive === 0) { (global.fetch as any).loaded = false; return { ok: true, text: async () => '{}' }; }
                (global.fetch as any).loaded = true;
                (global.fetch as any).lastNumCtx = body.options?.num_ctx ?? 0;
                return { ok: true, text: async () => JSON.stringify({ response: 'ok', eval_count: 32, eval_duration: 1e9 }) };
            }
            if (String(url).endsWith('/api/ps')) {
                if (!(global.fetch as any).loaded) return { ok: true, text: async () => JSON.stringify({ models: [] }) };
                const granted = Math.min((global.fetch as any).lastNumCtx, 8192);
                return { ok: true, text: async () => JSON.stringify({ models: [{ name: MODEL, size: 10000 * MB, size_vram: 10000 * MB, context_length: granted }] }) };
            }
            return { ok: true, text: async () => JSON.stringify({ version: '0.32.15' }) };
        }) as unknown as typeof fetch;

        const sweep = await measureUsableContext(NODE, MODEL, { architectural: 262144 });

        expect(sweep.usable).toBe(8192);
    });

    it('marks the speed loss without ending the climb when layers move to the CPU', async () => {
        global.fetch = jest.fn().mockImplementation(async (url: string, init?: any) => {
            if (String(url).endsWith('/api/generate')) {
                const body = JSON.parse(init.body);
                if (body.keep_alive === 0) { (global.fetch as any).loaded = false; return { ok: true, text: async () => '{}' }; }
                (global.fetch as any).loaded = true;
                (global.fetch as any).lastNumCtx = body.options?.num_ctx ?? 0;
                return { ok: true, text: async () => JSON.stringify({ response: 'ok', eval_count: 32, eval_duration: 1e9 }) };
            }
            if (String(url).endsWith('/api/ps')) {
                if (!(global.fetch as any).loaded) return { ok: true, text: async () => JSON.stringify({ models: [] }) };
                const spilled = (global.fetch as any).lastNumCtx > 8192;
                // Well above FIT_SLACK_MB: a difference smaller than the slack is, correctly, a fit.
                return { ok: true, text: async () => JSON.stringify({ models: [{ name: MODEL, size: 10000 * MB, size_vram: (spilled ? 6000 : 10000) * MB }] }) };
            }
            return { ok: true, text: async () => JSON.stringify({ version: '0.32.15' }) };
        }) as unknown as typeof fetch;

        const sweep = await measureUsableContext(NODE, MODEL, { architectural: 262144 });

        // The two events are reported apart: speed goes at 16384, the window never saturates.
        expect(sweep.spilledFrom).toBe(16384);
        expect(sweep.gpuOnly).toBe(8192);
        expect(sweep.usable).toBe(262144);
        expect(sweep.stoppedBy).toBe('ceiling');
    });
});
