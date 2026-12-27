/**
 * The programmatic tool calling flow: one script instead of a turn per tool call.
 *
 * Four things have to hold before this flow can be offered to a table, and three of them are
 * failures the paper behind it measured rather than guesses:
 *
 *  - the script really does run its tools in parallel and answer in ONE model turn — that is the
 *    entire reason the flow exists, and without the assertion nothing would notice it silently
 *    degrading into a retry loop;
 *  - a program emitted on a single line with `\n` typed out as two characters still runs. This is
 *    the dominant failure of arXiv:2608.06370 — three of its fourteen models did it and lost 20-27
 *    points, every entry needing more than one line scoring zero — and the models at risk are the
 *    small local ones a table runs on its own node;
 *  - an exhausted tool budget does not kill the run. The JSON loop answers a spent budget with an
 *    error object, not an exception, so that the model finishes with what it gathered; a script
 *    that got an exception instead would throw away everything it had already collected;
 *  - the sandbox has no `require` and no `process`, and reaching for one comes back as a retry
 *    rather than as an escape.
 *
 * The last two go to the switch itself: `runAgent` has to reach this flow when the table asked for
 * it, and — the whole reason it is a second flow — has to keep every other table on the JSON loop.
 *
 * The model is mocked at the seam the flow actually uses — `bard/llm/generate` — so what runs here
 * is the real stub compiler, the real extraction, the real `node:vm` execution.
 */

const mockGenerateText: any = jest.fn();
jest.mock('../../../src/bard/llm/generate', () => ({
    generateText: (...args: any[]) => mockGenerateText(...args),
}));

const mockToolCallingMode: any = jest.fn();
jest.mock('../../../src/bard/ai/resolver', () => ({
    ...jest.requireActual('../../../src/bard/ai/resolver'),
    agentToolCallingMode: (...args: any[]) => mockToolCallingMode(...args),
}));

import { runCodeModeAgent, buildToolStubs, repairEscapedNewlines } from '../../../src/bard/agent/codeMode';
import { runAgent, type AgentTool } from '../../../src/bard/agent/runtime';

function reply(script: string) {
    return {
        content: '```js\n' + script + '\n```',
        provider: 'openai',
        model: 'gpt-test',
        usage: { input: 10, output: 5, cached: 0 },
        latencyMs: 1,
    };
}

/** A tool that records what it was called with, so parallelism and budget are observable. */
function spyTool(name: string, results: any[]): AgentTool & { calls: any[] } {
    const calls: any[] = [];
    return {
        name,
        description: `Returns ${name}`,
        parameters: { query: 'What to look for' },
        calls,
        async run(args: Record<string, any>) {
            calls.push(args);
            return results;
        },
    } as any;
}

function run(tools: AgentTool[], overrides: Record<string, any> = {}) {
    return runCodeModeAgent({
        name: 'Test',
        client: {} as any,
        model: 'gpt-test',
        provider: 'openai',
        creds: { provider: 'openai', apiKey: null, source: 'none', secretKey: null, scope: {} } as any,
        scope: { guildId: 'g1', campaignId: 1 },
        systemPrompt: 'system',
        userPrompt: 'user',
        tools,
        maxTurns: 3,
        ...overrides,
    });
}

beforeEach(() => {
    mockGenerateText.mockReset();
    mockToolCallingMode.mockReset().mockReturnValue('json');
});

