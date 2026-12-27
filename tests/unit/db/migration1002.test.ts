/**
 * Migration 1002 on the legacy shapes: histories with an unbacked `entity_id`, place and
 * character histories keyed on names only, and references to rows that no longer exist.
 */
import Database from 'better-sqlite3';
import { historyReferences } from '../../../src/db/migrations/1002_history_references';

function legacy(): Database.Database {
    const db = new Database(':memory:');
    db.exec(`
        CREATE TABLE sessions (session_id TEXT PRIMARY KEY);
        CREATE TABLE npc_dossier (id INTEGER PRIMARY KEY, name TEXT);
        CREATE TABLE npc_history (id INTEGER PRIMARY KEY, entity_id INTEGER, session_id TEXT, -- trailing comment
            description TEXT);
        CREATE INDEX idx_npc_history_entity ON npc_history (entity_id);
        CREATE TABLE location_atlas (id INTEGER PRIMARY KEY, campaign_id INTEGER, macro_location TEXT, micro_location TEXT);
        CREATE TABLE atlas_history (id INTEGER PRIMARY KEY, campaign_id INTEGER, macro_location TEXT,
            micro_location TEXT, session_id TEXT);
        CREATE TABLE characters (id INTEGER PRIMARY KEY, campaign_id INTEGER, character_name TEXT);
        CREATE TABLE character_history (id INTEGER PRIMARY KEY, campaign_id INTEGER, character_name TEXT, session_id TEXT);
        CREATE TABLE world_history (id INTEGER PRIMARY KEY, session_id TEXT);
        INSERT INTO sessions VALUES ('s1');
        INSERT INTO npc_dossier VALUES (1, 'Mira');
        INSERT INTO npc_history VALUES (1, 1, 's1', 'kept'), (2, 99, 'gone', 'dangling');
        INSERT INTO location_atlas VALUES (7, 1, 'Caelum', 'Ateneo');
        INSERT INTO atlas_history VALUES (1, 1, 'caelum', 'ATENEO', 's1'), (2, 1, 'Caelum', 'Nowhere', NULL), (3, 2, 'Caelum', 'Ateneo', NULL);
        INSERT INTO characters VALUES (1, 1, 'Ser Aldo'), (2, 1, 'Twin'), (3, 1, 'twin');
        INSERT INTO character_history VALUES (1, 1, 'ser aldo', 's1'), (2, 1, 'Twin', NULL), (3, 1, 'Ghost', NULL);
        INSERT INTO world_history VALUES (1, 's1'), (2, 'gone');
    `);
    return db;
}

describe('migration 1002: histories reference their entity and session by key', () => {
    const db = legacy();
    beforeAll(() => db.transaction(() => historyReferences.up(db))());

    it('declares the foreign keys and leaves no broken reference', () => {
        const keys = db.prepare('PRAGMA foreign_key_list(npc_history)').all() as Array<{ from: string; table: string; on_delete: string }>;
        expect(keys.map((k) => [k.from, k.table, k.on_delete]).sort()).toEqual([
            ['entity_id', 'npc_dossier', 'SET NULL'],
            ['session_id', 'sessions', 'SET NULL'],
        ]);
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    it('clears dangling references instead of keeping them, and keeps the row', () => {
        expect(db.prepare('SELECT entity_id, session_id, description FROM npc_history ORDER BY id').all()).toEqual([
            { entity_id: 1, session_id: 's1', description: 'kept' },
            { entity_id: null, session_id: null, description: 'dangling' },
        ]);
        expect(db.prepare('SELECT session_id FROM world_history ORDER BY id').pluck().all()).toEqual(['s1', null]);
        expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_npc_history_entity'").get()).toBeTruthy();
    });

    it('fills place ids by exact case-insensitive name within the campaign only', () => {
        expect(db.prepare('SELECT location_id FROM atlas_history ORDER BY id').pluck().all()).toEqual([7, null, null]);
    });

    it('fills a character id only when the name is unambiguous', () => {
        expect(db.prepare('SELECT character_id FROM character_history ORDER BY id').pluck().all()).toEqual([1, null, null]);
    });
});
