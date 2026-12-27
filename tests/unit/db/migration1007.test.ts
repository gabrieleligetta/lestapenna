/**
 * Migration 1007: dead tables go, and `tenants` keeps what is still read from it.
 */
import Database from 'better-sqlite3';
import { dropDeadTables } from '../../../src/db/migrations/1007_drop_dead_tables';

describe('migration 1007: dead tables', () => {
    const db = new Database(':memory:');
    beforeAll(() => {
        db.exec(`
            CREATE TABLE chat_history (id INTEGER PRIMARY KEY, content TEXT);
            CREATE TABLE pending_merges (message_id TEXT PRIMARY KEY);
            CREATE TABLE tenants (guild_id TEXT PRIMARY KEY, plan TEXT DEFAULT 'free', status TEXT DEFAULT 'active',
                created_at INTEGER, stripe_customer_id TEXT, admin_discord_id TEXT, session_credits INTEGER DEFAULT 0,
                recording_notice_at INTEGER);
            CREATE INDEX idx_tenants_status ON tenants (status);
            INSERT INTO chat_history VALUES (1, 'old');
            INSERT INTO tenants (guild_id, admin_discord_id, recording_notice_at) VALUES ('g1', 'owner', 1786616081209);
        `);
        db.transaction(() => dropDeadTables.up(db))();
    });

    it('drops the tables nothing writes', () => {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
        expect(tables).not.toContain('chat_history');
        expect(tables).not.toContain('pending_merges');
    });

    it('keeps the guild record and when its recording notice was shown, without the billing columns', () => {
        expect(db.prepare('SELECT * FROM tenants').all()).toEqual([
            { guild_id: 'g1', created_at: null, admin_discord_id: 'owner', recording_notice_at: 1786616081209 },
        ]);
    });
});