describe('code mode agent', () => {
    it('runs both tools in one model turn and returns what answer() was given', async () => {
        const npcs = spyTool('find_entities', [{ name: 'Tabita' }]);
        const scenes = spyTool('list_scenes', [{ id: 'scene-1' }]);
        mockGenerateText.mockResolvedValue(reply(`
const [a, b] = await Promise.all([
    find_entities({ query: 'npc' }),
    list_scenes({ query: 'all' })
]);
answer({ present_npcs: a.results.map(r => r.name), scenes: b.count });
`));

        const result = await run([npcs, scenes]);

        expect(result.output).toEqual({ present_npcs: ['Tabita'], scenes: 1 });
        expect(mockGenerateText).toHaveBeenCalledTimes(1);
        expect(result.turns).toBe(1);
        expect(npcs.calls).toEqual([{ query: 'npc' }]);
        expect(scenes.calls).toEqual([{ query: 'all' }]);
    });

    it('takes the value a script returned when it never called answer()', async () => {
        mockGenerateText.mockResolvedValue(reply('return { present_npcs: [] };'));
        const result = await run([]);
        expect(result.output).toEqual({ present_npcs: [] });
    });

    it('repairs a whole program emitted on one line with literal backslash-n', async () => {
        const tool = spyTool('find_entities', [{ name: 'Trillo' }]);
        // Exactly what the paper's three broken models produce: no real newline anywhere.
        const broken = "const r = await find_entities({ query: 'npc' });\\nanswer({ names: r.results.map(x => x.name) });";
        expect(broken.includes('\n')).toBe(false);
        mockGenerateText.mockResolvedValue(reply(broken));

        const result = await run([tool]);

        expect(result.output).toEqual({ names: ['Trillo'] });
        expect(mockGenerateText).toHaveBeenCalledTimes(1);
    });

    it('leaves a normally formatted script alone even when it contains an escaped newline', () => {
        const fine = 'const s = "a\\nb";\nanswer({ s });';
        expect(repairEscapedNewlines(fine)).toBe(fine);
    });

    it('answers a spent tool budget with an error object so the script still finishes', async () => {
        const tool = spyTool('find_entities', [{ name: 'Tabita' }]);
        mockGenerateText.mockResolvedValue(reply(`
const first = await find_entities({ query: 'a' });
const second = await find_entities({ query: 'b' });
answer({ first: first.count, second: second.error || null });
`));

        const result = await run([tool], { maxToolCalls: 1 });

        expect(result.output.first).toBe(1);
        expect(result.output.second).toMatch(/budget/i);
        expect(tool.calls).toEqual([{ query: 'a' }]);
    });

    it('denies require and process, and lets the model fix it on the next attempt', async () => {
        mockGenerateText
            .mockResolvedValueOnce(reply("const fs = require('fs');\nanswer({ ok: false });"))
            .mockResolvedValueOnce(reply('answer({ ok: true });'));

        const result = await run([]);

        expect(result.output).toEqual({ ok: true });
        expect(result.turns).toBe(2);
        // The failure has to reach the model, or it writes the same script again.
        expect(mockGenerateText.mock.calls[1][0].prompt).toMatch(/require is not defined/);
    });

    it('gives up with a null output the callers already treat as a fallback', async () => {
        mockGenerateText.mockResolvedValue(reply('this is not javascript at all ((('));
        const result = await run([], { maxTurns: 2 });
        expect(result.output).toBeNull();
        expect(mockGenerateText).toHaveBeenCalledTimes(2);
    });

    it('retries when a required field is missing inside an array item', async () => {
        const lifecycleSchema = {
            type: 'object',
            properties: {
                decisions: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            title: { type: 'string' },
                            description: { type: 'string' },
                            type: { type: 'string' },
                        },
                        required: ['title', 'description', 'type'],
                    },
                },
            },
            required: ['decisions'],
        };
        mockGenerateText
            .mockResolvedValueOnce(reply(`answer({ decisions: [{ title: "Convocazione" }] });`))
            .mockResolvedValueOnce(reply(`answer({ decisions: [{
                title: "Convocazione",
                description: "Il gruppo accetta l'incarico.",
                type: "MAJOR"
            }] });`));

        const result = await run([], { outputSchema: lifecycleSchema });

        expect(result.turns).toBe(2);
        expect(result.output).toEqual({
            decisions: [{
                title: 'Convocazione',
                description: "Il gruppo accetta l'incarico.",
                type: 'MAJOR',
            }],
        });
        expect(mockGenerateText.mock.calls[1][0].prompt).toContain('decisions[0].description');
        expect(mockGenerateText.mock.calls[1][0].prompt).toContain('decisions[0].type');
    });

    it('returns a domain-incomplete answer to the model through the existing retry loop', async () => {
        mockGenerateText
            .mockResolvedValueOnce(reply('answer({ loot: [] });'))
            .mockResolvedValueOnce(reply('answer({ loot: [{ name: "Mappa imperiale" }] });'));

        const result = await run([], {
            outputValidator: (output: any) => output.loot.length > 0
                ? []
                : ['loot omits a confirmed map acquisition'],
        });

        expect(result.turns).toBe(2);
        expect(result.output.loot).toEqual([{ name: 'Mappa imperiale' }]);
        expect(mockGenerateText.mock.calls[1][0].prompt).toContain('loot omits a confirmed map acquisition');
        expect(mockGenerateText.mock.calls[1][0].prompt).toContain('targeted repair, not a new analysis');
    });

    it('can disable expensive reasoning only for correction attempts', async () => {
        mockGenerateText
            .mockResolvedValueOnce(reply('answer({ loot: [] });'))
            .mockResolvedValueOnce(reply('answer({ loot: [{ name: "Mappa imperiale" }] });'));

        await run([], {
            reasoningEffort: 'high',
            retryReasoningEffort: 'low',
            outputValidator: (output: any) => output.loot.length ? [] : ['missing map'],
        });

        expect(mockGenerateText.mock.calls[0][0].reasoningEffort).toBe('high');
        expect(mockGenerateText.mock.calls[1][0].reasoningEffort).toBe('low');
    });

    it('compiles a tool into a stub carrying its description and parameters', () => {
        const stubs = buildToolStubs([spyTool('get_scene', [])]);
        expect(stubs).toContain('declare function get_scene(args: { query: string /* What to look for */ })');
        expect(stubs).toContain('Promise<{ count: number; results: any[] }>');
    });

    it('never lets the dispatcher bill the call, because the call site already does', async () => {
        // Not a logging nicety: an agentic run reports its cost once, from its call site, and the
        // three JSON loops satisfy that by never touching the monitor. This path reaches the
        // provider through `generateText`, which bills every call — so it has to opt out, or every
        // agentic call is charged twice. It was: the first PTC run on real material reported
        // $0.3552 against a true $0.2103.
        mockGenerateText.mockResolvedValue(reply('answer({ ok: true });'));
        await run([]);
        expect(mockGenerateText.mock.calls[0][0].costLoggedByCaller).toBe(true);
    });

    it('is what runAgent picks when the table chose the code flow', async () => {
        mockToolCallingMode.mockReturnValue('code');
        mockGenerateText.mockResolvedValue(reply('answer({ present_npcs: ["Tabita"] });'));

        const result = await runAgent({
            name: 'Test',
            client: {} as any,
            model: 'gpt-test',
            provider: 'openai',
            creds: { provider: 'openai', apiKey: null, source: 'none', secretKey: null, scope: {} } as any,
            scope: { guildId: 'g1', campaignId: 1 },
            systemPrompt: 'system',
            userPrompt: 'user',
            tools: [],
            maxTurns: 2,
        });

        expect(result.output).toEqual({ present_npcs: ['Tabita'] });
        expect(mockToolCallingMode).toHaveBeenCalledWith({ guildId: 'g1', campaignId: 1 });
    });

    it('leaves runAgent on the JSON loop by default, which is the whole point of a second flow', async () => {
        const client = {
            chat: {
                completions: {
                    create: jest.fn().mockResolvedValue({
                        choices: [{ message: { content: JSON.stringify({ action: 'final', present_npcs: ['Trillo'] }) } }],
                        usage: { prompt_tokens: 10, completion_tokens: 5 },
                    }),
                },
            },
        } as any;

        const result = await runAgent({
            name: 'Test',
            client,
            model: 'gpt-test',
            provider: 'openai',
            creds: { provider: 'openai', apiKey: null, source: 'none', secretKey: null, scope: {} } as any,
            scope: { guildId: 'g1', campaignId: 1 },
            systemPrompt: 'system',
            userPrompt: 'user',
            tools: [],
            maxTurns: 2,
        });

        expect(result.output).toEqual({ present_npcs: ['Trillo'] });
        expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
        expect(mockGenerateText).not.toHaveBeenCalled();
    });
});

