/**
 * A local model answers under its schema, or it is asked again with the schema enforced.
 *
 * Ollama cannot do structured outputs and tool calling in the same request — a maintainer says so
 * closing ollama/ollama#8095, and passing the schema while tools are live does not constrain the
 * answer, it makes the tool calls disappear. So `runtime.ts` applies the schema only on a turn
 * with no tools, and tools only go away once the tool budget is spent.
 *
 * That left a real hole, measured on session 1: the quest-lifecycle agent had a budget of three
 * calls, used two, and answered while it still had one — so it answered unconstrained. It found
 * the quest and described it correctly, then put it under `quest_updates` instead of `decisions`,
 * and `normalizeLifecycleOutput` reads `raw?.decisions`, found nothing, and returned an empty
 * list. The whole extraction vanished on a key name.
 *
 * The fix is to make the answering turn a turn without tools, but only when it has to be: check
 * the schema's top-level required keys, and if one is missing, spend the budget and ask again —
 * which is what turns constrained decoding on.
 */

// The local branch resolves a context window from the node before every request. That is a real
// network call to a host this test has no business reaching, and it has nothing to do with what is
// being asserted — so it is stubbed at the seam runtime.ts imports it from.
// The stub client is an OpenAI-shaped one, so the loop has to take the compat transport rather
// than Ollama's native endpoint. Set here rather than left to the caller's environment: a test
// that only passes when it is launched a particular way is not a test.
process.env.AGENTIC_OLLAMA_NATIVE_API = 'false';

jest.mock('../../../src/bard/ai/resolver', () => ({
    ...jest.requireActual('../../../src/bard/ai/resolver'),
    resolveAgentNumCtx: async () => 32768,
    architecturalContextFor: async () => 32768,
}));

import { runAgent, type AgentRunOptions } from '../../../src/bard/agent/runtime';

/** The real shape from the quest-lifecycle schema: `decisions` is required. */
const SCHEMA = {
    type: 'object' as const,
    properties: { decisions: { type: 'array' as const, items: { type: 'object' as const } } },
    required: ['decisions'],
    additionalProperties: false,
};

/** What the local model actually emitted on session 1, and what it should have emitted. */
const WRONG_SHAPE = JSON.stringify({ quest_updates: [{ id: 'INV-001', action: 'NO_CHANGE' }] });
const RIGHT_SHAPE = JSON.stringify({ decisions: [{ id: '', title: 'Udienza', action: 'CREATE' }] });

