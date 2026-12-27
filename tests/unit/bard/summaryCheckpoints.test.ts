const mockCheckpointStore = new Map<string, unknown>();
const mockExtractStructuredData = jest.fn();
const mockRunWriterAgent = jest.fn();
const mockGenerateJson = jest.fn();

function mockCheckpointKey(sessionId: string, actNumber: number, role: string, hash: string): string {
    return `${sessionId}:${actNumber}:${role}:${hash}`;
}

jest.mock('../../../src/db', () => ({
    getSessionSummaryCheckpoint: jest.fn((sessionId, actNumber, role, hash) =>
        mockCheckpointStore.get(mockCheckpointKey(sessionId, actNumber, role, hash)) ?? null),
    saveSessionSummaryCheckpoint: jest.fn((sessionId, actNumber, role, hash, result) => {
        for (const key of [...mockCheckpointStore.keys()]) {
            if (key.startsWith(`${sessionId}:${actNumber}:${role}:`)) mockCheckpointStore.delete(key);
        }
        mockCheckpointStore.set(mockCheckpointKey(sessionId, actNumber, role, hash), result);
    }),
    getSessionLog: jest.fn().mockReturnValue([]),
    inventoryRepository: { getSessionInventory: jest.fn().mockReturnValue([]) },
    questRepository: { getSessionQuests: jest.fn().mockReturnValue([]) },
    bestiaryRepository: { getSessionMonsters: jest.fn().mockReturnValue([]) },
    npcRepository: { getSessionEncounteredNPCs: jest.fn().mockReturnValue([]) },
    locationRepository: { getSessionTravelLog: jest.fn().mockReturnValue([]) },
}));

jest.mock('../../../src/bard/config', () => ({
    getSummaryClient: jest.fn(),
    phaseConfigFor: jest.fn((phase: string) => phase === 'analyst'
        ? { provider: 'gemini', model: 'gemini-3.7-flash' }
        : { provider: 'openai', model: 'gpt-5.6-sol' }),
}));

jest.mock('../../../src/bard/ai/resolver', () => ({
    contextLimitsFor: jest.fn().mockReturnValue({ input: 1_000_000, output: 64_000 }),
    isAgenticSummaryEnabled: jest.fn().mockReturnValue(true),
}));

jest.mock('../../../src/bard/ai/scope', () => ({
    scopeForCampaign: (campaignId: number) => ({ guildId: 'guild-1', campaignId }),
}));

jest.mock('../../../src/bard/summary/analyst', () => ({
    extractStructuredData: (...args: unknown[]) => mockExtractStructuredData(...args),
    hasAnalystOutputShape: (value: any) => value && typeof value === 'object'
        && Array.isArray(value.log) && Array.isArray(value.scenes),
    emptyAnalystOutput: () => ({
        loot: [], loot_removed: [], quests: [], monsters: [], npc_dossier_updates: [],
        location_updates: [], travel_sequence: [], present_npcs: [], npc_locations: [],
        log: [], character_growth: [], npc_events: [], world_events: [], faction_updates: [],
            faction_affiliations: [], artifacts: [], artifact_events: [], scenes: [],
    }),
}));

jest.mock('../../../src/bard/agent/summaryAgents', () => ({
    runWriterAgent: (...args: unknown[]) => mockRunWriterAgent(...args),
}));

jest.mock('../../../src/i18n', () => ({
    aiOutputDirective: () => '\nLANG:it',
    getCampaignLocale: () => 'it',
}));

jest.mock('../../../src/monitor', () => ({
    monitor: { logAIRequestWithCost: jest.fn() },
}));

jest.mock('../../../src/config', () => ({ config: { features: {} } }));
jest.mock('../../../src/bard/llm/generate', () => ({ generateJson: (...args: unknown[]) => mockGenerateJson(...args) }));
jest.mock('../../../src/bard/summary/debug', () => ({ saveDebugFile: jest.fn() }));

import { runSummaryPass } from '../../../src/bard/summary/pass';
import { finalizeSummary } from '../../../src/bard/summary/finalize';
import { classifyProviderError, ProviderCallError } from '../../../src/bard/ai/providerErrors';