/**
 * The sandbox took the most natural name in the domain, and models keep tripping over it.
 *
 * `answer` is the function that ends a script. A model that also calls its result `answer` shadows
 * it, and that one mistake produces both of code mode's recurring failures: "answer is not a
 * function" when it goes on to call it, and "finished without calling answer() and returned
 * nothing" when it does not. Measured on session 2's local arm, and reproduced in isolation before
 * being fixed.
 */
describe('a script that shadows answer does not lose its work', () => {
    it('recovers the result when the shadowed answer was never called', async () => {
        mockGenerateText.mockResolvedValue({
            content: '```js\nconst answer = { present_npcs: ["Tommy"] };\n```',
            usage: { input: 1, output: 1 },
        });

        const result = await run([]);

        expect(result.output).toEqual({ present_npcs: ['Tommy'] });
    });

    it('leaves a correct script exactly as it was', async () => {
        mockGenerateText.mockResolvedValue({
            content: '```js\nconst result = { present_npcs: ["Tabita"] };\nanswer(result);\n```',
            usage: { input: 1, output: 1 },
        });

        const result = await run([]);

        expect(result.output).toEqual({ present_npcs: ['Tabita'] });
    });

    it('still honours a plain return', async () => {
        mockGenerateText.mockResolvedValue({
            content: '```js\nreturn { present_npcs: ["Sephirot"] };\n```',
            usage: { input: 1, output: 1 },
        });

        const result = await run([]);

        expect(result.output).toEqual({ present_npcs: ['Sephirot'] });
    });

});

/**
 * The schema cannot be enforced in code mode — the result is an argument inside a program, so
 * constrained decoding has nothing to constrain — but it can be checked, and on session 2 that
 * was the difference between an extraction and nothing. Both `-code` arms produced a correct quest
 * analysis and filed it under `quests` where the schema says `decisions`; the normaliser read the
 * key that was not there and returned empty.
 */
