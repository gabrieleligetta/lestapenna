/**
 * 1001 — a session id column holds session ids, and nothing else.
 *
 * Measured on production before this step:
 *  - `knowledge_fragments.session_id` carried the card kind on 215 of 728 rows
 *    (`INVENTORY_UPDATE`, `DOSSIER_UPDATE`… and `MANUAL_ENTRY`): it moves to `card_kind`;
 *  - `ai_usage_log.session_id` carried the key of the run that spent the money on 158 rows
 *    (`ASK`, `ASK:<conversation>`, `AIJOB:<job>`, `IMAGE:…`, `APPEARANCE:…`): every row now
 *    keeps that key in `run_id`, and `session_id` is set only when it is a session;
 *  - `character_history` held one `MANUAL_UPDATE`, `quest_history` three empty strings, and
 *    `location_atlas.last_updated_session_id` the literal `SESSION_UPDATE`: they become NULL.
 *
 * Only then can those columns reference `sessions` (migration 1002).
 */
import type { Migration } from './runner';
import { CARD_KINDS } from '../cardKinds';
import { addColumn, rebuildTable } from './helpers';

const NOT_A_SESSION = (column: string) =>
    `${column} IS NOT NULL AND ${column} NOT IN (SELECT session_id FROM sessions)`;

export const splitOverloadedSessionIds: Migration = {
    version: 1001,
    name: 'split_overloaded_session_ids',
    up(db) {
        addColumn(db, 'knowledge_fragments', 'card_kind', 'TEXT');
        const kinds = CARD_KINDS.map((kind) => `'${kind}'`).join(', ');
        db.exec(`UPDATE knowledge_fragments SET card_kind = session_id, session_id = NULL WHERE session_id IN (${kinds})`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_knowledge_card ON knowledge_fragments (campaign_id, card_kind)');

        // The staging outbox writes into knowledge_fragments at the flush: same split. Its
        // target column was NOT NULL, so the table is rebuilt rather than updated in place.
        rebuildTable(db, 'rag_sync_staging', `
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            campaign_id INTEGER NOT NULL,
            pipeline_session_id TEXT NOT NULL,
            target_session_id TEXT,
            target_card_kind TEXT,
            source_key TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('session', 'snapshot')),
            content TEXT NOT NULL,
            replace_header TEXT,
            start_timestamp INTEGER NOT NULL,
            macro_location TEXT,
            micro_location TEXT,
            associated_npcs TEXT NOT NULL DEFAULT '[]',
            associated_entity_ids TEXT NOT NULL DEFAULT '[]',
            created_at INTEGER NOT NULL,
            embedding BLOB,
            embedding_model TEXT,
            UNIQUE(pipeline_session_id, source_key),
            CHECK (target_session_id IS NOT NULL OR target_card_kind IS NOT NULL),
            FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE`, {
            fill: {
                target_session_id: `CASE WHEN target_session_id IN (${kinds}) THEN NULL ELSE target_session_id END`,
                target_card_kind: `CASE WHEN target_session_id IN (${kinds}) THEN target_session_id END`,
            },
        });

        rebuildTable(db, 'ai_usage_log', `
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL,
            session_id TEXT,
            guild_id TEXT,
            campaign_id INTEGER,
            phase TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cached_input_tokens INTEGER NOT NULL DEFAULT 0,
            input_price_per_million REAL,
            output_price_per_million REAL,
            cached_input_price_per_million REAL,
            cost_usd REAL NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            cost_eur REAL,
            usd_per_eur REAL,
            exchange_rate_source TEXT,
            exchange_rate_date TEXT,
            exchange_rate_fetched_at INTEGER,
            pricing_source TEXT`, {
            fill: {
                run_id: 'session_id',
                session_id: 'CASE WHEN session_id IN (SELECT session_id FROM sessions) THEN session_id END',
            },
            after: ['CREATE INDEX IF NOT EXISTS idx_ai_usage_log_run ON ai_usage_log (run_id)'],
        });

        db.exec(`UPDATE character_history SET session_id = NULL WHERE ${NOT_A_SESSION('session_id')}`);
        db.exec(`UPDATE quest_history SET session_id = NULL WHERE session_id = ''`);
        db.exec(`UPDATE location_atlas SET last_updated_session_id = NULL WHERE ${NOT_A_SESSION('last_updated_session_id')}`);
    },
};
