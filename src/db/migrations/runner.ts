/**
 * Versioned migrations: the schema moves forward by numbered steps, each applied once.
 *
 * `PRAGMA user_version` records the last step applied. The numbering starts at 1000 because
 * an older migration system left its own counter in the same pragma (165 on the production
 * database, 194 on a development one): anything below 1000 is a database from before this
 * runner, and gets the baseline — which is idempotent, so it is safe on every one of them.
 *
 * Each step runs as one transaction with foreign keys off — the documented recipe for
 * rebuilding a table, and the pragma has no effect inside a transaction, so it is set before.
 * Before the COMMIT, `PRAGMA foreign_key_check` must come back empty: a step that would
 * leave a reference pointing nowhere is rolled back and the boot stops, instead of the
 * database carrying the damage silently. A consistent copy of the file is taken first
 * (`VACUUM INTO`), so there is always a way back that does not depend on the replica.
 */
import fs from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';

export interface Migration {
    version: number;
    name: string;
    up(db: Database.Database): void;
}

/** Below this, `user_version` belongs to the retired migration system. */
export const FIRST_VERSION = 1000;

function hasUserTables(db: Database.Database): boolean {
    return Boolean(db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
    ).get());
}

/** A consistent copy of the file before a step touches it. Not for tests, memory or empty files. */
function snapshot(db: Database.Database, migration: Migration): string | null {
    const file = db.name;
    if (process.env.NODE_ENV === 'test' || !file || file === ':memory:' || !hasUserTables(db)) return null;
    const dir = path.join(path.dirname(file), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    // One file per step, never overwritten: a failed step rolls back, so the database before
    // a retry is the one already saved, and a container restarting in a loop does not write a
    // fresh copy of the whole database on every attempt.
    const target = path.join(dir, `pre-migration-${migration.version}-${migration.name}.db`);
    if (!fs.existsSync(target)) db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    return target;
}

export function currentVersion(db: Database.Database): number {
    return Number(db.pragma('user_version', { simple: true })) || 0;
}

export function runMigrations(db: Database.Database, migrations: readonly Migration[]): number[] {
    const ordered = [...migrations].sort((a, b) => a.version - b.version);
    const applied: number[] = [];
    for (const migration of ordered) {
        const current = currentVersion(db);
        if (current >= FIRST_VERSION && current >= migration.version) continue;

        const backup = snapshot(db, migration);
        // console, like the rest of the boot: this runs while modules are still loading.
        console.log(`[DB] Migration ${migration.version} ${migration.name} (from ${current}, backup: ${backup ?? 'none'})`);

        db.pragma('foreign_keys = OFF');
        try {
            db.transaction(() => {
                migration.up(db);
                const broken = db.prepare('PRAGMA foreign_key_check').all() as Array<{ table: string; parent: string }>;
                if (broken.length > 0) {
                    const where = [...new Set(broken.map(row => `${row.table} -> ${row.parent}`))].join(', ');
                    throw new Error(`Migration ${migration.version} ${migration.name} leaves ${broken.length} broken references: ${where}`);
                }
                db.pragma(`user_version = ${migration.version}`);
            })();
        } finally {
            db.pragma('foreign_keys = ON');
        }
        applied.push(migration.version);
    }
    return applied;
}
