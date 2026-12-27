/**
 * When the campaign's memory is read, relative to when a text model is loaded.
 *
 * On a table that runs its own models the two do not share the card. The PC
 * history is a set of RAG searches, so every one of them embeds its question —
 * and asking them after the Scout made the node swap models mid-pipeline: the
 * embedding model in, twenty-two gigabytes of text model out, 29 seconds to put
 * them back plus the KV cache the run had built (measured 2026-09-09).
 *
 * Nothing in that reading depends on the Scout, so it happens first.
 */

const order: string[] = [];

jest.mock('../../../src/bard/rag', () => ({
    searchKnowledge: jest.fn(async () => { order.push('embed'); return ['un ricordo']; }),
}));
jest.mock('../../../src/bard/llm/generate', () => ({
    ...jest.requireActual('../../../src/bard/llm/generate'),
    generateJson: jest.fn(async () => {
        order.push('text');
        // The shape the Scout reads: the parsed entities plus the raw content.
        return {
            parsed: { npcs: [], locations: [], quests: [], factions: [], artifacts: [] },
            content: '{}',
            tokens: { input: 0, output: 0, inputChars: 0, outputChars: 0 },
        };
    }),
}));
jest.mock('../../../src/bard/config', () => ({
    ...jest.requireActual('../../../src/bard/config'),
    getMetadataClient: jest.fn(async () => ({
        client: {}, model: 'qwen', provider: 'ollama', creds: {}, scope: { guildId: 'g' },
    })),
}));

import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { buildDynamicMemoryContext } from '../../../src/bard/summary/hydration';

let campaignId: number;

beforeEach(() => {
    wipeDatabase();
    order.length = 0;
    delete process.env.AGENTIC_SKIP_SCOUT;
    campaignId = campaignRepository.createCampaign('gilda-idratazione', 'Campagna');
});

it('reads the campaign memory before anything loads a text model', async () => {
    const context = await buildDynamicMemoryContext(campaignId, 'Una sessione.', ['Kanuii', 'Tommy'], null);

    // The embedding calls come first, and there is nothing after the text call
    // that embeds again: one handover of the card, not one in the middle.
    expect(order[0]).toBe('embed');
    expect(order.lastIndexOf('embed')).toBeLessThan(order.indexOf('text'));
    expect(context).toContain('PC HISTORY');
});

it('does not pay for the reading when the Scout is switched off', async () => {
    process.env.AGENTIC_SKIP_SCOUT = 'true';

    await buildDynamicMemoryContext(campaignId, 'Una sessione.', ['Kanuii'], null);

    expect(order).toEqual([]);
});
