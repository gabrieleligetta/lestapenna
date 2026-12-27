/**
 * A native output cap is a cloud economy, not a rule of the house.
 *
 * On the table's own node the window comes from the node's own measurement, and a
 * thinking model spends the cap on reasoning before it emits a character: the fixed
 * 1.500 here truncated the JSON mid-object and threw the whole reassessment away —
 * caught, logged, and silently reverted to the rigid category scores — during the
 * CPU-embedding E2E on qwen36-moe. `acts.ts` and `questLifecycle.ts` already drop
 * their cap for ollama for the same reason.
 */
const mockGenerateJson = jest.fn();
jest.mock('../../../src/bard/llm/generate', () => ({
    ...jest.requireActual('../../../src/bard/llm/generate'),
    generateJson: (...args: unknown[]) => mockGenerateJson(...args),
}));

const mockGetAnalystClient = jest.fn();
jest.mock('../../../src/bard/config', () => ({
    ...jest.requireActual('../../../src/bard/config'),
    getAnalystClient: () => mockGetAnalystClient(),
}));

import { reassessNpcMoralWeights } from '../../../src/bard/moralReassessment';

const candidate = {
    name: 'Helena',
    category: 'BETRAYAL',
    moral_impact: -8,
    ethical_impact: -8,
    description: 'abbandona il gruppo nella notte',
    dossier: 'suo fratello è morto nell\'epidemia',
};

beforeEach(() => {
    delete process.env.DISABLE_MORAL_REASSESSMENT;
    mockGenerateJson.mockReset();
    mockGenerateJson.mockResolvedValue({
        parsed: { reassessments: [{ name: 'Helena', moral_impact: -3, ethical_impact: -8, motive: 'disperazione' }] },
        usage: { input: 10, output: 10 }, provider: 'ollama', model: 'qwen36-moe-q4kxl:latest',
    });
});

it.each([
    ['a local node', { client: {}, model: 'qwen36-moe-q4kxl:latest', provider: 'ollama' }],
    ['a paid provider', { client: {}, model: 'gpt-4o', provider: 'openai' }],
])('sets no output cap on %s: the thinking would be spent on it first', async (_case, route) => {
    mockGetAnalystClient.mockResolvedValue(route);

    await reassessNpcMoralWeights([candidate as never]);

    const [params] = mockGenerateJson.mock.calls[0];
    expect('maxTokensNative' in params).toBe(false);
    expect('maxTokens' in params).toBe(false);
});
