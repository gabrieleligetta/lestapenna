/**
 * Migration 1005: the comma-separated references on a fragment become rows, kept in step
 * with the list by triggers, and the empty legacy NPC list goes.
 */
import Database from 'better-sqlite3';
import { fragmentEntityLinks } from '../../../src/db/migrations/1005_fragment_entity_links';

function legacy(): Database.Database {
    const db = new Database(':memory:');
    db.exec(`
        CREATE TABLE npc_dossier (id INTEGER PRIMARY KEY, campaign_id INTEGER);
        CREATE TABLE characters (id INTEGER PRIMARY KEY, campaign_id INTEGER);
        CREATE TABLE location_atlas (id INTEGER PRIMARY KEY, campaign_id INTEGER);
        CREATE TABLE quests (id INTEGER PRIMARY KEY, campaign_id INTEGER);
        CREATE TABLE inventory (id INTEGER PRIMARY KEY, campaign_id INTEGER);
        CREATE TABLE bestiary (id INTEGER PRIMARY KEY, campaign_id INTEGER);
        CREATE TABLE factions (id INTEGER PRIMARY KEY, campaign_id INTEGER);
        CREATE TABLE artifacts (id INTEGER PRIMARY KEY, campaign_id INTEGER);
        CREATE TABLE knowledge_fragments (id INTEGER PRIMARY KEY, campaign_id INTEGER,
            associated_npc_ids TEXT, associated_entity_ids TEXT);
        INSERT INTO npc_dossier VALUES (59, 1), (60, 2);
        INSERT INTO location_atlas VALUES (12, 1);
        INSERT INTO knowledge_fragments VALUES
            (1, 1, NULL, 'npc:59, loc:12,npc:59'), (2, 1, NULL, 'npc:60,npc:999,garbage'), (3, 1, NULL, NULL);
    `);
    return db;
}

describe('migration 1005: fragment references as rows', () => {
    const db = legacy();
    beforeAll(() => {
        db.pragma('foreign_keys = OFF');
        db.transaction(() => fragmentEntityLinks.up(db))();
        db.pragma('foreign_keys = ON');
    });
    const links = (id: number) => db.prepare(
        'SELECT ref, npc_id, location_id FROM knowledge_fragment_entity WHERE fragment_id = ? ORDER BY ref',
    ).all(id);

    it('writes one row per well-formed reference, typed when the row exists in the campaign', () => {
        expect(links(1)).toEqual([
            { ref: 'loc:12', npc_id: null, location_id: 12 },
            { ref: 'npc:59', npc_id: 59, location_id: null },
        ]);
        // Another campaign's NPC and a deleted one keep their reference, without a key.
        expect(links(2)).toEqual([
            { ref: 'npc:60', npc_id: null, location_id: null },
            { ref: 'npc:999', npc_id: null, location_id: null },
        ]);
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(db.prepare("SELECT name FROM pragma_table_info('knowledge_fragments') WHERE name = 'associated_npc_ids'").get())
            .toBeUndefined();
    });

    it('follows the list on every write, and goes with its fragment', () => {
        db.prepare("UPDATE knowledge_fragments SET associated_entity_ids = 'loc:12' WHERE id = 1").run();
        db.prepare("INSERT INTO knowledge_fragments (id, campaign_id, associated_entity_ids) VALUES (4, 1, 'npc:59')").run();
        expect(links(1)).toEqual([{ ref: 'loc:12', npc_id: null, location_id: 12 }]);
        expect(links(4)).toEqual([{ ref: 'npc:59', npc_id: 59, location_id: null }]);

        db.prepare('DELETE FROM knowledge_fragments WHERE id = 4').run();
        expect(links(4)).toEqual([]);
    });

    it('keeps the reference when the entity goes, so a merge in progress still finds it', () => {
        db.prepare('DELETE FROM location_atlas WHERE id = 12').run();
        expect(links(1)).toEqual([{ ref: 'loc:12', npc_id: null, location_id: null }]);
    });
});
