/**
 * Telling «I read them and they say nothing» from «I never answered».
 *
 * Both come back as an empty brief, and they cost the same to produce — but only
 * the first is an answer. The scene that made this necessary came back empty
 * while Gemini was answering 503 to everything, and the recordings plainly held
 * the moment: the NPC introduces himself by name in session 18. Keeping that
 * emptiness would have made the picture permanently blind to its own records.
 */
const mockRunAgent: any = jest.fn();
jest.mock('../../../src/bard/agent/runtime', () => ({
    ...jest.requireActual('../../../src/bard/agent/runtime'),
    runAgent: (...args: unknown[]) => mockRunAgent(...args),
}));

jest.mock('../../../src/bard/config', () => ({
    ...jest.requireActual('../../../src/bard/config'),
    getAnalystClient: jest.fn().mockResolvedValue({
        client: {}, model: 'gemini-3.1-pro-preview', provider: 'gemini',
        creds: {}, scope: { guildId: 'g', campaignId: 1 },
    }),
}));

jest.mock('../../../src/bard/ai/scope', () => ({
    ...jest.requireActual('../../../src/bard/ai/scope'),
    scopeForCampaign: () => ({ guildId: 'g', campaignId: 1 }),
}));

import { runSceneBriefAgent } from '../../../src/bard/agent/sceneBrief';

const usage = { input: 100, output: 10, inputChars: 400, outputChars: 40 };
const input = { campaignId: 1, request: 'x meets y', cast: [{ name: 'Sephirot', kind: 'character' }] };

describe('runSceneBriefAgent', () => {
    it('reports a run that never answered, so nobody keeps its silence', async () => {
        // What `runAgent` returns when it runs out of turns — which is what an
        // overloaded provider looks like from in here.
        mockRunAgent.mockResolvedValue({ output: null, transcript: [], turns: 6, usage });

        const result = await runSceneBriefAgent(input);

        expect(result.answered).toBe(false);
        expect(result.found).toBe(false);
    });

    it('reports a real «the records say nothing», which is worth keeping', async () => {
        mockRunAgent.mockResolvedValue({
            output: { found: false, scene: [], subjects: [], dialogue: [], not_recorded: ['la stanza'] },
            transcript: [], turns: 2, usage,
        });

        const result = await runSceneBriefAgent(input);

        expect(result.answered).toBe(true);
        expect(result.found).toBe(false);
        expect(result.notRecorded).toEqual(['la stanza']);
    });

    it('reports a source that broke, which is a third thing entirely', async () => {
        // «I read them and they say nothing» and «the thing that would have said
        // otherwise was down» arrive identical from the outside. Measured: a 429 on
        // the embedding quota made search_historical_rag answer with an empty list,
        // and a fight the table plainly played came back as thirty-eight unrecorded
        // fields — which was then cached against the job.
        mockRunAgent.mockResolvedValue({
            output: { found: false, scene: [], subjects: [], dialogue: [], not_recorded: ['tutto'] },
            transcript: [], turns: 4, usage,
            toolFailures: ['search_historical_rag'],
        });

        const result = await runSceneBriefAgent(input);

        expect(result.answered).toBe(true);
        expect(result.found).toBe(false);
        expect(result.toolFailures).toEqual(['search_historical_rag']);
    });

    it('reports no failure when every source held', async () => {
        mockRunAgent.mockResolvedValue({
            output: { found: false, scene: [], subjects: [], dialogue: [], not_recorded: ['la stanza'] },
            transcript: [], turns: 2, usage,
        });

        expect((await runSceneBriefAgent(input)).toolFailures).toEqual([]);
    });

    it('keeps what it did find', async () => {
        mockRunAgent.mockResolvedValue({
            output: {
                found: true,
                scene: [{
                    field: 'light', value: 'one lantern', evidence: 'c’era una lanterna',
                    source: 'transcript', session: '18', confidence: 'HIGH',
                }],
                subjects: [], dialogue: [], not_recorded: [],
            },
            transcript: [], turns: 3, usage,
        });

        const result = await runSceneBriefAgent(input);

        expect(result.answered).toBe(true);
        expect(result.found).toBe(true);
        expect(result.scene[0].value).toBe('one lantern');
    });
});
