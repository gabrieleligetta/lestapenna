import { runAgent } from '../../../src/bard/agent/runtime';

/**
 * What survives when the model says "this is my answer".
 *
 * There are two shapes a model uses to end the loop, and only one of them was being read. The
 * wrapper — `{"action":"final","output":{…}}` — is our convention, stated in a prompt; nothing in
 * the output schema requires it, and a model that signals the end while putting the payload at the
 * top level is saying exactly the same thing. That second shape used to return `{}`, which the
 * Analyst reads as "no useful signal" and answers by re-running the whole extraction through the
 * legacy path: a full generation, on the table's own hardware, silently thrown away.
 *
 * The loop is driven here through an OpenAI-shaped stub client, which is the same code path minus
 * the Ollama-native transport.
 */

function clientAnswering(content: string) {
    return {
        chat: {
            completions: {
                create: jest.fn().mockResolvedValue({
                    choices: [{ message: { content } }],
                    usage: { prompt_tokens: 10, completion_tokens: 5 }
                })
            }
        }
    } as any;
}

function run(content: string) {
    return runAgent({
        name: 'Test',
        client: clientAnswering(content),
        model: 'gpt-test',
        provider: 'openai',
        creds: { provider: 'openai', apiKey: null, source: 'none', secretKey: null, scope: {} } as any,
        scope: { guildId: 'g1', campaignId: 1 },
        systemPrompt: 'system',
        userPrompt: 'user',
        tools: [],
        maxTurns: 2
    });
}

describe('runAgent final answer', () => {
    it('keeps a payload the model put beside the marker instead of under it', async () => {
        const result = await run(JSON.stringify({ action: 'final', present_npcs: ['Tabita'], log: ['x'] }));
        expect(result.output).toEqual({ present_npcs: ['Tabita'], log: ['x'] });
    });

    it('still unwraps the nested shape, which stays the documented one', async () => {
        const result = await run(JSON.stringify({ action: 'final', output: { present_npcs: ['Tabita'] } }));
        expect(result.output).toEqual({ present_npcs: ['Tabita'] });
    });

    it('takes a bare answer with no marker at all', async () => {
        const result = await run(JSON.stringify({ present_npcs: ['Tabita'] }));
        expect(result.output).toEqual({ present_npcs: ['Tabita'] });
    });

    it('returns an empty object only when the model really said nothing', async () => {
        const result = await run(JSON.stringify({ action: 'final' }));
        expect(result.output).toEqual({});
    });
});
