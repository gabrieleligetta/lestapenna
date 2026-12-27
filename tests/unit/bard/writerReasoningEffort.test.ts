/**
 * The level the table chose has to reach the branch that actually runs.
 *
 * Every other agent passes it; the Writer's monolithic branch — the one taken on
 * any cloud provider and on any local window wide enough — did not, while the
 * reduced fallback right below it did. Unset is not neutral on a local hybrid
 * model: it thinks until it stops wanting to (18.332 tokens on one turn that
 * never answered, measured on qwen36-moe 2026-09-05, against 688 at `medium`),
 * and the table pays those minutes on its own hardware.
 */
const mockRunAgent: any = jest.fn();
jest.mock('../../../src/bard/agent/runtime', () => ({
    ...jest.requireActual('../../../src/bard/agent/runtime'),
    runAgent: (...args: unknown[]) => mockRunAgent(...args),
    agentContextWindow: jest.fn().mockResolvedValue(1_000_000),
    localContextProbeEnabled: () => false,
}));

const mockGetSummaryClient = jest.fn();
jest.mock('../../../src/bard/config', () => ({
    ...jest.requireActual('../../../src/bard/config'),
    getSummaryClient: () => mockGetSummaryClient(),
}));

jest.mock('../../../src/bard/agent/tools', () => ({
    createAgentTools: () => [],
    sceneIndex: () => [],
}));

jest.mock('../../../src/i18n', () => ({
    ...jest.requireActual('../../../src/i18n'),
    getCampaignLocale: () => 'it',
    aiOutputDirective: () => '',
}));

import { runWriterAgent } from '../../../src/bard/agent/summaryAgents';

const input: any = {
    campaignId: 1,
    sessionId: 'sessione-1',
    tone: 'DM',
    narrativeText: 'Sephirot entra nella cripta.',
    castContext: 'Sephirot',
    memoryContext: '',
    analystData: { log: [] },
};

function summaryClient(reasoningEffort?: string, temperature?: number, contextTokens?: number) {
    return {
        client: {}, model: 'qwen36-moe-q4kxl:latest', provider: 'gemini',
        creds: {}, scope: { guildId: 'g', campaignId: 1 },
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
    };
}

beforeEach(() => {
    mockRunAgent.mockReset();
    mockRunAgent.mockResolvedValue({
        output: { title: 't', narrative: 'n', narrativeBrief: 'b' },
        transcript: [], turns: 1,
        usage: { input: 10, output: 10, inputChars: 40, outputChars: 40 },
    });
});

it('carries the summary phase level into the branch that runs', async () => {
    mockGetSummaryClient.mockResolvedValue(summaryClient('medium', 0.5, 262144));

    await runWriterAgent(input);

    expect(mockRunAgent).toHaveBeenCalledTimes(1);
    const [options] = mockRunAgent.mock.calls[0];
    expect(options.name).toBe('Scrittore:legacy-gemini');
    expect(options.reasoningEffort).toBe('medium');
    expect(options.temperature).toBe(0.5);
    expect(options.contextTokens).toBe(262144);
});

it('leaves it unset when the table chose nothing, rather than inventing a level', async () => {
    mockGetSummaryClient.mockResolvedValue(summaryClient());

    await runWriterAgent(input);

    const [options] = mockRunAgent.mock.calls[0];
    expect('reasoningEffort' in options).toBe(false);
});
