/**
 * 1012 — a deletion that storage refused is remembered until it succeeds.
 *
 * Erasure used to drop the rows and only report the objects it could not reach. The second
 * attempt then found no rows, had nothing left to look for, and answered «done» over a file
 * that was still there. What has to go is now written here in the same transaction that
 * removes the rows, and leaves one line at a time as each object really goes.
 */
import type { Migration } from './runner';

export const pendingErasure: Migration = {
    version: 1012,
    name: 'pending_erasure',
    up(db) {
        db.exec(`CREATE TABLE IF NOT EXISTS pending_erasure (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            guild_id TEXT NOT NULL,
            scope TEXT NOT NULL,
            kind TEXT NOT NULL,
            target TEXT NOT NULL,
            payload TEXT,
            created_at INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_attempt_at INTEGER,
            last_error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_pending_erasure_scope ON pending_erasure (guild_id, scope);`);
    },
};
