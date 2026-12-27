/**
 * 1007 — tables nothing writes any more go, after their rows are written out.
 *
 * Measured on production before this step:
 *  - `chat_history`, 20 rows: the bot's old per-channel chat, written by nothing since the
 *    Bard's conversations moved to `ask_conversations` / `ask_messages`;
 *  - `pending_merges`, `payments`, `ask_usage_daily`: empty, left from the SaaS era and
 *    from merges confirmed on Discord.
 *
 * Their rows go to `backups/dropped-tables-1007-<ts>.json` beside the database first, so
 * dropping them loses nothing that cannot be read back.
 *
 * `tenants` stays: it is not dead. It records when a guild was first shown the recording
 * notice (`recording_notice_at`), which decides whether the next one is the full consent
 * text, and guild join registers the guild there. Only its SaaS columns go — plan, quotas,
 * Stripe ids, credits — which nothing has read since billing was removed.
 */
import fs from 'fs';
import path from 'path';
import type { Migration } from './runner';
import { columnsOf, rebuildTable, tableExists } from './helpers';

const DEAD = ['chat_history', 'pending_merges', 'payments', 'ask_usage_daily'];

export const dropDeadTables: Migration = {
    version: 1007,
    name: 'drop_dead_tables',
    up(db) {
        const present = DEAD.filter((table) => tableExists(db, table));
        const rows = Object.fromEntries(present.map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]));
        const file = db.name;
        if (present.some((table) => rows[table].length > 0) && file && file !== ':memory:' && process.env.NODE_ENV !== 'test') {
            const dir = path.join(path.dirname(file), 'backups');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, `dropped-tables-1007-${Date.now()}.json`), JSON.stringify(rows, null, 2));
        }
        for (const table of present) db.exec(`DROP TABLE ${table}`);

        if (tableExists(db, 'tenants') && columnsOf(db, 'tenants').includes('plan')) {
            rebuildTable(db, 'tenants', `
                guild_id TEXT PRIMARY KEY,
                created_at INTEGER,
                admin_discord_id TEXT,
                recording_notice_at INTEGER`, { dropObjects: ['idx_tenants_status'] });
        }
    },
};
