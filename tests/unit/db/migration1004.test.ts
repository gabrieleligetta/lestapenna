/**
 * Migration 1004 on the key shapes measured in production: `entity_media` keyed on the row
 * id as text, the other subjects on the short id, affiliations on the integer row id.
 */
import Database from 'better-sqlite3';
import { polymorphicReferences } from '../../../src/db/migrations/1004_polymorphic_references';

function legacy(): Database.Database {
    const db = new Database(':memory:');
    db.exec(`
        CREATE TABLE campaigns (id INTEGER PRIMARY KEY);
        CREATE TABLE npc_dossier (id INTEGER PRIMARY KEY, campaign_id INTEGER, short_id TEXT);
        CREATE TABLE location_atlas (id INTEGER PRIMARY KEY, campaign_id INTEGER, short_id TEXT);
        CREATE TABLE characters (id INTEGER PRIMARY KEY, campaign_id INTEGER, short_id TEXT);
        CREATE TABLE artifacts (id INTEGER PRIMARY KEY, campaign_id INTEGER, short_id TEXT);
        CREATE TABLE bestiary (id INTEGER PRIMARY KEY, campaign_id INTEGER, short_id TEXT);
        CREATE TABLE factions (id INTEGER PRIMARY KEY, campaign_id INTEGER, short_id TEXT);
        CREATE TABLE entity_media (id TEXT PRIMARY KEY, campaign_id INTEGER, entity_type TEXT, entity_key TEXT);
        CREATE TABLE entity_profile (id TEXT PRIMARY KEY, campaign_id INTEGER, entity_type TEXT, entity_key TEXT);
        CREATE TABLE campaign_media (id TEXT PRIMARY KEY, campaign_id INTEGER);
        CREATE TABLE campaign_media_subject (media_id TEXT, entity_type TEXT, entity_key TEXT, name TEXT,
            PRIMARY KEY (media_id, entity_type, entity_key));
        CREATE TABLE faction_affiliations (id INTEGER PRIMARY KEY, faction_id INTEGER, entity_type TEXT, entity_id INTEGER);
        INSERT INTO campaigns VALUES (1), (2);
        INSERT INTO npc_dossier VALUES (7, 1, 'npc07'), (8, 2, 'npc07');
        INSERT INTO location_atlas VALUES (3, 1, 'loc03');
        INSERT INTO characters VALUES (4, 1, 'pc004');
        INSERT INTO factions VALUES (5, 1, 'fac05');
        INSERT INTO entity_media VALUES ('m1', 1, 'npc', '7'), ('m2', 1, 'location', '3'), ('m3', 1, 'npc', '99');
        INSERT INTO entity_profile VALUES ('p1', 2, 'npc', 'NPC07'), ('p2', 1, 'location', 'gone1');
        INSERT INTO campaign_media VALUES ('c1', 1);
        INSERT INTO campaign_media_subject VALUES ('c1', 'faction', 'fac05', 'Reduci'), ('c1', 'character', 'pc004', 'Kanuii');
        INSERT INTO faction_affiliations VALUES (1, 5, 'pc', 4), (2, 5, 'location', 3);
    `);
    return db;
}

describe('migration 1004: polymorphic references are real ones', () => {
    const db = legacy();
    const migrate = () => {
        db.pragma('foreign_keys = OFF');
        db.transaction(() => polymorphicReferences.up(db))();
        db.pragma('foreign_keys = ON');
    };
    beforeAll(migrate);

    it('resolves each key shape within its own campaign', () => {
        expect(db.prepare('SELECT npc_id, location_id FROM entity_media ORDER BY id').all()).toEqual([
            { npc_id: 7, location_id: null }, { npc_id: null, location_id: 3 }, { npc_id: null, location_id: null },
        ]);
        expect(db.prepare('SELECT npc_id, location_id FROM entity_profile ORDER BY id').all()).toEqual([
            { npc_id: 8, location_id: null }, { npc_id: null, location_id: null },
        ]);
        expect(db.prepare('SELECT faction_id, character_id FROM campaign_media_subject ORDER BY entity_type').all()).toEqual([
            { faction_id: null, character_id: 4 }, { faction_id: 5, character_id: null },
        ]);
        expect(db.prepare('SELECT character_id, location_id FROM faction_affiliations ORDER BY id').all()).toEqual([
            { character_id: 4, location_id: null }, { character_id: null, location_id: 3 },
        ]);
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    it('lets a deleted entity leave the picture behind rather than take it along', () => {
        db.prepare('DELETE FROM location_atlas WHERE id = 3').run();
        expect(db.prepare("SELECT entity_key, location_id FROM entity_media WHERE id = 'm2'").get())
            .toEqual({ entity_key: '3', location_id: null });
    });

    it('follows a repointed key, and refuses two subjects in one row', () => {
        db.prepare("UPDATE faction_affiliations SET entity_type = 'npc', entity_id = 7 WHERE id = 2").run();
        expect(db.prepare('SELECT npc_id, location_id FROM faction_affiliations WHERE id = 2').get())
            .toEqual({ npc_id: 7, location_id: null });
        expect(() => db.prepare('UPDATE faction_affiliations SET character_id = 4 WHERE id = 2').run()).toThrow(/CHECK/);
    });

    it('changes nothing when it runs again', () => {
        const before = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'entity_media'").pluck().get();
        migrate();
        expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'entity_media'").pluck().get()).toBe(before);
    });
});
