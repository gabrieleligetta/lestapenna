import { db } from '../../../src/db/client';
import { createCampaign, deleteCampaign } from '../../../src/db';
import { inventoryRepository } from '../../../src/db/repositories/InventoryRepository';
import { questRepository } from '../../../src/db/repositories/QuestRepository';
import { historyRequiresKey } from '../../../src/db/migrations/1009_history_requires_key';

/** 1009: every history but the inventory's refuses a row that does not say whose it is. */
describe('migration 1009 — a history row needs its key', () => {
    let campaignId: number;
    beforeAll(() => { campaignId = createCampaign('History rows', 'test-guild-1009'); });
    afterAll(() => { deleteCampaign(campaignId); });

    it.each([
        ['npc_history', 'npc_name'],
        ['faction_history', 'faction_name'],
        ['quest_history', 'quest_title'],
        ['artifact_history', 'artifact_name'],
        ['bestiary_history', 'monster_name'],
        ['character_history', 'character_name'],
    ])('%s refuses a row named but not keyed', (table, nameColumn) => {
        expect(() => db.prepare(`INSERT INTO ${table} (campaign_id, ${nameColumn}, description, event_type)
            VALUES (?, 'Nessuno', 'x', 'EVENT')`).run(campaignId)).toThrow(/needs its/);
    });

    it('atlas_history refuses a place with no location_id', () => {
        expect(() => db.prepare(`INSERT INTO atlas_history (campaign_id, macro_location, micro_location, description, event_type)
            VALUES (?, 'A', 'B', 'x', 'EVENT')`).run(campaignId)).toThrow(/needs its location_id/);
    });

    it('gives an old unkeyed row its key when one entity answers to the name, and only then', () => {
        const questId = questRepository.addQuest(campaignId, 'Indagare', 's1', 'x', 'OPEN' as never, 'MAJOR' as never)!;
        for (const name of ['Lupo', 'lupo']) {
            db.prepare(`INSERT INTO bestiary (campaign_id, name, status, short_id) VALUES (?, ?, 'ALIVE', ?)`)
                .run(campaignId, name, name === 'Lupo' ? 'lupo1' : 'lupo2');
        }
        db.exec('DROP TRIGGER trg_quest_history_requires_key; DROP TRIGGER trg_bestiary_history_requires_key');
        const insert = (table: string, column: string, name: string) =>
            db.prepare(`INSERT INTO ${table} (campaign_id, ${column}, session_id, description, event_type)
                VALUES (?, ?, NULL, 'old', 'EVENT')`).run(campaignId, name).lastInsertRowid;
        const named = insert('quest_history', 'quest_title', 'INDAGARE');
        const nothing = insert('quest_history', 'quest_title', 'Nessuna quest');
        const twins = insert('bestiary_history', 'monster_name', 'LUPO');

        historyRequiresKey.up(db);

        const key = (table: string, id: number | bigint) =>
            db.prepare(`SELECT entity_id FROM ${table} WHERE id = ?`).pluck().get(id);
        expect(key('quest_history', named)).toBe(questId);
        expect(key('quest_history', nothing)).toBeNull();
        expect(key('bestiary_history', twins)).toBeNull();
        expect(questRepository.getQuestHistory(questId).map((h: any) => h.description)).toContain('old');
        expect(() => insert('quest_history', 'quest_title', 'INDAGARE')).toThrow(/needs its/);
    });

    it('still lets the inventory record an item the party never declared', () => {
        expect(() => inventoryRepository.addInventoryEvent(campaignId, 'Pergamena', 's1', 'Usata', 'USE')).not.toThrow();
    });
});
