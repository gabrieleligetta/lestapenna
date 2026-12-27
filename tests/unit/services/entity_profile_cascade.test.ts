import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { deleteEntityCascade } from '../../../src/services/entityDeletion';

/**
 * Deleting a subject takes its appearance dossier with it.
 *
 * `entity_profile` was the one thing the delete cascade had never heard of: the merge flow
 * knew to repoint it, deletion left it behind, so an NPC deleted and recreated could inherit
 * a description of somebody else's face — with the quotes to prove it, which is the whole
 * point of that record.
 *
 * The trap this fixes in place: `entity_media` and `entity_profile` look identically keyed
 * and are not. Measured on production, media holds the row id (`275`) and the profile holds
 * the public short id (`8j4u4`). A delete with the wrong one removes nothing and reports
 * success, which is how this would have shipped a second time.
 */
describe('deleting an entity takes its appearance dossier', () => {
    beforeAll(() => initDatabase());

    beforeEach(() => {
        for (const table of ['entity_profile', 'npc_dossier', 'knowledge_fragments', 'campaigns']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare("INSERT INTO campaigns (id, guild_id, name) VALUES (7, 'g1', 'Caelum')").run();
    });

    function npcWithDossier(name: string, shortId: string) {
        db.prepare(`INSERT INTO npc_dossier (campaign_id, name, description, short_id)
            VALUES (7, ?, 'un paladino', ?)`).run(name, shortId);
        const npc = db.prepare('SELECT id, name, short_id FROM npc_dossier WHERE short_id = ?')
            .get(shortId) as { id: number; name: string; short_id: string };
        db.prepare(`INSERT INTO entity_profile
            (campaign_id, entity_type, entity_key, appearance_text, created_at, updated_at)
            VALUES (7, 'npc', ?, 'capelli bianchi', 1, 1)`).run(shortId);
        return npc;
    }

    it('removes the dossier keyed on the short id, not on the row id', () => {
        const npc = npcWithDossier('Vierre', 'tncte');

        deleteEntityCascade(7, 'npcs', npc as never);

        const left = db.prepare("SELECT COUNT(*) n FROM entity_profile WHERE entity_key = 'tncte'")
            .get() as { n: number };
        expect(left.n).toBe(0);
    });

    it('leaves another subject\'s dossier alone', () => {
        const npc = npcWithDossier('Vierre', 'tncte');
        npcWithDossier('Helena', 'aaa11');

        deleteEntityCascade(7, 'npcs', npc as never);

        const others = db.prepare('SELECT entity_key FROM entity_profile').all() as Array<{ entity_key: string }>;
        expect(others.map(row => row.entity_key)).toEqual(['aaa11']);
    });
});
