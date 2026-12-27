/**
 * The bestiary joins the species that can be drawn.
 *
 * `entity_media` and `entity_profile` name what they accept in a CHECK, and
 * SQLite cannot alter one — the table is rebuilt. A rebuild is the one kind of
 * migration that can lose data, so what is asserted here is that it does not:
 * an old-shaped table with a row in it keeps the row, gains the new species, and
 * gets its index back.
 */
import { createCampaign, deleteCampaign } from '../../../src/db';
import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';

let campaignId: number;

beforeAll(() => { campaignId = createCampaign('Bestiary pictures', 'test-guild'); });
afterAll(() => { try { deleteCampaign(campaignId); } catch { /* already gone */ } });

/** `entity_profile` exactly as it was before creatures could have a dossier. */
function makeLegacyProfileTable(): void {
    db.exec('DROP TABLE IF EXISTS entity_profile');
    db.exec(`CREATE TABLE IF NOT EXISTS entity_profile (
        id TEXT PRIMARY KEY,
        campaign_id INTEGER NOT NULL,
        entity_type TEXT NOT NULL CHECK(entity_type IN ('npc', 'location', 'character', 'artifact')),
        entity_key TEXT NOT NULL,
        appearance_json TEXT,
        appearance_text TEXT,
        personality_text TEXT,
        evidence_json TEXT,
        confidence TEXT,
        is_manual INTEGER NOT NULL DEFAULT 0,
        manual_fields TEXT,
        provider TEXT,
        model TEXT,
        generated_at INTEGER,
        stale_since_session_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(campaign_id, entity_type, entity_key)
    )`);
    db.prepare(`INSERT INTO entity_profile (
        id, campaign_id, entity_type, entity_key, appearance_text, is_manual, created_at, updated_at
    ) VALUES ('kept', ?, 'npc', 'astr1', 'Tall, scarred.', 1, 5, 5)`).run(campaignId);
}

describe('the bestiary as a drawable subject', () => {
    test('the rebuild keeps every dossier and accepts the new species', () => {
        makeLegacyProfileTable();

        // A database from before the runner: user_version below 1000.

        db.pragma('user_version = 0');

        initDatabase();

        const rows = db.prepare('SELECT * FROM entity_profile').all() as any[];
        expect(rows).toHaveLength(1);
        expect(rows[0].id).toBe('kept');
        // What a person wrote by hand is exactly what a rebuild must not drop.
        expect(rows[0].appearance_text).toBe('Tall, scarred.');
        expect(rows[0].is_manual).toBe(1);

        expect(() => db.prepare(`INSERT INTO entity_profile (
            id, campaign_id, entity_type, entity_key, created_at, updated_at
        ) VALUES ('creature', ?, 'monster', 'scuur', 6, 6)`).run(campaignId)).not.toThrow();

        const indexes = db.prepare('PRAGMA index_list(entity_profile)').all() as Array<{ name: string }>;
        expect(indexes.map(index => index.name)).toContain('idx_entity_profile_campaign');
    });

    test('running again changes nothing', () => {
        const before = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'entity_profile'").get() as { sql: string };

        // A database from before the runner: user_version below 1000.

        db.pragma('user_version = 0');

        initDatabase();

        expect((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'entity_profile'").get() as { sql: string }).sql)
            .toBe(before.sql);
    });

    test('a creature can hold a picture like anybody else', () => {
        expect(() => db.prepare(`INSERT INTO entity_media (
            id, campaign_id, entity_type, entity_key, display_object_key, thumbnail_object_key,
            width, height, size_bytes, uploaded_by, created_at, updated_at
        ) VALUES ('mon-pic', ?, 'monster', '11', 'd.webp', 't.webp', 800, 1000, 10, 'someone', 5, 5)`)
            .run(campaignId)).not.toThrow();
    });
});
