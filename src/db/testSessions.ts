/**
 * Tests only: a session a row refers to exists, as it always does in production.
 *
 * Since migration 1002 every `session_id` references `sessions`. The pipeline creates the
 * session before anything is written against it, but hundreds of tests write an event for
 * `'s1'` or `'session-x'` without creating it first. Rather than making each of them do so,
 * a temporary trigger per referencing column inserts the missing session row — derived from
 * the declared foreign keys, so a column that gains one later is covered without a change
 * here. TEMP triggers live on the test connection only and never reach a database file.
 *
 * NOT EXISTS rather than OR IGNORE: an upsert firing the trigger imposes its own conflict
 * policy on the statements inside it, and OR IGNORE then raises.
 */
import { db } from './client';

export function installTestSessionAutofill(): void {
    if (process.env.NODE_ENV !== 'test') return;
    const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'knowledge_fts%'",
    ).all() as Array<{ name: string }>;
    for (const { name: table } of tables) {
        const keys = db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table: string; from: string }>;
        for (const key of keys.filter((k) => k.table === 'sessions')) {
            for (const event of ['INSERT', `UPDATE OF ${key.from}`]) {
                const trigger = `test_autofill_${table}_${key.from}_${event.startsWith('INSERT') ? 'ins' : 'upd'}`;
                db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${trigger}
                    BEFORE ${event} ON main.${table}
                    WHEN NEW.${key.from} IS NOT NULL
                    BEGIN
                        INSERT INTO sessions (session_id) SELECT NEW.${key.from}
                         WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE session_id = NEW.${key.from});
                    END`);
            }
        }
    }
}