function scriptedClient(...replies: string[]) {
    const create = jest.fn();
    for (const content of replies) {
        create.mockResolvedValueOnce({
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
    }
    return { client: { chat: { completions: { create } } } as any, create };
}

function options(provider: string, client: any, extra: Partial<AgentRunOptions> = {}): AgentRunOptions {
    return {
        name: 'Test',
        client,
        model: 'local-test',
        provider,
        creds: { provider, apiKey: null, source: 'none', secretKey: null, scope: {}, baseUrl: 'http://stub:11434' },
        scope: { guildId: 'g1', campaignId: 1 },
        systemPrompt: 'system',
        userPrompt: 'user',
        tools: [{ name: 'get_open_quests', description: 'd', parameters: {}, run: async () => [] }],
        maxTurns: 4,
        jsonMode: true,
        outputSchema: SCHEMA,
        ...extra,
    } as AgentRunOptions;
}

describe('a local answer that misses a required key is asked again, with the schema on', () => {
    it('asks again and returns the corrected answer', async () => {
        const { client, create } = scriptedClient(WRONG_SHAPE, RIGHT_SHAPE);

        const result = await runAgent(options('ollama', client));

        expect(create).toHaveBeenCalledTimes(2);
        expect(result.output).toEqual({ decisions: [{ id: '', title: 'Udienza', action: 'CREATE' }] });
    });

    // The point of the retry. Tools have to be gone for `format` to mean anything, so this asserts
    // the two together: without the first the second is a no-op the transport ignores.
    it('drops the tools on the retry and puts the schema in format', async () => {
        const { client, create } = scriptedClient(WRONG_SHAPE, RIGHT_SHAPE);

        await runAgent(options('ollama', client));

        const second = create.mock.calls[1][0];
        expect(second.tools).toBeUndefined();
        expect(second.format).toEqual(SCHEMA);
    });

    it('leaves a well-shaped answer alone, without spending a turn on it', async () => {
        const { client, create } = scriptedClient(RIGHT_SHAPE);

        const result = await runAgent(options('ollama', client));

        expect(create).toHaveBeenCalledTimes(1);
        expect(result.output).toEqual({ decisions: [{ id: '', title: 'Udienza', action: 'CREATE' }] });
    });

    it('does not fire when there is no schema to check against', async () => {
        const { client, create } = scriptedClient(WRONG_SHAPE);

        const result = await runAgent(options('ollama', client, { outputSchema: undefined }));

        expect(create).toHaveBeenCalledTimes(1);
        expect(result.output).toEqual({ quest_updates: [{ id: 'INV-001', action: 'NO_CHANGE' }] });
    });

    /**
     * The deadlock the first version of this fix created, seen on session 2 before it was caught.
     *
     * The schema check ran *before* the tool gates, and its whole mechanism is removing the tools —
     * so a model that answered early got its shape corrected and was then told «you produced the
     * final JSON without using a tool», with no tool left to use. It repeated the corrected answer
     * until the turns ran out and the run returned null: the wrong key had been fixed and the
     * result was lost anyway.
     *
     * The gates come first now. A shape is only worth correcting on an answer that would otherwise
     * be accepted.
     */
    it('lets the tool requirement be satisfied before touching the shape', async () => {
        const { client, create } = scriptedClient(
            // Answers immediately, no tool used, and with the wrong key.
            WRONG_SHAPE,
            // Told to use a tool, it does.
            JSON.stringify({ action: 'tool', tool: 'get_open_quests', args: {} }),
            // Then answers again, still wrong-shaped: now the schema check may fire.
            WRONG_SHAPE,
            RIGHT_SHAPE,
        );

        const result = await runAgent(options('ollama', client, { requireToolUse: true, maxTurns: 8 }));

        expect(result.output).toEqual({ decisions: [{ id: '', title: 'Udienza', action: 'CREATE' }] });
        // Never asked for a tool it had already taken away.
        const asked = create.mock.calls.map((c: any[]) => c[0]);
        const toolless = asked.findIndex(r => r.tools === undefined);
        expect(toolless).toBeGreaterThan(1);
    });
});

/**
 * `outputValidator`/`minFieldLengths` are documented on `AgentRunOptions` as feeding the run's
 * retry loop — true only inside `codeMode.ts` until tonight. `runtime.ts` (this generic loop),
 * `geminiNative.ts` and `anthropicNative.ts` all declared the fields and never read them: a
 * semantically incomplete answer (schema-valid, content wrong) was accepted as final and the
 * defect only surfaced downstream, as an uncaught error crashing the whole session — seen live,
 * quest-lifecycle, a decision missing `description`. This is the generic-loop half of that fix;
 * the native paths are exercised in their own suites.
 */
describe('outputValidator and minFieldLengths reach the retry loop', () => {
    const DECISIONS_SCHEMA = {
        type: 'object' as const,
        properties: { decisions: { type: 'array' as const, items: { type: 'object' as const } } },
        required: ['decisions'],
        additionalProperties: false,
    };

    it('retries when outputValidator flags a semantic issue, and returns the corrected answer', async () => {
        const INCOMPLETE = JSON.stringify({ decisions: [{ id: 'q1', title: 'Udienza' }] });
        const COMPLETE = JSON.stringify({ decisions: [{ id: 'q1', title: 'Udienza', description: 'Il gruppo si presenta a corte.' }] });
        const { client, create } = scriptedClient(INCOMPLETE, COMPLETE);

        const outputValidator = jest.fn((output: any) => {
            const missing = (output?.decisions || []).some((d: any) => !d.description);
            return missing ? ['decisions[0] is missing "description"'] : [];
        });

        const result = await runAgent(options('ollama', client, {
            outputSchema: DECISIONS_SCHEMA,
            outputValidator,
        }));

        expect(create).toHaveBeenCalledTimes(2);
        expect(result.output).toEqual({ decisions: [{ id: 'q1', title: 'Udienza', description: 'Il gruppo si presenta a corte.' }] });
        // Called on the first (rejected) answer, and would be called again validating the second.
        expect(outputValidator).toHaveBeenCalledWith({ decisions: [{ id: 'q1', title: 'Udienza' }] });
    });

    it('retries when a field is shorter than minFieldLengths, treating it as a placeholder', async () => {
        // minFieldLengths only checks top-level string fields (see runtime.ts#validateAgentOutputContent),
        // so it is exercised here against the top-level answer shape directly, not a nested decision.
        const SIMPLE_SCHEMA = {
            type: 'object' as const,
            properties: { description: { type: 'string' as const } },
            required: ['description'],
            additionalProperties: false,
        };
        const SHORT = JSON.stringify({ description: 'x' });
        const LONG = JSON.stringify({ description: 'Il gruppo si presenta a corte imperiale, portando doni.' });
        const scripted = scriptedClient(SHORT, LONG);

        const result = await runAgent(options('ollama', scripted.client, {
            outputSchema: SIMPLE_SCHEMA,
            minFieldLengths: { description: 10 },
        }));

        expect(scripted.create).toHaveBeenCalledTimes(2);
        expect(result.output).toEqual({ description: 'Il gruppo si presenta a corte imperiale, portando doni.' });
    });

    /**
     * Seen live tonight, glm-5.3-flash:cloud, json arm, session 1: the model never saw the actual
     * schema (only prose rules), guessed a flat shape with `action` at the top level — because
     * quest-lifecycle's OWN domain schema uses that exact field name for CREATE/STATUS_CHANGE/
     * NO_CHANGE — and every turn afterward fell into the generic "azione non valida" branch instead
     * of the schema-correction path, since that path only fired for `action === 'final'` or absent.
     * Burned all 5 turns re-wording the same wrong guess, then fell back to the non-agentic path.
     */
    it('corrects a domain answer whose own schema happens to use the field name "action"', async () => {
        const GUESSED_SHAPE = JSON.stringify({
            action: 'CREATE', title: 'Udienza', confidence: 'HIGH', evidence: '...',
        });
        const { client, create } = scriptedClient(GUESSED_SHAPE, RIGHT_SHAPE);

        const result = await runAgent(options('ollama', client, { outputSchema: SCHEMA }));

        expect(create).toHaveBeenCalledTimes(2);
        expect(create.mock.calls[1][0].tools).toBeUndefined();
        expect(result.output).toEqual({ decisions: [{ id: '', title: 'Udienza', action: 'CREATE' }] });
    });

    it('accepts a semantically valid answer without spending an extra turn', async () => {
        const COMPLETE = JSON.stringify({ decisions: [{ id: 'q1', title: 'Udienza', description: 'Presentazione a corte.' }] });
        const { client, create } = scriptedClient(COMPLETE);
        const outputValidator = jest.fn(() => []);

        const result = await runAgent(options('ollama', client, {
            outputSchema: DECISIONS_SCHEMA,
            outputValidator,
        }));

        expect(create).toHaveBeenCalledTimes(1);
        expect(result.output).toEqual({ decisions: [{ id: 'q1', title: 'Udienza', description: 'Presentazione a corte.' }] });
        expect(outputValidator).toHaveBeenCalledTimes(1);
    });
});
