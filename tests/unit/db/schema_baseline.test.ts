/**
 * Invariants of the baseline schema.
 *
 * The schema no longer has a migration history: it is a single snapshot that
 * `initDatabase()` applies idempotently. So the class of tests that
 * re-ran a single migration by rewinding `user_version` disappears, and
 * what remains is what those migrations had produced — which is the thing that really
 * matters not to lose in a rebuild or in a fresh installation.
 */

import { db, initDatabase } from '../../../src/db';
import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { bestiaryRepository } from '../../../src/db/repositories/BestiaryRepository';
import { createHash } from 'crypto';
import { MIGRATIONS } from '../../../src/db/migrations';

function columnNames(table: string): string[] {
    return (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(c => c.name);
}

function ddlOf(name: string): string {
    const row = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name) as { sql: string } | undefined;
    return row?.sql ?? '';
}

describe('Schema baseline', () => {
    beforeAll(() => {
        wipeDatabase();
    });

    afterAll(() => {
        wipeDatabase();
    });

    it('è idempotente: rieseguire initDatabase non cambia nulla e non lancia', () => {
        const before = db.prepare(
            "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
        ).all();

        expect(() => initDatabase()).not.toThrow();

        const after = db.prepare(
            "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
        ).all();
        expect(after).toEqual(before);
    });

    it('keeps the exact fresh-schema contract while its source is reorganized', () => {
        // FTS shadow tables are SQLite implementation details and their stored
        // SQL changes between engine builds. The virtual table is our contract;
        // the engine-owned `knowledge_fts_*` tables are not.
        const objects = db.prepare(
            `SELECT type, name, sql FROM sqlite_master
             WHERE name NOT LIKE 'sqlite_%'
               AND (name = 'knowledge_fts' OR name NOT GLOB 'knowledge_fts_*')
             ORDER BY type, name`,
        ).all();
        const digest = createHash('sha256').update(JSON.stringify(objects)).digest('hex');

        expect(digest).toBe('cc74930a6a08312256034090512ba45f354f7dd4d60d16f287f68f20bc0d11f9');
    });

    it('ends at the last migration: user_version records every step applied', () => {
        const last = Math.max(1000, ...MIGRATIONS.map(migration => migration.version));
        expect(db.pragma('user_version', { simple: true })).toBe(last);
    });

    it('no longer carries the legacy bestiary.count column', () => {
        expect(columnNames('bestiary')).not.toContain('count');

        const campaignId = campaignRepository.createCampaign('guild-bestiary-fresh', 'Fresh Bestiary');
        bestiaryRepository.upsertMonster(campaignId, 'Goblin', 'ALIVE', 'session-fresh');

        const monster = bestiaryRepository.findMonsterByName(campaignId, 'Goblin');
        expect(monster).toMatchObject({ name: 'Goblin', status: 'ALIVE', session_id: 'session-fresh' });
        expect(monster).not.toHaveProperty('count');
    });

    it('applica COLLATE NOCASE all\'unicità di artifacts e npc_dossier', () => {
        // Without NOCASE, "Corona di Spine" and "Corona di spine" would be two distinct
        // entities, and the AI would generate a new one at every change of case.
        for (const table of ['artifacts', 'npc_dossier']) {
            expect(ddlOf(table)).toMatch(/NOCASE/i);
        }
    });

    it('rejects an artifact name that differs only by case', () => {
        const campaignId = campaignRepository.createCampaign('guild-nocase', 'NOCASE Campaign');
        const insert = db.prepare('INSERT INTO artifacts (campaign_id, name, description) VALUES (?, ?, ?)');
        insert.run(campaignId, 'Corona di Spine', 'La prima');

        expect(() => insert.run(campaignId, 'corona di spine', 'La stessa, in minuscolo'))
            .toThrow(/UNIQUE/i);
    });

    it('protegge quests da stati e tipi non validi tramite trigger', () => {
        // SQLite does not allow adding a CHECK to an existing table:
        // these constraints live as BEFORE INSERT/UPDATE triggers.
        const campaignId = campaignRepository.createCampaign('guild-quests', 'Quest Campaign');
        const insert = db.prepare('INSERT INTO quests (campaign_id, title, status, type) VALUES (?, ?, ?, ?)');

        expect(() => insert.run(campaignId, 'Valida', 'OPEN', 'MAJOR')).not.toThrow();
        expect(() => insert.run(campaignId, 'Stato assurdo', 'BANANA', 'MAJOR')).toThrow(/invalid quest/i);
        expect(() => insert.run(campaignId, 'Tipo assurdo', 'OPEN', 'BANANA')).toThrow(/invalid quest/i);
    });

    it('non contiene alcuna tabella di fatturazione', () => {
        const tables = (db.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table'",
        ).all() as Array<{ name: string }>).map(r => r.name);

        for (const name of tables) {
            expect(name).not.toMatch(/credit|stripe|payment|billing/i);
        }
    });

    it('recovers the embedding model of already indexed campaigns', () => {
        // The migration case: the column is born empty on a database that
        // already has fragments. Leaving it that way would make the campaign look «not
        // pinned yet», and at the first indexing the resolver would pick
        // a different model, making the existing vectors invisible at a stroke.
        db.prepare('DELETE FROM knowledge_fragments').run();
        const campaignId = campaignRepository.createCampaign('gilda-backfill', 'Vecchia campagna');
        db.prepare('UPDATE campaigns SET embedding_model = NULL, embedding_dimension = NULL WHERE id = ?')
            .run(campaignId);
        db.prepare(`
            INSERT INTO knowledge_fragments (campaign_id, content, embedding, embedding_model, vector_dimension)
            VALUES (?, 'un ricordo', X'0000803F', 'nomic-embed-text', 768)
        `).run(campaignId);

        // A database from before the runner: user_version below 1000.

        db.pragma('user_version = 0');

        initDatabase();

        const campaign = db.prepare('SELECT embedding_model, embedding_dimension FROM campaigns WHERE id = ?')
            .get(campaignId) as { embedding_model: string; embedding_dimension: number };
        expect(campaign.embedding_model).toBe('nomic-embed-text');
        expect(campaign.embedding_dimension).toBe(768);
    });

    /**
     * The vector lived twice: as a BLOB and as the same numbers in text. The
     * text copy was 64 KB a row against the BLOB's 12 — half of the production
     * database — and the migration that drops it must never be the thing that
     * loses somebody's memory.
     */
    describe('dropping the redundant embedding_json', () => {
        it('is gone from a database built from the baseline, and stays gone', () => {
            expect(columnNames('knowledge_fragments')).not.toContain('embedding_json');
            // A database from before the runner: user_version below 1000.
            db.pragma('user_version = 0');
            initDatabase(); // idempotent: a second pass finds nothing to drop
            expect(columnNames('knowledge_fragments')).not.toContain('embedding_json');
        });

        it('refuses to drop it while a fragment has no usable BLOB', () => {
            // The one case where the text copy is the only vector there is. The
            // migration has to leave it alone and say so, because the way out is
            // recomputing the vector, not deleting the row.
            db.exec('ALTER TABLE knowledge_fragments ADD COLUMN embedding_json TEXT');
            db.prepare('DELETE FROM knowledge_fragments').run();
            const campaignId = campaignRepository.createCampaign('gilda-senza-blob', 'Campagna a metà');
            db.prepare(`
                INSERT INTO knowledge_fragments (campaign_id, content, embedding, embedding_json, embedding_model, vector_dimension)
                VALUES (?, 'un ricordo', NULL, '[0.1]', 'nomic-embed-text', 768)
            `).run(campaignId);

            // A database from before the runner: user_version below 1000.

            db.pragma('user_version = 0');

            initDatabase();
            expect(columnNames('knowledge_fragments')).toContain('embedding_json');

            // Once every fragment has its BLOB, the same migration goes through.
            db.prepare('UPDATE knowledge_fragments SET embedding = X\'0000803F\'').run();
            // A database from before the runner: user_version below 1000.
            db.pragma('user_version = 0');
            initDatabase();
            expect(columnNames('knowledge_fragments')).not.toContain('embedding_json');
        });
    });

    it('does not invent a model for a campaign that never indexed anything', () => {
        const campaignId = campaignRepository.createCampaign('gilda-vuota', 'Campagna nuova');
        // A database from before the runner: user_version below 1000.
        db.pragma('user_version = 0');
        initDatabase();

        const campaign = db.prepare('SELECT embedding_model FROM campaigns WHERE id = ?')
            .get(campaignId) as { embedding_model: string | null };
        // It stays free to choose at the first indexing, according to what
        // that table really has: its own hardware or its own key.
        expect(campaign.embedding_model).toBeNull();
    });
});
