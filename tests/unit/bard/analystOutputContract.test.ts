const generateJson = jest.fn();

jest.mock('../../../src/db', () => ({
    getSessionCampaignId: () => 7,
    QuestStatus: { OPEN: 'OPEN' },
    normalizeQuestStatus: (value: string) => value,
    normalizeQuestType: (value: string) => value,
}));
jest.mock('../../../src/bard/summary/campaignRoster', () => ({
    buildCampaignRoster: () => ({ text: 'CANONICAL ROSTER' }),
}));
jest.mock('../../../src/bard/config', () => ({
    getAnalystClient: async () => ({ provider: 'gemini', model: 'gemini-test' }),
}));
jest.mock('../../../src/bard/ai/resolver', () => ({
    contextLimitsFor: () => ({ input: 1_000_000, output: 100_000 }),
    isAgenticSummaryEnabled: () => false,
}));
jest.mock('../../../src/bard/ai/scope', () => ({ scopeForCampaign: () => ({ guildId: 'guild-1' }) }));
jest.mock('../../../src/bard/llm/generate', () => ({
    generateJson: (...args: unknown[]) => generateJson(...args),
}));
jest.mock('../../../src/bard/summary/debug', () => ({ saveDebugFile: jest.fn() }));
jest.mock('../../../src/monitor', () => ({ monitor: { logAIRequestWithCost: jest.fn() } }));
jest.mock('../../../src/config', () => ({ config: { features: {} } }));
jest.mock('../../../src/i18n', () => ({
    aiOutputDirective: () => '\nOUTPUT IN ITALIAN',
    getCampaignLocale: () => 'it',
    t: (_locale: string, key: string) => key,
    DEFAULT_LOCALE: 'it',
}));

import { extractStructuredData } from '../../../src/bard/summary/analyst';
import { emptyAnalystOutput } from '../../../src/bard/summary/analyst';

const input = ['session-1', 'CURRENT AUDIO WORDS', 'TABLE CAST', 'WORLD MEMORY', 'WORLD MANIFESTO'] as const;

beforeEach(() => generateJson.mockReset());

describe('Analyst input and output contract', () => {
    it('passes the current transcript, cast, memory, roster and language to the prompt', async () => {
        generateJson.mockResolvedValue({
            parsed: { ...emptyAnalystOutput(), log: ['A door opened'] },
            content: '{"log":["A door opened"]}',
            usage: { input: 5, output: 3, cached: 0 },
        });

        const result = await extractStructuredData(...input);
        const request = generateJson.mock.calls[0][0];
        for (const expected of ['CURRENT AUDIO WORDS', 'TABLE CAST', 'WORLD MEMORY',
            'CANONICAL ROSTER', 'OUTPUT IN ITALIAN']) {
            expect(request.prompt).toContain(expected);
        }
        expect(request.system).toContain('WORLD MANIFESTO');
        expect(result.data.log).toEqual(['A door opened']);
        expect(result.tokens).toMatchObject({ input: 5, output: 3 });
    });

    it.each([null, [], 'not an object', {}, { log: [] }, { ...emptyAnalystOutput(), scenes: null }])('rejects malformed structured output: %p', async parsed => {
        generateJson.mockResolvedValue({ parsed, content: 'invalid', usage: { input: 5, output: 3, cached: 0 } });

        await expect(extractStructuredData(...input)).rejects.toThrow('ANALYST_OUTPUT_INVALID');
    });

    it('propagates failures instead of replacing session facts with empty arrays', async () => {
        generateJson.mockRejectedValue(new Error('parser failed'));

        await expect(extractStructuredData(...input)).rejects.toThrow('parser failed');
    });
});