describe('a script that answers with the wrong key is told so', () => {
    const SCHEMA = { type: 'object', required: ['decisions'], properties: { decisions: { type: 'array' } } };

    it('asks again, naming the key the schema wants, and takes the corrected answer', async () => {
        mockGenerateText
            .mockResolvedValueOnce({
                content: '```js\nanswer({ quests: [{ id: "q1" }], summary: "x" });\n```',
                usage: { input: 1, output: 1 },
            })
            .mockResolvedValueOnce({
                content: '```js\nanswer({ decisions: [{ id: "q1" }] });\n```',
                usage: { input: 1, output: 1 },
            });

        const result = await run([], { outputSchema: SCHEMA });

        expect(result.output).toEqual({ decisions: [{ id: 'q1' }] });
        expect(mockGenerateText).toHaveBeenCalledTimes(2);
        // The retry has to say what was wrong, or the model has nothing to act on.
        const retryPrompt = mockGenerateText.mock.calls[1][0].prompt;
        expect(retryPrompt).toContain('decisions');
    });

    it('accepts a well-shaped answer without spending a turn', async () => {
        mockGenerateText.mockResolvedValue({
            content: '```js\nanswer({ decisions: [] });\n```',
            usage: { input: 1, output: 1 },
        });

        const result = await run([], { outputSchema: SCHEMA });

        expect(result.output).toEqual({ decisions: [] });
        expect(mockGenerateText).toHaveBeenCalledTimes(1);
    });

    it('does not check when the caller declared no schema', async () => {
        mockGenerateText.mockResolvedValue({
            content: '```js\nanswer({ quests: [] });\n```',
            usage: { input: 1, output: 1 },
        });

        const result = await run([]);

        expect(result.output).toEqual({ quests: [] });
        expect(mockGenerateText).toHaveBeenCalledTimes(1);
    });
});

/**
 * A script that consults nothing is the linear pipeline with extra steps.
 *
 * `requireToolUse` and `requiredTools` are how a caller says the answer has to be grounded in the
 * campaign's world, and this flow ignored both — they were enforced only in the JSON loop. Session
 * 2's Writer and session 3's Analyst both answered with zero tool calls, with the registry and the
 * newly-working deterministic candidate list sitting there unread.
 */
describe('a script has to gather before it answers', () => {
    it('refuses an answer that called no tool, and takes the grounded retry', async () => {
        const tool = spyTool('get_open_quests', [{ id: 'q1' }]);
        mockGenerateText
            .mockResolvedValueOnce({
                content: '```js\nanswer({ decisions: [] });\n```',
                usage: { input: 1, output: 1 },
            })
            .mockResolvedValueOnce({
                content: '```js\nconst q = await get_open_quests({});\nanswer({ decisions: q.results });\n```',
                usage: { input: 1, output: 1 },
            });

        const result = await run([tool], { requireToolUse: true });

        expect(mockGenerateText).toHaveBeenCalledTimes(2);
        expect(result.output).toEqual({ decisions: [{ id: 'q1' }] });
        expect(mockGenerateText.mock.calls[1][0].prompt).toContain('without calling a single tool');
    });

    it('names the specific tool a task requires when the script skipped it', async () => {
        const quests = spyTool('get_open_quests', []);
        const other = spyTool('search_session_rag', [{ id: 'f1' }]);
        mockGenerateText
            .mockResolvedValueOnce({
                content: '```js\nawait search_session_rag({ query: "x" });\nanswer({ decisions: [] });\n```',
                usage: { input: 1, output: 1 },
            })
            .mockResolvedValueOnce({
                content: '```js\nawait get_open_quests({});\nanswer({ decisions: [] });\n```',
                usage: { input: 1, output: 1 },
            });

        await run([quests, other], { requireToolUse: true, requiredTools: ['get_open_quests'] });

        expect(mockGenerateText).toHaveBeenCalledTimes(2);
        expect(mockGenerateText.mock.calls[1][0].prompt).toContain('get_open_quests');
    });

    it('leaves a grounded answer alone', async () => {
        const tool = spyTool('get_open_quests', [{ id: 'q1' }]);
        mockGenerateText.mockResolvedValue({
            content: '```js\nconst q = await get_open_quests({});\nanswer({ decisions: q.results });\n```',
            usage: { input: 1, output: 1 },
        });

        await run([tool], { requireToolUse: true });

        expect(mockGenerateText).toHaveBeenCalledTimes(1);
    });

    it('does not demand tools when the caller did not ask for them', async () => {
        mockGenerateText.mockResolvedValue({
            content: '```js\nanswer({ decisions: [] });\n```',
            usage: { input: 1, output: 1 },
        });

        await run([]);

        expect(mockGenerateText).toHaveBeenCalledTimes(1);
    });
});
