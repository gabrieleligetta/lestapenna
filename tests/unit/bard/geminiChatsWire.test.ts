/**
 * What the `chats` transport actually puts on the wire.
 *
 * `Chat.sendMessage` replaces the config the chat was created with instead of merging it, so a
 * mock of `chats.create` cannot see a field that is set there and lost on every send. That is how
 * the system instruction went missing from every uncached Gemini agent. Only `fetch` is stubbed
 * here: the SDK is the real one, because the SDK is where the field disappeared.
 */

import { runGeminiNativeAgent } from '../../../src/bard/agent/geminiNative';
import { tenantSecretsRepository } from '../../../src/db/repositories/TenantSecretsRepository';

const realFetch = global.fetch;
const requests: Array<{ url: string; body: any }> = [];

beforeEach(() => {
    requests.length = 0;
    global.fetch = jest.fn(async (url: any, init: any) => {
        requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
        const turns = requests.filter(r => r.url.includes('generateContent')).length;
        const parts = turns === 1
            ? [{ functionCall: { name: 'look', args: { q: 'x' } } }]
            : [{ text: '{"ok":true}' }];
        return new Response(
            JSON.stringify({ candidates: [{ content: { role: 'model', parts } }], usageMetadata: {} }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        );
    }) as any;
    jest.spyOn(tenantSecretsRepository, 'getMeta').mockReturnValue(null as any);
});

afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
});

function options(over: Record<string, unknown> = {}) {
    const scope = { guildId: 'wire' };
    return {
        name: 'wire', provider: 'gemini', model: 'gemini-4-argon', scope,
        creds: { provider: 'gemini', scope, source: 'guild', secretKey: null, apiKey: { reveal: () => 'fake' } },
        maxTurns: 3, maxToolCalls: 1, jsonMode: true,
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
        tools: [{ name: 'look', description: 'd', parameters: { q: 'q' }, run: async () => [] }],
        systemPrompt: 'THE RULES', userPrompt: 'do it',
        ...over,
    } as any;
}

describe('the chats transport without an explicit cache', () => {
    it('sends the system instruction on every turn', async () => {
        const result = await runGeminiNativeAgent(options());

        expect(result.output).toEqual({ ok: true });
        const turns = requests.filter(r => r.url.includes('generateContent'));
        expect(turns).toHaveLength(2);
        for (const { body } of turns) {
            expect(body.systemInstruction?.parts?.[0]?.text).toBe('THE RULES');
        }
    });

    it('never asks a model without explicit caching to create a cache', async () => {
        await runGeminiNativeAgent(options({
            cachedPrefix: { key: 'k', sessionId: 's', text: 'transcript '.repeat(6000) },
        }));

        expect(requests.some(r => r.url.includes('cachedContents'))).toBe(false);
        const [first] = requests;
        expect(JSON.stringify(first.body.contents)).toContain('transcript');
        expect(first.body.systemInstruction?.parts?.[0]?.text).toBe('THE RULES');
    });
});