const params = {
    sessionId: 'session-checkpoint',
    tone: 'DM' as const,
    transcript: 'one session',
    castContext: 'cast',
    dynamicMemoryContext: 'memory',
    worldManifesto: 'manifesto',
    options: {},
    campaignId: 1,
    strictAgentic: true,
    startAI: 1,
};

function analystResult(act: number) {
    return {
        data: {
            loot: [], loot_removed: [], quests: [], monsters: [], npc_dossier_updates: [],
            location_updates: [], travel_sequence: [], present_npcs: [], npc_locations: [],
            log: [`analyst-${act}`], character_growth: [], npc_events: [], world_events: [],
            faction_updates: [], faction_affiliations: [], artifacts: [], artifact_events: [], scenes: [],
        },
        tokens: { input: 100 * act, output: 10 * act, inputChars: 1000 * act, outputChars: 100 * act },
    };
}

function writerResult(act: number) {
    return {
        data: { title: act === 1 ? 'Title' : '', narrative: `writer-${act}`, narrativeBrief: `brief-${act}-long-enough` },
        tokens: { input: 200 * act, output: 20 * act, inputChars: 2000 * act, outputChars: 200 * act, cached: 0 },
        provider: 'openai',
        model: 'gpt-5.6-sol',
        debug: '{}',
    };
}

