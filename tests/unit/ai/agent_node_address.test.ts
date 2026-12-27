import { agentContextWindow } from '../../../src/bard/agent/runtime';
import { clearHealthCache } from '../../../src/bard/ai/resolver';

// The local-node probes go through `fetchWithoutDeadline` (one unpooled connection per call, see
// localTransport.ts), so the stub below is what `global.fetch` used to be for them.
jest.mock('../../../src/bard/ai/localTransport', () => ({
    ...jest.requireActual('../../../src/bard/ai/localTransport'),
    fetchWithoutDeadline: (...args: unknown[]) => (global.fetch as any)(...args),
}));


/**
 * Which Ollama node the agentic flow talks to.
 *
 * The route resolves the table's address (`creds.baseUrl`, honouring the guild's
 * `ollama.remoteUrl`) and the agentic runtime must use *that*. It used to derive its own from
 * `ai.config.json` alone, so a table that had set its PC in the settings page had every agentic
 * call sent to the instance's node instead — on a Docker install `http://ollama:11434`, a name
 * that resolves nowhere outside the operator's compose network.
 */

const originalFetch = global.fetch;
const TABLE_NODE = 'http://100.64.0.16:11434';

function nodeAnswers(): jest.Mock {
    const mock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ model_info: { 'qwen3.context_length': 131072, 'qwen3.block_count': 40 } })
    });
    global.fetch = mock as unknown as typeof fetch;
    return mock;
}

describe('agentContextWindow node address', () => {
    beforeEach(() => {
        clearHealthCache();
        delete process.env.OLLAMA_NATIVE_BASE_URL;
        // The load probe would try to occupy real VRAM; this test is about the address only.
        process.env.AGENTIC_LOCAL_CONTEXT_PROBE = 'false';
        // resolveAgentNumCtx now throws on an unmeasured node (resolver.ts) — a deliberate
        // hardening unrelated to what this suite checks (which node address gets called), so an
        // override stands in for a real measurement here.
        process.env.AGENTIC_OLLAMA_NUM_CTX = '32768';
    });

    afterAll(() => {
        global.fetch = originalFetch;
        delete process.env.AGENTIC_LOCAL_CONTEXT_PROBE;
        delete process.env.AGENTIC_OLLAMA_NUM_CTX;
    });

    it("asks the table's own node, not the one in ai.config.json", async () => {
        const mock = nodeAnswers();
        await agentContextWindow('ollama', 'qwen3:14b', TABLE_NODE);
        expect(mock.mock.calls.every(([url]) => String(url).startsWith(TABLE_NODE))).toBe(true);
    });

    it('accepts the OpenAI-compatible /v1 form the settings page stores', async () => {
        const mock = nodeAnswers();
        await agentContextWindow('ollama', 'qwen3:14b', `${TABLE_NODE}/v1`);
        expect(mock.mock.calls[0][0]).toBe(`${TABLE_NODE}/api/show`);
    });

    it('lets the env override win, so a dev box can redirect the whole flow', async () => {
        process.env.OLLAMA_NATIVE_BASE_URL = 'http://localhost:11434';
        const mock = nodeAnswers();
        await agentContextWindow('ollama', 'qwen3:14b', TABLE_NODE);
        expect(mock.mock.calls[0][0]).toBe('http://localhost:11434/api/show');
    });

    it('reports a missing model without claiming the node is down', async () => {
        delete process.env.AGENTIC_OLLAMA_NUM_CTX;
        process.env.AGENTIC_LOCAL_CONTEXT_PROBE = 'true';
        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 404,
            text: async () => '{"error":"model not found"}',
        }) as unknown as typeof fetch;

        await expect(agentContextWindow('ollama', 'missing-model', TABLE_NODE))
            .rejects.toMatchObject({ name: 'LocalModelNotInstalledError', code: 'LOCAL_MODEL_NOT_INSTALLED' });
    });
});
