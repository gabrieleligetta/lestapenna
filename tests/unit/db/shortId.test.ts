/**
 * shortId generation, per-campaign uniqueness and collision recovery.
 *
 * Covers the DB backstop added to guarantee `short_id` uniqueness: the
 * per-campaign unique expression index, the `dedupeShortIds` one-time repair,
 * and the `withShortIdRetry` race-recovery helper. See
 * `docs/SHORT-ID-UNIQUENESS.md` for the full rationale.
 */
import { db } from '../../../src/db/client';
import { createCampaign, deleteCampaign } from '../../../src/db';
import { generateShortId, withShortIdRetry } from '../../../src/db/utils/idGenerator';
import { dedupeShortIds } from '../../../src/db/maintenance/idAlignment';
import { questRepository } from '../../../src/db/repositories/QuestRepository';

const CHARSET = 'abcdefghjkmnpqrstuvwxyz23456789';

describe('shortId generation and uniqueness', () => {
    test('generateShortId returns 5 lowercase chars from the homoglyph-safe charset', () => {
        for (let i = 0; i < 200; i++) {
            const sid = generateShortId('npc_dossier');
            expect(sid).toHaveLength(5);
            expect(sid).toMatch(/^[a-z0-9]{5}$/);
            for (const c of sid) {
                expect(CHARSET).toContain(c);
            }
            // Homoglyph-prone chars never appear.
            expect(sid).not.toMatch(/[ilo01]/);
        }
    });

    test('the same short_id is allowed in two different campaigns', () => {
        const c1 = createCampaign('ShortId Cross C1', 'cross-g1');
        const c2 = createCampaign('ShortId Cross C2', 'cross-g2');
        try {
            const insert = db.prepare(
                'INSERT INTO npc_dossier (campaign_id, name, short_id) VALUES (?, ?, ?)'
            );
            // Same short_id, different campaigns, different names: both must succeed.
            insert.run(c1, 'Npc One', 'zzzzz');
            expect(() => insert.run(c2, 'Npc Two', 'zzzzz')).not.toThrow();
        } finally {
            deleteCampaign(c1);
            deleteCampaign(c2);
        }
    });

    test('a duplicate short_id within the same campaign is rejected by the DB', () => {
        const c = createCampaign('ShortId Dupe Same', 'dupe-g');
        try {
            const insert = db.prepare(
                'INSERT INTO npc_dossier (campaign_id, name, short_id) VALUES (?, ?, ?)'
            );
            insert.run(c, 'Npc Alpha', 'yyyyy');
            // Same campaign, same short_id, different name: the unique index must
            // reject it (the name UNIQUE does not fire — names differ).
            expect(() => insert.run(c, 'Npc Beta', 'yyyyy')).toThrow(/UNIQUE/i);
        } finally {
            deleteCampaign(c);
        }
    });
});

