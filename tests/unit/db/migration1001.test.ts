/**
 * Migration 1001 on the shapes and values measured in production: card kinds written into
 * `knowledge_fragments.session_id`, run keys into `ai_usage_log.session_id`, and the stray
 * `MANUAL_UPDATE`, `''` and `SESSION_UPDATE` where a session id belongs.
 */
import Database from 'better-sqlite3';
import { splitOverloadedSessionIds } from '../../../src/db/migrations/1001_split_overloaded_session_ids';

function legacy(): Database.Database {
    const db = new Database(':memory:');
    db.exec(`
        CREATE TABLE campaigns (id INTEGER PRIMARY KEY);
        CREATE TABLE sessions (session_id TEXT PRIMARY KEY);
        CREATE TABLE knowledge_fragments (id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL,
            session_id TEXT, content TEXT NOT NULL);
        CREATE TABLE rag_sync_staging (id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL,
            pipeline_session_id TEXT NOT NULL, target_session_id TEXT NOT NULL, source_key TEXT NOT NULL,
            kind TEXT NOT NULL, content TEXT NOT NULL, replace_header TEXT, start_timestamp INTEGER NOT NULL,
            macro_location TEXT, micro_location TEXT, associated_npcs TEXT NOT NULL DEFAULT '[]',
            associated_entity_ids TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, embedding BLOB,
            embedding_model TEXT, UNIQUE(pipeline_session_id, source_key));
        CREATE TABLE ai_usage_log (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, guild_id TEXT,
            campaign_id INTEGER, phase TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
            input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
            cached_input_tokens INTEGER NOT NULL DEFAULT 0, input_price_per_million REAL,
            output_price_per_million REAL, cached_input_price_per_million REAL, cost_usd REAL NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL, cost_eur REAL, usd_per_eur REAL, exchange_rate_source TEXT,
            exchange_rate_date TEXT, exchange_rate_fetched_at INTEGER, pricing_source TEXT);
        CREATE INDEX idx_ai_usage_log_session ON ai_usage_log (session_id);
        CREATE TABLE character_history (id INTEGER PRIMARY KEY, session_id TEXT);
        CREATE TABLE quest_history (id INTEGER PRIMARY KEY, session_id TEXT);
        CREATE TABLE location_atlas (id INTEGER PRIMARY KEY, last_updated_session_id TEXT);
        INSERT INTO campaigns VALUES (1);
        INSERT INTO sessions VALUES ('s-real');
        INSERT INTO knowledge_fragments (campaign_id, session_id, content) VALUES
            (1, 'DOSSIER_UPDATE', '[[OFFICIAL RECORD: X]]'), (1, 'MANUAL_ENTRY', 'event'), (1, 's-real', 'chunk');
        INSERT INTO rag_sync_staging (campaign_id, pipeline_session_id, target_session_id, source_key, kind, content, start_timestamp, created_at)
            VALUES (1, 's-real', 'ATLAS_UPDATE', 'k1', 'snapshot', 'card', 0, 0), (1, 's-real', 's-real', 'k2', 'session', 'chunk', 0, 0);
        INSERT INTO ai_usage_log (session_id, phase, provider, model, created_at) VALUES
            ('s-real', 'analyst', 'gemini', 'm', 1), ('AIJOB:abc', 'image', 'gemini', 'm', 2), ('ASK', 'ask', 'gemini', 'm', 3);
        INSERT INTO character_history VALUES (1, 'MANUAL_UPDATE'), (2, 's-real');
        INSERT INTO quest_history VALUES (1, ''), (2, 's-real');
        INSERT INTO location_atlas VALUES (1, 'SESSION_UPDATE'), (2, 's-real');
    `);
    return db;
}

describe('migration 1001: session id columns hold sessions only', () => {
    const db = legacy();
    beforeAll(() => db.transaction(() => splitOverloadedSessionIds.up(db))());

    it('moves card kinds out of knowledge_fragments.session_id', () => {
        expect(db.prepare('SELECT session_id, card_kind FROM knowledge_fragments ORDER BY id').all()).toEqual([
            { session_id: null, card_kind: 'DOSSIER_UPDATE' },
            { session_id: null, card_kind: 'MANUAL_ENTRY' },
            { session_id: 's-real', card_kind: null },
        ]);
    });

    it('does the same in the staging outbox, which used to require a target session', () => {
        expect(db.prepare('SELECT target_session_id, target_card_kind FROM rag_sync_staging ORDER BY id').all()).toEqual([
            { target_session_id: null, target_card_kind: 'ATLAS_UPDATE' },
            { target_session_id: 's-real', target_card_kind: null },
        ]);
    });

    it('keeps every usage row under its run, and the session only when it is one', () => {
        expect(db.prepare('SELECT run_id, session_id FROM ai_usage_log ORDER BY id').all()).toEqual([
            { run_id: 's-real', session_id: 's-real' },
            { run_id: 'AIJOB:abc', session_id: null },
            { run_id: 'ASK', session_id: null },
        ]);
    });

    it('clears the stray values that are no session at all', () => {
        expect(db.prepare('SELECT session_id FROM character_history ORDER BY id').pluck().all()).toEqual([null, 's-real']);
        expect(db.prepare('SELECT session_id FROM quest_history ORDER BY id').pluck().all()).toEqual([null, 's-real']);
        expect(db.prepare('SELECT last_updated_session_id FROM location_atlas ORDER BY id').pluck().all()).toEqual([null, 's-real']);
    });
});
