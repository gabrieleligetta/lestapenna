/**
 * A cloud call must be able to give up.
 *
 * `new GoogleGenAI({ apiKey })` has no default timeout, so a socket that goes
 * quiet — not a 503, which comes back fast — has nothing to end it. The
 * OpenAI-compatible Gemini client always carried this bound; the move to the
 * native SDK is where it was lost.
 */
const constructorOptions: Array<Record<string, any>> = [];

jest.mock('@google/genai', () => ({
    FunctionCallingConfigMode: { ANY: 'ANY', AUTO: 'AUTO', NONE: 'NONE' },
    GoogleGenAI: class {
        constructor(options: Record<string, any>) { constructorOptions.push(options); }
        models = { generateContent: jest.fn() };
        chats = { create: jest.fn() };
    },
}));

import { getGeminiAi } from '../../../src/bard/geminiNativeGenerate';
import { Secret } from '../../../src/services/secretVault';
import type { ResolvedCredentials } from '../../../src/bard/ai/types';

const creds = {
    provider: 'gemini',
    apiKey: new Secret('test-key'),
    scope: { guildId: 'g1', campaignId: 1 },
} as unknown as ResolvedCredentials;

describe('native Gemini clients', () => {
    beforeEach(() => { constructorOptions.length = 0; });

    it('gives every request a deadline', () => {
        getGeminiAi(creds);

        expect(constructorOptions).toHaveLength(1);
        expect(constructorOptions[0].httpOptions?.timeout).toBeGreaterThan(0);
    });
});
