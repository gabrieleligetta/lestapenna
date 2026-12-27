/**
 * The pieces every normalization step is built from.
 *
 * SQLite cannot add a foreign key to an existing column, nor drop a NOT NULL: the table has
 * to be rebuilt — new table, copy, drop, rename, then its indexes and triggers again. That is
 * the documented twelve-step recipe, written once here so each migration only says what the
 * table becomes and how each column is filled.
 */
import type Database from 'better-sqlite3';

export function columnsOf(db: Database.Database, table: string): string[] {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

export function tableExists(db: Database.Database, table: string): boolean {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

const quote = (name: string) => `"${name}"`;

export interface RebuildOptions {
    /** SQL expression (over the old table) for a column, when it is not copied as is. */
    fill?: Record<string, string>;
    /** Index or trigger names of the old table that must not be recreated. */
    dropObjects?: string[];
    /** Extra statements once the table is in place: new indexes, typically. */
    after?: string[];
}

/**
 * Rebuilds `table` with the column definitions given, keeping every row.
 *
 * Columns the new table shares with the old are copied; those named in `fill` are computed;
 * the rest take their default. Indexes and triggers of the old table are recreated from their
 * own DDL, so nothing has to be repeated here — except the ones on a column that is gone,
 * which `dropObjects` names. Must run with foreign keys off (the migration runner sees to it).
 */
export function rebuildTable(
    db: Database.Database,
    table: string,
    definition: string,
    options: RebuildOptions = {},
): void {
    if (!tableExists(db, table)) return;
    const drop = new Set(options.dropObjects ?? []);
    const objects = (db.prepare(
        "SELECT name, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL",
    ).all(table) as Array<{ name: string; sql: string }>).filter((object) => !drop.has(object.name));

    const temp = `${table}__rebuild`;
    db.exec(`DROP TABLE IF EXISTS ${temp}`);
    db.exec(`CREATE TABLE ${temp} (${definition})`);
    const old = new Set(columnsOf(db, table));
    const fill = options.fill ?? {};
    const copied = columnsOf(db, temp).filter((column) => fill[column] !== undefined || old.has(column));
    db.exec(
        `INSERT INTO ${temp} (${copied.map(quote).join(', ')}) `
        + `SELECT ${copied.map((column) => fill[column] ?? quote(column)).join(', ')} FROM ${table}`,
    );
    db.exec(`DROP TABLE ${table}`);
    // Legacy rename: the modern one re-parses every trigger in the schema, and a trigger on
    // another table naming this one fails to parse in the instant the table is missing.
    db.pragma('legacy_alter_table = ON');
    try {
        db.exec(`ALTER TABLE ${temp} RENAME TO ${table}`);
    } finally {
        db.pragma('legacy_alter_table = OFF');
    }
    for (const object of objects) db.exec(object.sql);
    for (const statement of options.after ?? []) db.exec(statement);
}

export interface ForeignKey {
    column: string;
    /** `table(column) ON DELETE …`, as it goes after REFERENCES. */
    references: string;
}

/**
 * Clears a reference that points at no row, so a foreign key can be declared on it.
 * Answers how many rows it cleared — every migration reports it, none hides it.
 */
export function nullDangling(
    db: Database.Database,
    table: string,
    column: string,
    parent: string,
    parentColumn = 'id',
): number {
    if (!tableExists(db, table) || !columnsOf(db, table).includes(column)) return 0;
    return db.prepare(
        `UPDATE ${table} SET ${column} = NULL
          WHERE ${column} IS NOT NULL AND ${column} NOT IN (SELECT ${parentColumn} FROM ${parent})`,
    ).run().changes;
}

/**
 * Declares foreign keys on columns that already exist, by rebuilding the table from its own
 * DDL with the constraints appended — not from a copy of the DDL written here, which is how
 * two definitions of one table drift apart. Constraints already declared are skipped;
 * `checks` are appended as given.
 */
export function addForeignKeys(
    db: Database.Database,
    table: string,
    keys: ForeignKey[],
    options: RebuildOptions & { checks?: string[] } = {},
): void {
    if (!tableExists(db, table)) return;
    const declared = new Set((db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{ from: string }>)
        .map((key) => key.from));
    const missing = keys.filter((key) => !declared.has(key.column) && columnsOf(db, table).includes(key.column));
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string };
    const checks = (options.checks ?? []).filter((check) => !sql.includes(`CHECK (${check})`));
    if (missing.length === 0 && checks.length === 0) return;

    // Everything between the outer parentheses; each constraint on its own line, so a
    // trailing `-- comment` in the original cannot swallow it.
    const body = sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')')).replace(/\s+$/, '');
    const constraints = [
        ...missing.map((key) => `FOREIGN KEY(${key.column}) REFERENCES ${key.references}`),
        ...checks.map((check) => `CHECK (${check})`),
    ];
    rebuildTable(db, table, `${body}\n,\n${constraints.join(',\n')}\n`, options);
}

/** `ALTER TABLE … ADD COLUMN`, only when the column is not there yet. */
export function addColumn(db: Database.Database, table: string, column: string, definition: string): void {
    if (tableExists(db, table) && !columnsOf(db, table).includes(column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
}
