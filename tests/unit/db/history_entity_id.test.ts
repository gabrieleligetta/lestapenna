/**
 * History by key.
 *
 * Invariants:
 *  - an entity's history is the rows keyed to it, and follows it through a rename;
 *  - a rename onto a name another entity already has is refused, never merged;
 *  - a merge is explicit, and leaves no row pointing at the deleted id;
 *  - a member's action counts for the faction from the member's own history.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { npcRepository } from '../../../src/db/repositories/NpcRepository';
import { factionRepository } from '../../../src/db/repositories/FactionRepository';
import { inventoryRepository } from '../../../src/db/repositories/InventoryRepository';
import { EntityNameConflictError } from '../../../src/db/repositories/shared';
import { mergeNpcs } from '../../../src/bard/reconciliation/merge';
import { db } from '../../../src/db';
import { seedNpc, npcId, factionId } from '../../fixtures/entities';

const GUILD = 'test_history_entity_id';
let campaignId: number;
const SESSION = 'sess-hist-1';

beforeAll(() => {
    wipeDatabase();
    campaignId = campaignRepository.createCampaign('History EntityId Campaign', GUILD);
});

describe('an NPC history, by key', () => {
    test('is the rows keyed to the NPC, and only those', () => {
        seedNpc(campaignId, 'Gandalf', 'Mago', undefined, undefined, SESSION);
        seedNpc(campaignId, 'Saruman', 'Mago bianco', undefined, undefined, SESSION);
        npcRepository.addNpcEvent(npcId(campaignId, 'Gandalf'), SESSION, 'Evento con id', 'EVENT');
        npcRepository.addNpcEvent(npcId(campaignId, 'Saruman'), SESSION, 'Evento di altro NPC', 'EVENT');

        const descriptions = npcRepository.getNpcHistory(npcId(campaignId, 'GANDALF')).map((h: any) => h.description);
        expect(descriptions).toEqual(['Evento con id']);
    });

    test('follows a rename, name copy included', () => {
        const id = npcId(campaignId, 'Gandalf');
        expect(npcRepository.renameNpc(id, 'Mithrandir')).toBe(true);
        expect(npcRepository.getNpcHistory(id).map((h: any) => h.npc_name)).toEqual(['Mithrandir']);
    });

    test('refuses a rename onto a name another NPC has, and changes nothing', () => {
        const id = npcId(campaignId, 'Saruman');
        expect(() => npcRepository.renameNpc(id, 'mithrandir')).toThrow(EntityNameConflictError);
        expect(npcRepository.getNpc(id)?.name).toBe('Saruman');
        expect(npcRepository.getNpcHistory(id)).toHaveLength(1);
    });

    test('merge: the source\'s history follows the target, no dangling ids', async () => {
        seedNpc(campaignId, 'Grigio', 'Duplicato del mago', undefined, undefined, SESSION);
        const sourceId = npcId(campaignId, 'Grigio');
        npcRepository.addNpcEvent(sourceId, SESSION, 'Evento della source', 'EVENT');

        await mergeNpcs(sourceId, npcId(campaignId, 'Mithrandir'));

        const history = npcRepository.getNpcHistory(npcId(campaignId, 'Mithrandir'));
        expect(history.map((h: any) => h.description)).toContain('Evento della source');
        expect(npcRepository.getNpc(sourceId)).toBeNull();
        const dangling = db.prepare('SELECT COUNT(*) c FROM npc_history WHERE entity_id = ?').get(sourceId) as { c: number };
        expect(dangling.c).toBe(0);
    });
});

describe('an inventory merge moves the history (it used to be orphaned)', () => {
    test('item merge: the events are reachable from the target', () => {
        const red = inventoryRepository.addLoot(campaignId, 'Pozione Rossa', 1, SESSION);
        inventoryRepository.addInventoryEvent(campaignId, red, SESSION, 'Trovata nel dungeon', 'FOUND');
        const cure = inventoryRepository.addLoot(campaignId, 'Pozione di Cura', 1, SESSION);

        inventoryRepository.mergeInventoryItems(red, cure);

        const history = inventoryRepository.getInventoryHistory(cure);
        expect(history.map((h: any) => h.description)).toContain('Trovata nel dungeon');

        // The history of the old "Pozione Rossa" no longer exists under that name
        const old = db.prepare(
            `SELECT COUNT(*) c FROM inventory_history WHERE campaign_id = ? AND lower(item_name) = lower(?)`
        ).get(campaignId, 'Pozione Rossa') as { c: number };
        expect(old.c).toBe(0);
    });
});

describe('faction: a member\'s action counts from the member\'s own history', () => {
    test('it moves the faction without a copy, and survives a rename of the faction', () => {
        factionRepository.createFaction(campaignId, 'Compagnia', { description: 'Test faction' });
        const faction = factionRepository.findFactionByName(campaignId, 'Compagnia')!;
        seedNpc(campaignId, 'Boromir', 'A soldier');
        const npc = npcRepository.findNpcByName(campaignId, 'Boromir')!;
        factionRepository.addAffiliation(faction.id, 'npc', npc.id, { role: 'MEMBER' });

        npcRepository.addNpcEvent(npcId(campaignId, 'Boromir'), 'session-1', 'Defends the hobbits', 'ALLIANCE', false, undefined, 5, 0, faction.id);

        const copies = db.prepare(
            `SELECT COUNT(*) c FROM faction_history WHERE campaign_id = ? AND description = 'Contributo membro'`
        ).get(campaignId) as { c: number };
        expect(copies.c).toBe(0);
        expect(factionRepository.findFactionByName(campaignId, 'Compagnia')!.moral_score).toBe(50);

        factionRepository.renameFaction(factionId(campaignId, 'Compagnia'), 'Compagnia dell Anello');
        factionRepository.recomputeAlignments(campaignId);
        expect(factionRepository.findFactionByName(campaignId, 'Compagnia dell Anello')!.moral_score).toBe(50);
    });
});
