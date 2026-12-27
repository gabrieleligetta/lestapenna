/**
 * Migration 1003 on the shapes measured in production: holders that name another entity —
 * an NPC's last place, an artifact's owner and place, the campaign's current place, a
 * fragment's place — gain the id, backfilled and kept by triggers.
 */
import Database from 'better-sqlite3';
import { holderReferences } from '../../../src/db/migrations/1003_holder_references';
import { addForeignKeys } from '../../../src/db/migrations/helpers';

function legacy(): Database.Database {
    const db = new Database(':memory:');
    db.exec(`
        CREATE TABLE campaigns (id INTEGER PRIMARY KEY, current_macro_location TEXT, current_micro_location TEXT);
        CREATE TABLE sessions (session_id TEXT PRIMARY KEY);
        CREATE TABLE location_atlas (id INTEGER PRIMARY KEY, campaign_id INTEGER, macro_location TEXT, micro_location TEXT, short_id TEXT);
        CREATE TABLE npc_dossier (id INTEGER PRIMARY KEY, campaign_id INTEGER, name TEXT, last_seen_location TEXT, short_id TEXT);
        CREATE TABLE characters (id INTEGER PRIMARY KEY, campaign_id INTEGER, character_name TEXT);
        CREATE TABLE factions (id INTEGER PRIMARY KEY, campaign_id INTEGER, name TEXT, leader_npc_id INTEGER, headquarters_location_id INTEGER);
        CREATE TABLE artifacts (id INTEGER PRIMARY KEY, campaign_id INTEGER, name TEXT, owner_type TEXT,
            owner_id INTEGER, -- never written
            owner_name TEXT, location_macro TEXT, location_micro TEXT, faction_id INTEGER);
        CREATE TABLE knowledge_fragments (id INTEGER PRIMARY KEY, campaign_id INTEGER, session_id TEXT,
            macro_location TEXT, micro_location TEXT);
        INSERT INTO campaigns VALUES (1, 'Caelum', 'Ateneo');
        INSERT INTO sessions VALUES ('s1');
        INSERT INTO location_atlas VALUES (1, 1, 'Caelum', 'Ateneo', 'sqa87'), (2, 1, 'Bellum', 'Bastiglia', 'bst01'),
            (3, 1, 'Dominio di Ogma', 'Pensatoio di Ogma', 'pns01');
        INSERT INTO npc_dossier VALUES (1, 1, 'Remì', 'caelum - ateneo', 'n1'), (2, 1, 'Marcell', 'Caelum - Ateneo [sqa87]', 'n2'),
            (3, 1, 'Bartolomeo', 'Caelum - Locanda di Bartolomeo', 'n3');
        INSERT INTO characters VALUES (1, 1, 'Kanuii');
        INSERT INTO factions VALUES (5, 1, 'Reduci', 1, 99);
        INSERT INTO artifacts VALUES
            (1, 1, 'Corona', 'NPC', NULL, 'Remì', 'Caelum', 'Ateneo', 5),
            (2, 1, 'Spada', 'PC', NULL, 'kanuii', 'Bellum', 'Bastiglia', 77),
            (3, 1, 'Sfera', 'LOCATION', NULL, 'Pensatoio di Ogma', 'Dominio di Ogma', 'Pensatoio di Ogma', NULL),
            (4, 1, 'Scudo', 'LOCATION', NULL, 'Sala del Trono', 'Bellum', 'Bastiglia', NULL),
            (5, 1, 'Anello', 'FACTION', NULL, 'Reduci', NULL, NULL, NULL);
        INSERT INTO knowledge_fragments VALUES (1, 1, 's1', 'Caelum', 'Ateneo'), (2, 1, NULL, NULL, NULL);
    `);
    return db;
}

describe('migration 1003: holders reference what they name', () => {
    const db = legacy();
    beforeAll(() => {
        db.pragma('foreign_keys = OFF');
        db.transaction(() => holderReferences.up(db))();
        db.pragma('foreign_keys = ON');
    });

    it('leaves no broken reference', () => {
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    it('fills the last place of an NPC by its spelled name or the short id beside it, never a guess', () => {
        expect(db.prepare('SELECT last_seen_location_id FROM npc_dossier ORDER BY id').pluck().all()).toEqual([1, 1, null]);
    });

    it('resolves the owner into exactly one typed column, and the place the artifact is in', () => {
        expect(db.prepare(`SELECT owner_npc_id n, owner_character_id c, owner_faction_id f, owner_location_id l, location_id p, faction_id
            FROM artifacts ORDER BY id`).all()).toEqual([
            { n: 1, c: null, f: null, l: null, p: 1, faction_id: 5 },
            { n: null, c: 1, f: null, l: null, p: 2, faction_id: null },
            { n: null, c: null, f: null, l: 3, p: 3, faction_id: null },
            { n: null, c: null, f: null, l: null, p: 2, faction_id: null },
            { n: null, c: null, f: 5, l: null, p: null, faction_id: null },
        ]);
        expect(db.prepare("SELECT name FROM pragma_table_info('artifacts') WHERE name = 'owner_id'").get()).toBeUndefined();
    });

    it('fills the campaign and fragment places, and clears a dangling headquarters', () => {
        expect(db.prepare('SELECT current_location_id FROM campaigns').pluck().get()).toBe(1);
        expect(db.prepare('SELECT location_id FROM knowledge_fragments ORDER BY id').pluck().all()).toEqual([1, null]);
        expect(db.prepare('SELECT headquarters_location_id FROM factions').pluck().get()).toBeNull();
    });

    it('keeps resolving on every later write, whoever the writer is', () => {
        db.prepare("UPDATE npc_dossier SET last_seen_location = 'Bellum - Bastiglia' WHERE id = 3").run();
        db.prepare("UPDATE artifacts SET owner_type = 'NPC', owner_name = 'Marcell' WHERE id = 2").run();
        db.prepare("INSERT INTO knowledge_fragments (campaign_id, macro_location, micro_location) VALUES (1, 'bellum', 'BASTIGLIA')").run();
        db.prepare("UPDATE campaigns SET current_macro_location = 'Dominio di Ogma', current_micro_location = 'Pensatoio di Ogma'").run();

        expect(db.prepare('SELECT last_seen_location_id FROM npc_dossier WHERE id = 3').pluck().get()).toBe(2);
        expect(db.prepare('SELECT owner_npc_id, owner_character_id FROM artifacts WHERE id = 2').get())
            .toEqual({ owner_npc_id: 2, owner_character_id: null });
        expect(db.prepare('SELECT location_id FROM knowledge_fragments ORDER BY id DESC LIMIT 1').pluck().get()).toBe(2);
        expect(db.prepare('SELECT current_location_id FROM campaigns').pluck().get()).toBe(3);
    });

    it('refuses two owners at once', () => {
        expect(() => db.prepare('UPDATE artifacts SET owner_faction_id = 5 WHERE id = 1').run()).toThrow(/CHECK/);
    });

    it('can still rebuild a table that a trigger elsewhere names', () => {
        db.pragma('foreign_keys = OFF');
        db.transaction(() => addForeignKeys(db, 'npc_dossier', [], { checks: ['length(name) > 0'] }))();
        db.pragma('foreign_keys = ON');
        db.prepare("INSERT INTO artifacts (id, campaign_id, name, owner_type, owner_name) VALUES (6, 1, 'Elmo', 'NPC', 'Remì')").run();
        expect(db.prepare('SELECT owner_npc_id FROM artifacts WHERE id = 6').pluck().get()).toBe(1);
    });
});
