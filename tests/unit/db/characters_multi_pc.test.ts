/**
 * The rebuild that lets a player hold more than one character.
 *
 * `characters` used to be `PRIMARY KEY (user_id, campaign_id)`, so this starts
 * by putting that table back and then asks `initDatabase()` to carry a populated
 * database across — which is the only version of this migration that will ever
 * run for real.
 */
import { initDatabase, createCampaign, deleteCampaign, db } from '../../../src/db';

/** The table exactly as every database created before this release holds it. */
const LEGACY_DDL = `CREATE TABLE characters (
    user_id TEXT NOT NULL,
    campaign_id INTEGER NOT NULL,
    character_name TEXT,
    race TEXT,
    class TEXT,
    description TEXT, rag_sync_needed INTEGER DEFAULT 0, last_synced_history_id INTEGER DEFAULT 0, is_manual INTEGER DEFAULT 0, foundation_description TEXT, alignment_moral TEXT, alignment_ethical TEXT, email TEXT, moral_score INTEGER DEFAULT 0, ethical_score INTEGER DEFAULT 0, manual_description TEXT,
    PRIMARY KEY (user_id, campaign_id),
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`;

describe('rebuilding characters for more than one character per player', () => {
    let campaignId: number;
    let aliraRowId: number;
    let bruneRowId: number;

    beforeAll(() => {
        // A database from before the runner: user_version below 1000.
        db.pragma('user_version = 0');
        initDatabase();
        campaignId = createCampaign('Multi PC', 'guild-multi-pc');

        // Back to the old shape, with rows in it.
        db.pragma('foreign_keys = OFF');
        // Nor did it have the triggers migration 1003 put on the tables that name a character.
        for (const name of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND (name LIKE 'trg_%_refs_%' OR name LIKE 'trg_fragment_entity_%')").pluck().all()) {
            db.exec(`DROP TRIGGER ${name}`);
        }
        db.exec('DROP TABLE characters');
        db.exec(LEGACY_DDL);
        db.prepare(
            "INSERT INTO characters (user_id, campaign_id, character_name, race, email) VALUES (?, ?, ?, ?, ?)",
        ).run('u-alira', campaignId, 'Alira', 'Elf', 'alira@example.test');
        db.prepare(
            "INSERT INTO characters (user_id, campaign_id, character_name, class) VALUES (?, ?, ?, ?)",
        ).run('u-brune', campaignId, 'Brune', 'Fighter');

        aliraRowId = (db.prepare('SELECT rowid FROM characters WHERE user_id = ?')
            .get('u-alira') as { rowid: number }).rowid;
        bruneRowId = (db.prepare('SELECT rowid FROM characters WHERE user_id = ?')
            .get('u-brune') as { rowid: number }).rowid;

        // What points at a character from elsewhere: a faction seat by rowid,
        // and a portrait by the owner's Discord id.
        db.prepare(`INSERT INTO factions (campaign_id, name, short_id) VALUES (?, ?, ?)`)
            .run(campaignId, 'The Lantern', 'fct-multi');
        const factionId = (db.prepare('SELECT id FROM factions WHERE short_id = ?')
            .get('fct-multi') as { id: number }).id;
        db.prepare(
            "INSERT INTO faction_affiliations (faction_id, entity_type, entity_id) VALUES (?, 'pc', ?)",
        ).run(factionId, aliraRowId);
        db.prepare(`INSERT INTO entity_media (
            id, campaign_id, entity_type, entity_key, display_object_key, thumbnail_object_key,
            width, height, size_bytes, uploaded_by, created_at, updated_at
        ) VALUES (?, ?, 'character', ?, 'd.webp', 't.webp', 1, 1, 1, 'u-alira', 0, 0)`)
            .run('media-alira', campaignId, 'u-alira');
        // Seeded with the keys off, as a legacy database has none pointing at `characters(id)`.
        db.pragma('foreign_keys = ON');

        // A database from before the runner: user_version below 1000.

        db.pragma('user_version = 0');

        initDatabase();
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* the file is thrown away anyway */ }
    });

    it('keeps every sheet, and calls them all active', () => {
        const rows = db.prepare('SELECT user_id, character_name, email, status, retired_at FROM characters WHERE campaign_id = ? ORDER BY user_id')
            .all(campaignId) as Array<Record<string, unknown>>;
        expect(rows).toHaveLength(2);
        expect(rows.map(row => row.character_name)).toEqual(['Alira', 'Brune']);
        expect(rows.map(row => row.status)).toEqual(['ACTIVE', 'ACTIVE']);
        expect(rows.map(row => row.retired_at)).toEqual([null, null]);
        // Not a lore column, and the one thing a successor has to inherit.
        expect(rows[0].email).toBe('alira@example.test');
    });

    it('gives each character the id it already had, so its factions still resolve', () => {
        const ids = db.prepare('SELECT user_id, id FROM characters WHERE campaign_id = ? ORDER BY user_id')
            .all(campaignId) as Array<{ user_id: string; id: number }>;
        expect(ids).toEqual([
            { user_id: 'u-alira', id: aliraRowId },
            { user_id: 'u-brune', id: bruneRowId },
        ]);

        const orphans = db.prepare(`
            SELECT COUNT(*) AS n FROM faction_affiliations a
             WHERE a.entity_type = 'pc'
               AND NOT EXISTS (SELECT 1 FROM characters c WHERE c.id = a.entity_id)
        `).get() as { n: number };
        expect(orphans.n).toBe(0);
    });

    it('rekeys the portraits from the player to the character', () => {
        const media = db.prepare('SELECT entity_key FROM entity_media WHERE id = ?')
            .get('media-alira') as { entity_key: string };
        expect(media.entity_key).toBe(String(aliraRowId));
    });

    it('lets the same player hold a second character, but only one active one', () => {
        const insert = (name: string, status: string) => db.prepare(
            'INSERT INTO characters (user_id, campaign_id, character_name, status) VALUES (?, ?, ?, ?)',
        ).run('u-alira', campaignId, name, status);

        expect(() => insert('Alira the Second', 'ACTIVE')).toThrow(/UNIQUE/i);
        expect(() => insert('Alira the Fallen', 'DEAD')).not.toThrow();
        expect(() => insert('Alira the Retired', 'RETIRED')).not.toThrow();

        db.prepare("UPDATE characters SET status = 'DEAD' WHERE user_id = ? AND character_name = 'Alira'")
            .run('u-alira');
        expect(() => insert('Alira the Second', 'ACTIVE')).not.toThrow();

        db.prepare("DELETE FROM characters WHERE user_id = 'u-alira' AND character_name <> 'Alira'").run();
        db.prepare("UPDATE characters SET status = 'ACTIVE' WHERE user_id = 'u-alira'").run();
    });

    it('refuses a status the model has no meaning for', () => {
        expect(() => db.prepare(
            'INSERT INTO characters (user_id, campaign_id, status) VALUES (?, ?, ?)',
        ).run('u-ghost', campaignId, 'MISSING')).toThrow(/CHECK/i);
    });

    it('does nothing the second time it is asked', () => {
        const before = db.prepare('SELECT id, user_id, character_name FROM characters WHERE campaign_id = ? ORDER BY id')
            .all(campaignId);

        // A database from before the runner: user_version below 1000.

        db.pragma('user_version = 0');

        initDatabase();

        expect(db.prepare('SELECT id, user_id, character_name FROM characters WHERE campaign_id = ? ORDER BY id')
            .all(campaignId)).toEqual(before);
        expect((db.prepare('PRAGMA foreign_key_check').all())).toEqual([]);
        expect((db.pragma('quick_check') as Array<{ quick_check: string }>)[0].quick_check).toBe('ok');
    });
});
