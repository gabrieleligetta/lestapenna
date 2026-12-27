/**
 * Migration 1006: what happens to a session's rows when the session goes.
 */
import Database from 'better-sqlite3';
import { sessionAndCampaignReferences } from '../../../src/db/migrations/1006_session_and_campaign_references';

describe('migration 1006: session references', () => {
    const db = new Database(':memory:');
    beforeAll(() => {
        db.exec(`
            CREATE TABLE campaigns (id INTEGER PRIMARY KEY);
            CREATE TABLE sessions (session_id TEXT PRIMARY KEY);
            CREATE TABLE recordings (id INTEGER PRIMARY KEY, session_id TEXT);
            CREATE TABLE hallucination_label (filename TEXT PRIMARY KEY, session_id TEXT);
            CREATE TABLE npc_dossier (id INTEGER PRIMARY KEY, first_session_id TEXT, last_updated_session_id TEXT);
            INSERT INTO sessions VALUES ('s1'), ('s2');
            INSERT INTO recordings VALUES (1, 's1');
            INSERT INTO hallucination_label VALUES ('f.ogg', 's2');
            INSERT INTO npc_dossier VALUES (1, 's2', 'gone');
        `);
        db.pragma('foreign_keys = OFF');
        db.transaction(() => sessionAndCampaignReferences.up(db))();
        db.pragma('foreign_keys = ON');
    });

    it('clears a dangling metadata reference and leaves no broken one', () => {
        expect(db.prepare('SELECT last_updated_session_id FROM npc_dossier').pluck().get()).toBeNull();
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    it('refuses to delete a session that still has audio', () => {
        expect(() => db.prepare("DELETE FROM sessions WHERE session_id = 's1'").run()).toThrow(/FOREIGN KEY/);
    });

    it('takes the transcribed labels along, and leaves the entity with its history cleared', () => {
        db.prepare("DELETE FROM sessions WHERE session_id = 's2'").run();
        expect(db.prepare('SELECT COUNT(*) FROM hallucination_label').pluck().get()).toBe(0);
        expect(db.prepare('SELECT first_session_id FROM npc_dossier').pluck().get()).toBeNull();
    });
});