describe('dedupeShortIds', () => {
    test('repairs a per-campaign duplicate so the unique index can be recreated', () => {
        const c = createCampaign('ShortId Repair', 'repair-g');
        try {
            // Two real quests, each minted with its own short_id. Titles are
            // deliberately dissimilar so addQuest's fuzzy dedup does not merge them.
            questRepository.addQuest(c, 'Repair Alpha', 'sess-1', 'desc A');
            questRepository.addQuest(c, 'Repair Beta', 'sess-1', 'desc B');
            const rows = db.prepare(
                'SELECT id, title, short_id FROM quests WHERE campaign_id = ? ORDER BY id'
            ).all(c) as { id: number; title: string; short_id: string }[];
            expect(rows).toHaveLength(2);
            const [a, b] = rows;
            expect(a.short_id).not.toBe(b.short_id);

            // Simulate a pre-existing duplicate: drop the index and force B to
            // reuse A's short_id (the very state dedupeShortIds must repair).
            db.exec('DROP INDEX IF EXISTS idx_quests_short_campaign');
            db.prepare('UPDATE quests SET short_id = ? WHERE id = ?').run(a.short_id, b.id);
            const dupes = db.prepare(
                'SELECT COUNT(*) AS n FROM quests WHERE campaign_id = ? AND lower(short_id) = ?'
            ).get(c, a.short_id) as { n: number };
            expect(dupes.n).toBe(2);

            // Repair: the survivor (lower id, A) keeps its short_id; B is regenerated.
            dedupeShortIds();

            const after = db.prepare(
                'SELECT id, short_id FROM quests WHERE campaign_id = ? ORDER BY id'
            ).all(c) as { id: number; short_id: string }[];
            expect(after).toHaveLength(2);
            const [a2, b2] = after;
            expect(a2.short_id).toBe(a.short_id);       // survivor unchanged
            expect(b2.short_id).not.toBe(a.short_id);   // loser regenerated
            expect(b2.short_id).toHaveLength(5);

            // The unique index can now be recreated cleanly (proves no dupes remain).
            expect(() =>
                db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_quests_short_campaign ON quests (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`)
            ).not.toThrow();
        } finally {
            deleteCampaign(c);
        }
    });

    test('leaves entity_media/entity_profile attached to the survivor untouched', () => {
        // The survivor (oldest row, preferred by dedupeShortIds) keeps the
        // shared short_id — only the loser is regenerated — so a portrait or
        // appearance card keyed to it stays correctly attached with no repoint
        // needed. Repointing it onto the loser's fresh id would misattribute a
        // real record to the entity that only later collided with it.
        const c = createCampaign('ShortId Repair Media', 'repair-media-g');
        try {
            db.prepare(`INSERT INTO npc_dossier (campaign_id, name, short_id) VALUES (?, ?, ?)`)
                .run(c, 'Repair Npc A', 'aaaaa');
            db.exec('DROP INDEX IF EXISTS idx_npc_dossier_short_campaign');
            db.prepare(`INSERT INTO npc_dossier (campaign_id, name, short_id) VALUES (?, ?, ?)`)
                .run(c, 'Repair Npc B', 'aaaaa');

            const now = Date.now();
            db.prepare(`
                INSERT INTO entity_media (id, campaign_id, entity_type, entity_key, display_object_key, thumbnail_object_key, width, height, size_bytes, uploaded_by, created_at, updated_at)
                VALUES ('media-1', ?, 'npc', 'aaaaa', 'k', 'k', 1, 1, 1, 'tester', ?, ?)
            `).run(c, now, now);
            db.prepare(`
                INSERT INTO entity_profile (id, campaign_id, entity_type, entity_key, appearance_text, created_at, updated_at)
                VALUES ('profile-1', ?, 'npc', 'aaaaa', 'capelli bianchi', ?, ?)
            `).run(c, now, now);

            dedupeShortIds();

            const rows = db.prepare(
                `SELECT id, short_id FROM npc_dossier WHERE campaign_id = ? ORDER BY id`
            ).all(c) as { id: number; short_id: string }[];
            const [survivor, loser] = rows;
            expect(survivor.short_id).toBe('aaaaa');
            expect(loser.short_id).not.toBe('aaaaa');

            const media = db.prepare(`SELECT entity_key FROM entity_media WHERE id = 'media-1'`).get() as { entity_key: string };
            const profile = db.prepare(`SELECT entity_key FROM entity_profile WHERE id = 'profile-1'`).get() as { entity_key: string };
            expect(media.entity_key).toBe(survivor.short_id);
            expect(profile.entity_key).toBe(survivor.short_id);
        } finally {
            deleteCampaign(c);
        }
    });

    test('is a no-op when there are no duplicates', () => {
        const c = createCampaign('ShortId Noop', 'noop-g');
        try {
            questRepository.addQuest(c, 'Noop Quest', 'sess-1', 'desc');
            const before = db.prepare('SELECT short_id FROM quests WHERE campaign_id = ?').get(c) as { short_id: string };
            dedupeShortIds();
            const after = db.prepare('SELECT short_id FROM quests WHERE campaign_id = ?').get(c) as { short_id: string };
            expect(after.short_id).toBe(before.short_id);
        } finally {
            deleteCampaign(c);
        }
    });
});

describe('withShortIdRetry', () => {
    test('retries on SQLITE_CONSTRAINT_UNIQUE and returns the short_id that succeeded', () => {
        let calls = 0;
        let succeededSid = '';
        const sid = withShortIdRetry('npc_dossier', s => {
            calls++;
            if (calls < 3) {
                throw { code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'UNIQUE constraint failed' };
            }
            succeededSid = s;
        });
        expect(calls).toBe(3);
        expect(sid).toBe(succeededSid);
        expect(sid).toHaveLength(5);
    });

    test('rethrows once attempts are exhausted', () => {
        let calls = 0;
        expect(() =>
            withShortIdRetry(
                'npc_dossier',
                () => {
                    calls++;
                    throw { code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'UNIQUE constraint failed' };
                },
                2
            )
        ).toThrow();
        // 1 initial attempt + 2 retries.
        expect(calls).toBe(3);
    });

    test('does not retry non-unique errors', () => {
        let calls = 0;
        expect(() =>
            withShortIdRetry('npc_dossier', () => {
                calls++;
                throw { code: 'SQLITE_CONSTRAINT_NOTNULL', message: 'NOT NULL constraint failed' };
            })
        ).toThrow();
        expect(calls).toBe(1);
    });
});