describe('summary pass checkpoints', () => {
    beforeEach(() => {
        mockCheckpointStore.clear();
        jest.clearAllMocks();
        mockExtractStructuredData.mockReset();
        mockRunWriterAgent.mockReset();
        mockGenerateJson.mockReset();
        const { isAgenticSummaryEnabled } = jest.requireMock('../../../src/bard/ai/resolver');
        isAgenticSummaryEnabled.mockReturnValue(true);
    });

    it('does not pay the Analyst again after a Writer outage', async () => {
        mockExtractStructuredData.mockResolvedValueOnce(analystResult(1));
        const original = Object.assign(new Error('temporarily unavailable'), { status: 503 });
        const transient = new ProviderCallError(
            classifyProviderError('openai', original), 'gpt-5.6-sol', original,
        );
        mockRunWriterAgent.mockRejectedValueOnce(transient);

        await expect(runSummaryPass(params)).rejects.toBe(transient);
        expect(mockExtractStructuredData).toHaveBeenCalledTimes(1);

        mockRunWriterAgent.mockResolvedValueOnce(writerResult(1));
        const resumed = await runSummaryPass(params);

        // The Analyst came from its checkpoint; only the call that never succeeded ran again.
        expect(mockExtractStructuredData).toHaveBeenCalledTimes(1);
        expect(mockRunWriterAgent).toHaveBeenCalledTimes(2);
        expect(resumed.finalNarrative).toBe('writer-1');
        expect(resumed.totalAnalystTokens).toEqual({
            input: 100, output: 10, inputChars: 1000, outputChars: 100,
        });
    });

    it('never checkpoints an agent response without prose', async () => {
        mockExtractStructuredData.mockResolvedValue(analystResult(1));
        mockRunWriterAgent.mockResolvedValue({ ...writerResult(1), data: { title: 'Only a title' } });

        await expect(runSummaryPass(params))
            .rejects.toThrow('WRITER_OUTPUT_INVALID');
        expect([...mockCheckpointStore.keys()].some(key => key.includes(':writer:'))).toBe(false);
    });

    it('rejects malformed legacy output instead of publishing raw JSON or an error title', async () => {
        mockExtractStructuredData.mockResolvedValue(analystResult(1));
        mockRunWriterAgent.mockResolvedValue({ ...writerResult(1), data: {} });
        const { getSummaryClient } = jest.requireMock('../../../src/bard/config');
        getSummaryClient.mockResolvedValue({ provider: 'openai', model: 'gpt-test' });
        mockGenerateJson.mockResolvedValue({
            parsed: null, content: 'not valid JSON', usage: { input: 1, output: 1, cached: 0 },
        });

        await expect(runSummaryPass({ ...params, strictAgentic: false }))
            .rejects.toThrow('WRITER_OUTPUT_INVALID');
        expect([...mockCheckpointStore.keys()].some(key => key.includes(':writer:'))).toBe(false);
    });

    it('sends the transcript, Analyst facts, cast, memory and output language to Writer', async () => {
        mockExtractStructuredData.mockResolvedValue(analystResult(1));
        const { isAgenticSummaryEnabled } = jest.requireMock('../../../src/bard/ai/resolver');
        isAgenticSummaryEnabled.mockReturnValue(false);
        const { getSummaryClient } = jest.requireMock('../../../src/bard/config');
        getSummaryClient.mockResolvedValue({ provider: 'openai', model: 'gpt-test' });
        mockGenerateJson.mockResolvedValue({
            parsed: { narrative: 'A complete tale', title: 'The door', narrativeBrief: 'The party opened the door.' },
            content: '{"narrative":"A complete tale"}',
            usage: { input: 20, output: 10, cached: 0 },
        });

        const result = await runSummaryPass({
            ...params, transcript: 'THE RECORDED DIALOGUE', castContext: 'THE TABLE CAST',
            dynamicMemoryContext: 'PREVIOUS WORLD FACTS', strictAgentic: false,
        });

        const request = mockGenerateJson.mock.calls[0][0];
        for (const expected of ['THE RECORDED DIALOGUE', 'THE TABLE CAST', 'PREVIOUS WORLD FACTS',
            'analyst-1', 'LANG:it', '"narrative"', '"narrativeBrief"']) {
            expect(request.prompt).toContain(expected);
        }
        expect(request.system).toContain('manifesto');
        expect(result.finalNarrative).toBe('A complete tale');
        expect(result.aggregatedData.title).toBe('The door');
        expect(result.aggregatedData.narrativeBriefs).toEqual(['The party opened the door.']);
    });

    it('replaces a corrupt Writer checkpoint and ignores malformed optional fields', async () => {
        mockExtractStructuredData.mockResolvedValue(analystResult(1));
        mockRunWriterAgent.mockResolvedValueOnce(writerResult(1));
        const oneAct = params;
        await runSummaryPass(oneAct);
        const writerKey = [...mockCheckpointStore.keys()].find(key => key.includes(':writer:'))!;
        mockCheckpointStore.set(writerKey, {
            parsed: { title: 'Act 1 Error', summary: 'Unparsed model response' },
            tokens: { input: 1, output: 1, inputChars: 1, outputChars: 1 },
        });
        mockRunWriterAgent.mockResolvedValueOnce({
            ...writerResult(1),
            data: { narrative: 'Recovered prose', title: { wrong: true }, narrativeBrief: ['not prose'] },
        });

        const result = await runSummaryPass(oneAct);
        expect(mockRunWriterAgent).toHaveBeenCalledTimes(2);
        expect(result.finalNarrative).toBe('Recovered prose');
        expect(result.aggregatedData.title).toBe('');
        expect(result.aggregatedData.narrativeBriefs).toEqual(['Recovered prose']);
    });

    it('regenerates an incomplete Analyst checkpoint before passing facts to Writer', async () => {
        mockExtractStructuredData.mockResolvedValue(analystResult(1));
        mockRunWriterAgent.mockResolvedValue(writerResult(1));
        const oneAct = params;
        await runSummaryPass(oneAct);
        const analystKey = [...mockCheckpointStore.keys()].find(key => key.includes(':analyst:'))!;
        mockCheckpointStore.set(analystKey, { ...analystResult(1), data: {} });

        await runSummaryPass(oneAct);

        expect(mockExtractStructuredData).toHaveBeenCalledTimes(2);
        expect(mockCheckpointStore.get(analystKey)).toEqual(analystResult(1));
    });

    it('refuses to publish an empty final narrative', () => {
        expect(() => finalizeSummary('session-checkpoint', 'DM', {
            finalNarrative: '  ',
            accumulatedTokens: 0,
            totalAnalystTokens: { input: 0, output: 0, inputChars: 0, outputChars: 0 },
            totalWriterTokens: { input: 0, output: 0, inputChars: 0, outputChars: 0 },
            aggregatedData: {},
        })).toThrow('WRITER_OUTPUT_INVALID');
    });
});
