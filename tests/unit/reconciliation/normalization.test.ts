import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { normalizeSummaryNames } from '../../../src/utils/normalize';
import { reconcileNpcName } from '../../../src/bard';

// Mock validateBatch dependencies
jest.mock('../../../src/bard', () => ({
    reconcileNpcName: jest.fn(),
}));

describe('Normalization Logic', () => {
    const CAMPAIGN_ID = 1;

    beforeEach(() => {
        jest.clearAllMocks();
        // Default: no match found, returns null
        (reconcileNpcName as jest.MockedFunction<typeof reconcileNpcName>).mockResolvedValue(null);
    });

    it('should strip parenthetical text from NPC names in npc_events', async () => {
        const input = {
            npc_events: [
                { name: 'Pari (guardiano angelico)', type: 'APPEARANCE', event: 'Appears' },
                { name: 'Normal Name', type: 'TALK', event: 'Talks' }
            ]
        };

        const result = await normalizeSummaryNames(CAMPAIGN_ID, input);

        expect(result.npc_events[0].name).toBe('Pari');
        expect(result.npc_events[1].name).toBe('Normal Name');
    });

    it('should strip parenthetical text from present_npcs', async () => {
        const input = {
            present_npcs: ['Mano di Ogma (Avatar)', 'Semplice NPC']
        };

        const result = await normalizeSummaryNames(CAMPAIGN_ID, input);

        expect(result.present_npcs).toContain('Mano di Ogma');
        expect(result.present_npcs).toContain('Semplice NPC');
        expect(result.present_npcs).not.toContain('Mano di Ogma (Avatar)');
    });

    it('should handle complex parentheses usage', async () => {
        const input = {
            npc_events: [
                { name: 'Name (Detail) (More Detail)', type: 'TEST', event: 'Test' },
                { name: 'Name with (inner) text', type: 'TEST', event: 'Test' }
            ]
        };

        const result = await normalizeSummaryNames(CAMPAIGN_ID, input);

        // Expectation: strips all parentheses groups
        expect(result.npc_events[0].name).toBe('Name');
        // "Name with (inner) text" -> "Name with  text" -> "Name with text" (trimmed)
        expect(result.npc_events[1].name).toBe('Name with text');
    });

    it('should maintain canonical name if reconciliation finds one', async () => {
        // Mock reconciliation to return a canonical name
        (reconcileNpcName as jest.MockedFunction<typeof reconcileNpcName>).mockResolvedValue({ canonicalName: 'Canonical Pari', existingNpc: {} });

        const input = {
            npc_events: [
                { name: 'Pari (bad name)', type: 'APPEARANCE', event: 'Appears' }
            ]
        };

        const result = await normalizeSummaryNames(CAMPAIGN_ID, input);

        // The normalization logic should first strip the name to "Pari", 
        // then call reconcileNpcName("Pari").
        // If reconcile returns "Canonical Pari", that should be the result.

        // The last two arguments are the player-character list and the short id the Analyst
        // declared: reconciliation now resolves by identifier before it resorts to similarity.
        expect(reconcileNpcName).toHaveBeenCalledWith(
            CAMPAIGN_ID, 'Pari', expect.any(String), expect.any(Array), null);
        expect(result.npc_events[0].name).toBe('Canonical Pari');
    });

    it('should remove player characters from NPC collections', async () => {
        (reconcileNpcName as jest.MockedFunction<typeof reconcileNpcName>).mockImplementation(async (_campaignId: number, name: string) => {
            if (name === 'Piero') {
                return { canonicalName: 'Piero', existingNpc: null, isPlayerCharacter: true };
            }
            return null;
        });

        const input = {
            present_npcs: ['Piero', 'Pier'],
            npc_dossier_updates: [
                { name: 'Piero', description: 'Barbaro del party' },
                { name: 'Pier', description: 'Paladino di Tyr' }
            ],
            npc_events: [
                { name: 'Piero', type: 'STATUS_CHANGE', event: 'Scompare' },
                { name: 'Pier', type: 'REVELATION', event: 'Predica' }
            ]
        };

        const result = await normalizeSummaryNames(CAMPAIGN_ID, input);

        expect(result.present_npcs).toEqual(['Pier']);
        expect(result.npc_dossier_updates.map((u: any) => u.name)).toEqual(['Pier']);
        expect(result.npc_events.map((e: any) => e.name)).toEqual(['Pier']);
    });
});

import { cleanEntityName } from '../../../src/bard/helpers';

describe('Entity Name Cleaning', () => {
    it('should strip parenthetical text from names', () => {
        expect(cleanEntityName('Goblin (Archer)')).toEqual({ name: 'Goblin', extra: 'Archer' });
        expect(cleanEntityName('Mano di Ogma (Avatar)')).toEqual({ name: 'Mano di Ogma', extra: 'Avatar' });
        expect(cleanEntityName('Angelo (rango basso)')).toEqual({ name: 'Angelo', extra: 'rango basso' });
    });

    it('should handle names without parentheses', () => {
        expect(cleanEntityName('Goblin')).toEqual({ name: 'Goblin', extra: null });
        expect(cleanEntityName('   Spada Lunga   ')).toEqual({ name: 'Spada Lunga', extra: null });
    });

    it('should handle multiple parentheses (unlikely but possible)', () => {
        expect(cleanEntityName('Goblin (Archer) (Elite)')).toEqual({ name: 'Goblin', extra: 'Archer, Elite' });
    });
});
