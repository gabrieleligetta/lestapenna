import { installTestSessionAutofill } from './testSessions';
import { db } from './client';
import { dedupeShortIds } from './maintenance/idAlignment';
import { dedupeSessionNumbers } from './maintenance/sessionNumbers';
import { INDEXES, SCHEMA_UPGRADES, TABLES, TRIGGERS } from './schema/definitions';
import { generateShortId } from './utils/idGenerator';
import { runMigrations, type Migration } from './migrations/runner';
import { MIGRATIONS } from './migrations';

/**
 * Baseline schema: migration 1000.
 *
 * Everything below is the schema as it stood before versioned migrations — one snapshot
 * of the current state, applied idempotently (`IF NOT EXISTS` everywhere) to an empty
 * database and to an already populated one alike. It runs once, as the first step of
 * `runMigrations`, on any database whose `user_version` predates the runner.
 *
 * It is frozen. A change to the schema is a new numbered step in `src/db/migrations/`,
 * never an edit of the DDL here or a new entry in `SCHEMA_UPGRADES`: a database already
 * past the baseline would never see it.
 */


function applySchemaUpgrades(): void {
    for (const statement of SCHEMA_UPGRADES) {
        try {
            db.exec(statement);
        } catch (error) {
            const message = (error as { message: string }).message;
            // «duplicate column name» = the ADD had already been applied;
            // «no such column» = a DROP had, which is the same signal read from
            // the other side.
            if (!message.includes('duplicate column name') && !message.includes('no such column')) {
                console.error(`[DB] ⚠️ Schema upgrade fallito: "${statement}"`, error);
            }
        }
    }
}

/**
 * Copies a table into its rebuilt shape, column by column.
 *
 * `INSERT ... SELECT *` only works while the two tables agree on the column
 * count, and they stop agreeing the moment a later `ALTER` adds one:
 * `applySchemaUpgrades()` runs before every rebuild below, so a database frozen
 * before a rebuild shipped arrives here with the newer columns already added
 * and the copy fails with "has 24 columns but 26 values were supplied" — a boot
 * that never completes, for anyone upgrading across several versions at once.
 *
 * So the copy names the columns the rebuilt table declares, and takes only the
 * ones the old table actually has. Whatever a later `ALTER` added is restored by
 * the second `applySchemaUpgrades()` in `initDatabase`.
 */
function copyIntoRebuiltTable(source: string, destination: string): void {
    const names = (table: string) =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name);
    const existing = new Set(names(source));
    const shared = names(destination).filter(column => existing.has(column)).map(column => `"${column}"`).join(', ');
    db.exec(`INSERT INTO ${destination} (${shared}) SELECT ${shared} FROM ${source}`);
}

/**
 * Lets an entity hold more than one picture.
 *
 * `entity_media` was created with `UNIQUE(campaign_id, entity_type, entity_key)`
 * — one picture each — and SQLite cannot drop a table constraint: the table has
 * to be rebuilt. This is the only migration in this project that rewrites a
 * table rather than adding a column, so it is written to be provably safe:
 *
 *  - it runs **only** when the old constraint is actually there, which makes it
 *    idempotent for free — after the rebuild the check no longer matches;
 *  - the column list is read from the existing table rather than assumed, so a
 *    database that missed an earlier `ALTER` cannot lose data to a hard-coded
 *    `SELECT`;
 *  - the whole swap is one transaction, with foreign keys off for the rename,
 *    which is the documented recipe.
 *
 * Every existing picture becomes its entity's primary one: that is what it was.
 */
function rebuildEntityMediaForGallery(): void {
    const table = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'entity_media'",
    ).get() as { sql: string } | undefined;
    if (!table?.sql || !/UNIQUE\s*\(\s*campaign_id/i.test(table.sql)) return;

    const columns = (db.prepare('PRAGMA table_info(entity_media)').all() as Array<{ name: string }>)
        .map(column => column.name)
        .filter(name => name !== 'is_primary');
    const columnList = columns.map(name => `"${name}"`).join(', ');

    console.log('[DB] 🖼️ Rebuilding entity_media so an entity can hold several pictures…');
    db.pragma('foreign_keys = OFF');
    try {
        db.transaction(() => {
            db.exec(`CREATE TABLE entity_media__gallery (
                id TEXT PRIMARY KEY,
                campaign_id INTEGER NOT NULL,
                entity_type TEXT NOT NULL CHECK(entity_type IN ('npc', 'location', 'character', 'artifact')),
                entity_key TEXT NOT NULL,
                display_object_key TEXT NOT NULL,
                thumbnail_object_key TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                size_bytes INTEGER NOT NULL,
                focal_x REAL NOT NULL DEFAULT 50 CHECK(focal_x >= 0 AND focal_x <= 100),
                focal_y REAL NOT NULL DEFAULT 50 CHECK(focal_y >= 0 AND focal_y <= 100),
                alt_text TEXT,
                source TEXT NOT NULL DEFAULT 'upload',
                generation_mode TEXT,
                generation_prompt TEXT,
                generation_user_prompt TEXT,
                generation_request_json TEXT,
                reference_roles_json TEXT,
                reference_instruction TEXT,
                reference_auto_select INTEGER NOT NULL DEFAULT 0,
                is_primary INTEGER NOT NULL DEFAULT 1,
                uploaded_by TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
            )`);
            db.exec(
                `INSERT INTO entity_media__gallery (${columnList}, is_primary) ` +
                `SELECT ${columnList}, 1 FROM entity_media`,
            );
            db.exec('DROP TABLE entity_media');
            db.exec('ALTER TABLE entity_media__gallery RENAME TO entity_media');
        })();
    } finally {
        db.pragma('foreign_keys = ON');
    }
    // The index went with the old table.
    db.exec('CREATE INDEX IF NOT EXISTS idx_entity_media_campaign ON entity_media(campaign_id, entity_type, entity_key)');
    console.log('[DB] 🖼️ entity_media rebuilt: every existing picture kept, and marked as its entity\'s main one.');
}

/** Adds the `reference` failure kind to databases created before this feature. */
function rebuildAiJobForReferenceFailures(): void {
    const table = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_job'",
    ).get() as { sql: string } | undefined;
    if (!table?.sql || table.sql.includes("'reference'")) return;

    console.log('[DB] 🖼️ Rebuilding ai_job to record reference failures…');
    db.pragma('foreign_keys = OFF');
    try {
        db.transaction(() => {
            db.exec(`CREATE TABLE ai_job__reference_error (
                id TEXT PRIMARY KEY,
                campaign_id INTEGER NOT NULL,
                kind TEXT NOT NULL CHECK(kind IN ('image', 'scene', 'appearance', 'quest-audit', 'character-bio')),
                target_type TEXT NOT NULL CHECK(target_type IN ('npc', 'location', 'character', 'artifact', 'campaign')),
                target_key TEXT NOT NULL,
                target_label TEXT,
                requested_by TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN (
                    'queued', 'running', 'awaiting_review', 'succeeded', 'discarded', 'failed', 'expired')),
                params_json TEXT NOT NULL,
                result_json TEXT,
                result_original_key TEXT,
                result_display_key TEXT,
                error_kind TEXT CHECK(error_kind IS NULL OR error_kind IN (
                    'refused', 'reference', 'not_configured', 'provider', 'storage', 'interrupted', 'internal')),
                error_message TEXT,
                provider TEXT,
                model TEXT,
                pricing_available INTEGER,
                usage_run_id TEXT,
                seen_at INTEGER,
                created_at INTEGER NOT NULL,
                started_at INTEGER,
                finished_at INTEGER,
                expires_at INTEGER,
                updated_at INTEGER NOT NULL,
                FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
            )`);
            copyIntoRebuiltTable('ai_job', 'ai_job__reference_error');
            db.exec('DROP TABLE ai_job');
            db.exec('ALTER TABLE ai_job__reference_error RENAME TO ai_job');
        })();
    } finally {
        db.pragma('foreign_keys = ON');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_ai_job_campaign ON ai_job (campaign_id, created_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_ai_job_requester ON ai_job (requested_by, created_at DESC)');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_job_active
        ON ai_job (campaign_id, kind, target_type, target_key)
        WHERE status IN ('queued', 'running')`);
    db.exec("CREATE INDEX IF NOT EXISTS idx_ai_job_claimable ON ai_job (created_at) WHERE status = 'queued'");
    db.exec("CREATE INDEX IF NOT EXISTS idx_ai_job_expiry ON ai_job (expires_at) WHERE status = 'awaiting_review'");
}

/**
 * Lets a scene say it shows a creature.
 *
 * The bestiary was left out of the first cut because a monster has no gallery
 * and no appearance dossier — but it is still something a description can point
 * at, and a scene that says so must be able to record it.
 */
function rebuildCampaignMediaSubjectForMonsters(): void {
    const table = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'campaign_media_subject'",
    ).get() as { sql: string } | undefined;
    if (!table?.sql || table.sql.includes("'monster'")) return;

    console.log('[DB] 🐉 Rebuilding campaign_media_subject to accept creatures…');
    db.pragma('foreign_keys = OFF');
    try {
        db.transaction(() => {
            db.exec(`CREATE TABLE campaign_media_subject__monsters (
                media_id TEXT NOT NULL,
                entity_type TEXT NOT NULL CHECK(entity_type IN (
                    'npc', 'location', 'character', 'artifact', 'faction', 'monster')),
                entity_key TEXT NOT NULL,
                name TEXT NOT NULL,
                PRIMARY KEY (media_id, entity_type, entity_key),
                FOREIGN KEY(media_id) REFERENCES campaign_media(id) ON DELETE CASCADE
            )`);
            copyIntoRebuiltTable('campaign_media_subject', 'campaign_media_subject__monsters');
            db.exec('DROP TABLE campaign_media_subject');
            db.exec('ALTER TABLE campaign_media_subject__monsters RENAME TO campaign_media_subject');
        })();
    } finally {
        db.pragma('foreign_keys = ON');
    }
    // Dropping the table dropped its index with it.
    db.exec('CREATE INDEX IF NOT EXISTS idx_campaign_media_subject ON campaign_media_subject(entity_type, entity_key)');
}

/** Adds the `scene` job kind to databases created before free-standing pictures. */
function rebuildAiJobForSceneKind(): void {
    const table = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_job'",
    ).get() as { sql: string } | undefined;
    if (!table?.sql || table.sql.includes("'scene'")) return;

    console.log('[DB] 🎞️ Rebuilding ai_job to accept scene jobs…');
    db.pragma('foreign_keys = OFF');
    try {
        db.transaction(() => {
            db.exec(`CREATE TABLE ai_job__scene_kind (
                id TEXT PRIMARY KEY,
                campaign_id INTEGER NOT NULL,
                kind TEXT NOT NULL CHECK(kind IN (
                    'image', 'scene', 'appearance', 'quest-audit', 'character-bio')),
                target_type TEXT NOT NULL CHECK(target_type IN ('npc', 'location', 'character', 'artifact', 'campaign')),
                target_key TEXT NOT NULL,
                target_label TEXT,
                requested_by TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN (
                    'queued', 'running', 'awaiting_review', 'succeeded', 'discarded', 'failed', 'expired')),
                params_json TEXT NOT NULL,
                result_json TEXT,
                result_original_key TEXT,
                result_display_key TEXT,
                error_kind TEXT CHECK(error_kind IS NULL OR error_kind IN (
                    'refused', 'reference', 'not_configured', 'provider', 'storage', 'interrupted', 'internal')),
                error_message TEXT,
                provider TEXT,
                model TEXT,
                pricing_available INTEGER,
                usage_run_id TEXT,
                seen_at INTEGER,
                created_at INTEGER NOT NULL,
                started_at INTEGER,
                finished_at INTEGER,
                expires_at INTEGER,
                updated_at INTEGER NOT NULL,
                FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
            )`);
            copyIntoRebuiltTable('ai_job', 'ai_job__scene_kind');
            db.exec('DROP TABLE ai_job');
            db.exec('ALTER TABLE ai_job__scene_kind RENAME TO ai_job');
        })();
    } finally {
        db.pragma('foreign_keys = ON');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_ai_job_campaign ON ai_job (campaign_id, created_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_ai_job_requester ON ai_job (requested_by, created_at DESC)');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_job_active
        ON ai_job (campaign_id, kind, target_type, target_key)
        WHERE status IN ('queued', 'running')`);
    db.exec("CREATE INDEX IF NOT EXISTS idx_ai_job_claimable ON ai_job (created_at) WHERE status = 'queued'");
    db.exec("CREATE INDEX IF NOT EXISTS idx_ai_job_expiry ON ai_job (expires_at) WHERE status = 'awaiting_review'");
}

/**
 * A table whose CHECK has to admit one more value, and the value to look for.
 *
 * The marker is what says «already done»: a live table whose DDL contains it is
 * left alone, so this is idempotent and each entry is one line rather than one
 * migration.
 */
const WIDENED_CHECKS: Array<{ name: string; marker: string }> = [
    // The bestiary can be drawn: a creature has a gallery and a dossier.
    { name: 'entity_media', marker: "'monster'" },
    { name: 'entity_profile', marker: "'monster'" },
    // Rewriting a campaign's memory onto another embedding model is work with a
    // state, so it is a job like the others; so is the sweep that writes the cards
    // the memory still owed, which is the one kind nobody asks for.
    { name: 'ai_job', marker: "'faction-rebuild'" },
];

/**
 * Rebuilds a table whose CHECK cannot be altered.
 *
 * `entity_media` and `entity_profile` name the species they accept in a CHECK,
 * and SQLite cannot alter one — the table has to be rebuilt. It is rebuilt from
 * the canonical DDL above rather than from a copy of it pasted in here, because
 * a copy is how the two drift apart, and the rows are moved by the columns the
 * old and new tables share, so a database that missed an earlier `ALTER` cannot
 * lose data to a hard-coded column list.
 */
function rebuildTablesForWidenedChecks(): void {
    for (const { name, marker } of WIDENED_CHECKS) {
        const current = db.prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        ).get(name) as { sql: string } | undefined;
        if (!current?.sql || current.sql.includes(marker)) continue;

        const ddl = TABLES.find(statement => statement.includes(`CREATE TABLE IF NOT EXISTS ${name} (`));
        if (!ddl) continue;
        const temp = `${name}__widened_check`;

        console.log(`[DB] Rebuilding ${name} to widen its accepted values…`);
        db.pragma('foreign_keys = OFF');
        try {
            db.transaction(() => {
                db.exec(ddl.replace(`IF NOT EXISTS ${name} (`, `IF NOT EXISTS ${temp} (`));
                const shared = columnsOf(temp).filter(column => columnsOf(name).includes(column));
                const list = shared.map(column => `"${column}"`).join(', ');
                db.exec(`INSERT INTO ${temp} (${list}) SELECT ${list} FROM ${name}`);
                db.exec(`DROP TABLE ${name}`);
                db.exec(`ALTER TABLE ${temp} RENAME TO ${name}`);
            })();
        } finally {
            db.pragma('foreign_keys = ON');
        }
        // The indexes went with the old table.
        const on = [`ON ${name}(`, `ON ${name} (`];
        for (const statement of INDEXES.filter(index => on.some(prefix => index.includes(prefix)))) {
            db.exec(statement);
        }
    }
}

function columnsOf(table: string): string[] {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
        .map(column => column.name);
}

/**
 * Lets a player hold more than one character in a campaign.
 *
 * `characters` was created with `PRIMARY KEY (user_id, campaign_id)`, and SQLite
 * cannot alter a primary key: the table has to be rebuilt. The guard is the old
 * key itself, so this is idempotent for free — after the rebuild it is no longer
 * there to match.
 *
 * Two things it does that a column list would not, and both are the reason it is
 * written by hand rather than folded into `rebuildTablesForWidenedChecks`:
 *
 *  - **`id` inherits the old `rowid`.** `faction_affiliations` addresses a
 *    player character by rowid (`entity_type = 'pc'`), and a fresh
 *    `AUTOINCREMENT` would hand every character somebody else's factions —
 *    silently, since nothing checks that an affiliation still resolves.
 *  - **The pictures are rekeyed.** `entity_media` and `entity_profile` are the
 *    only places that key a character by `user_id` rather than by its row, and
 *    left alone the portrait of a character who died would reappear on their
 *    successor. The mapping is unambiguous exactly once — while one character
 *    per player is still all there is — which is why it happens here.
 */
function rebuildCharactersForMultiplePcs(): void {
    const current = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'characters'",
    ).get() as { sql: string } | undefined;

    /*
     * The guard is the *shape*, not the old primary key alone.
     *
     * It was the key, and that was too narrow: a database halfway through — the
     * new key, no public id — matched nothing, skipped the rebuild, and then
     * fell over on the index below with `no such column: short_id`. Asking
     * whether the table looks the way it should is the question that has one
     * answer for every database, however it got here.
     */
    const stale = !!current?.sql && (
        /PRIMARY KEY\s*\(\s*user_id/i.test(current.sql)
        || !columnsOf('characters').includes('short_id')
        || !columnsOf('characters').includes('status')
        || !current.sql.includes("'INACTIVE'")
    );

    if (stale) {
        const ddl = TABLES.find(statement => statement.includes('CREATE TABLE IF NOT EXISTS characters ('));
        if (!ddl) return;
        const temp = 'characters__multi';

        console.log('[DB] 🎭 Rebuilding characters so a player can hold several of them…');
        db.pragma('foreign_keys = OFF');
        try {
            db.transaction(() => {
                db.exec(ddl.replace('IF NOT EXISTS characters (', `IF NOT EXISTS ${temp} (`));
                const shared = columnsOf(temp).filter(column => columnsOf('characters').includes(column));
                const list = shared.map(column => `"${column}"`).join(', ');
                db.exec(`INSERT INTO ${temp} (id, ${list}) SELECT rowid, ${list} FROM characters`);
                db.exec('DROP TABLE characters');
                db.exec(`ALTER TABLE ${temp} RENAME TO characters`);
            })();
        } finally {
            db.pragma('foreign_keys = ON');
        }
        console.log('[DB] 🎭 characters rebuilt: every sheet kept, active, and still holding its own portrait.');
    }

    /*
     * Everything below runs on every boot, not only on the one that rebuilds.
     *
     * A fresh database created from the DDL above needs the indexes just as
     * much, and each of the two steps after them is written so that having
     * already happened is indistinguishable from there being nothing to do.
     */

    // The public id, minted here rather than left to `alignEntityShortIds`: the
    // dossiers below are filed under it, and that pass does not run until after
    // `initDatabase` has returned.
    const mint = db.prepare('UPDATE characters SET short_id = ? WHERE id = ?');
    for (const row of db.prepare('SELECT id FROM characters WHERE short_id IS NULL').all() as Array<{ id: number }>) {
        mint.run(generateShortId('characters'), row.id);
    }

    // Here rather than in `INDEXES`, which is applied before this migration
    // exists to add the columns they are built on. After the minting, so a
    // duplicate would be reported by the generator rather than by a failed
    // index on a database nobody can boot.
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_characters_active
        ON characters(user_id, campaign_id) WHERE status = 'ACTIVE'`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_characters_short_campaign
        ON characters (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_characters_campaign ON characters(campaign_id, status)');

    /*
     * Both tables filed a character under its player's Discord id. They part
     * ways here, each onto the key its species already uses: the pictures onto
     * the row, the dossier onto the public id.
     *
     * Idempotent by the `EXISTS`: once a key is a row id or a short id, no
     * character answers to it as a `user_id` and the row is left alone.
     */
    const rekey = (table: string, column: string) => db.exec(
        `UPDATE ${table} SET entity_key = (
            SELECT ${column} FROM characters c
             WHERE c.user_id = ${table}.entity_key
               AND c.campaign_id = ${table}.campaign_id)
          WHERE entity_type = 'character'
            AND EXISTS (SELECT 1 FROM characters c
                         WHERE c.user_id = ${table}.entity_key
                           AND c.campaign_id = ${table}.campaign_id)`,
    );
    rekey('entity_media', 'CAST(c.id AS TEXT)');
    rekey('entity_profile', 'c.short_id');
    rekey('reference_preset', 'c.short_id');

    /*
     * The scenes a character appears in.
     *
     * `campaign_media_subject` carries the public key too, but it has no
     * `campaign_id` of its own — it reaches one through the picture. Left
     * behind, an existing scene would keep pointing at a Discord id nothing
     * resolves any more, and the character's own page would stop finding the
     * scenes they are in: two of them on the production database.
     */
    db.exec(`UPDATE campaign_media_subject SET entity_key = (
        SELECT c.short_id FROM characters c
          JOIN campaign_media m ON m.id = campaign_media_subject.media_id
         WHERE c.user_id = campaign_media_subject.entity_key
           AND c.campaign_id = m.campaign_id)
      WHERE entity_type = 'character'
        AND EXISTS (SELECT 1 FROM characters c
                      JOIN campaign_media m ON m.id = campaign_media_subject.media_id
                     WHERE c.user_id = campaign_media_subject.entity_key
                       AND c.campaign_id = m.campaign_id)`);
}

/**
 * Moves the legacy "DM character" convention into the campaign seat where it
 * belongs, before the one-DM index makes that rule permanent.
 *
 * A sole master with a recognisable placeholder keeps the role and the row is
 * preserved as inactive, so old history and media keep resolving. A campaign
 * with several masters, or a sole master who is visibly playing a real active
 * character, is ambiguous: nobody is silently crowned and setup asks the guild
 * administrator to nominate the DM explicitly.
 */
function migrateCampaignSeats(): void {
    db.transaction(() => {
        db.exec(`
            UPDATE campaign_members
               SET recap_email = COALESCE(recap_email, (
                   SELECT c.email FROM characters c
                    WHERE c.campaign_id = campaign_members.campaign_id
                      AND c.user_id = campaign_members.user_id
                      AND TRIM(COALESCE(c.email, '')) <> ''
                    ORDER BY (c.status = 'ACTIVE') DESC, c.id DESC LIMIT 1
               ))
             WHERE recap_email IS NULL AND seat_model_version = 0
        `);

        const campaigns = db.prepare(`
            SELECT campaign_id, COUNT(*) AS masters
              FROM campaign_members
             WHERE campaign_id IN (SELECT campaign_id FROM campaign_members WHERE seat_model_version = 0)
               AND role = 'MASTER'
             GROUP BY campaign_id
        `).all() as Array<{ campaign_id: number; masters: number }>;

        for (const campaign of campaigns) {
            if (campaign.masters !== 1) {
                db.prepare("UPDATE campaign_members SET role = 'PLAYER' WHERE campaign_id = ? AND role = 'MASTER'")
                    .run(campaign.campaign_id);
                console.warn(`[DB] Campaign ${campaign.campaign_id}: several legacy masters; DM nomination reset.`);
                continue;
            }

            const master = db.prepare(`
                SELECT m.user_id,
                       EXISTS(
                           SELECT 1 FROM characters c
                            WHERE c.campaign_id = m.campaign_id AND c.user_id = m.user_id
                              AND c.status = 'ACTIVE'
                              AND lower(trim(COALESCE(c.character_name, ''))) NOT IN ('dm', 'dungeon master')
                       ) AS has_real_character
                  FROM campaign_members m
                 WHERE m.campaign_id = ? AND m.role = 'MASTER'
            `).get(campaign.campaign_id) as { user_id: string; has_real_character: number };

            if (master.has_real_character) {
                db.prepare("UPDATE campaign_members SET role = 'PLAYER' WHERE campaign_id = ? AND user_id = ?")
                    .run(campaign.campaign_id, master.user_id);
                console.warn(`[DB] Campaign ${campaign.campaign_id}: legacy master owns a character; DM nomination reset.`);
                continue;
            }

            db.prepare(`
                UPDATE characters SET status = 'INACTIVE', retired_at = NULL
                 WHERE campaign_id = ? AND user_id = ? AND status = 'ACTIVE'
                   AND lower(trim(COALESCE(character_name, ''))) IN ('dm', 'dungeon master')
            `).run(campaign.campaign_id, master.user_id);
        }
        db.exec('UPDATE campaign_members SET seat_model_version = 1 WHERE seat_model_version = 0');
    })();

    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_campaign_members_one_master
        ON campaign_members(campaign_id) WHERE role = 'MASTER'`);
}

/**
 * Drops `knowledge_fragments.embedding_json`, once it is provably redundant.
 *
 * The column held the same vector as `embedding`, written out as text: 64 KB a
 * row against the BLOB's 12, and on the production database 28,4 MB out of 55,9
 * — half of everything — for a rollback path that ended when the conversion did.
 *
 * **It refuses rather than assumes.** A row whose BLOB is missing or not a whole
 * number of Float32s would have the JSON as its only vector, so the drop happens
 * only when there is no such row; otherwise it logs and leaves the column alone,
 * and the way out is `npm run reindex_embeddings`, which recomputes a vector
 * from its content rather than copying it from somewhere.
 *
 * Idempotent twice over: the column is gone from the table on the second run,
 * and the check above finds nothing to complain about on a database that never
 * had it.
 */
function dropRedundantEmbeddingJson(): void {
    if (!columnsOf('knowledge_fragments').includes('embedding_json')) return;

    const orphans = db.prepare(`
        SELECT COUNT(*) AS n FROM knowledge_fragments
         WHERE embedding IS NULL OR LENGTH(embedding) = 0 OR LENGTH(embedding) % 4 <> 0
    `).get() as { n: number };

    if (orphans.n > 0) {
        console.warn(
            `[DB] ⏭️ embedding_json non rimosso: ${orphans.n} frammenti senza vettore BLOB valido. `
            + 'Ricalcolarli con `npm run reindex_embeddings`, poi riavviare.',
        );
        return;
    }

    // Space is not returned by the drop: the pages go to the freelist and come
    // back with `npm run ops -- vacuum --apply`, which is deliberate because a
    // VACUUM rewrites the whole file and Litestream re-replicates it.
    db.exec('ALTER TABLE knowledge_fragments DROP COLUMN embedding_json');
    console.log('[DB] 🧹 embedding_json rimossa: il vettore resta solo come BLOB.');
}

/**
 * The lexical half of the RAG search: FTS5 over the fragments' text.
 *
 * Vector search alone misses the literal token, and at this table the literal
 * token is the whole point — a campaign asks «chi è la Dama Pallida», not «a
 * pale woman». The cosine used to be helped along by a keyword bonus written by
 * hand in `searchKnowledge` (+0,15 on a substring of the query, +0,03 a token):
 * a BM25 with no IDF and no length normalisation, so a name that appears once in
 * the whole campaign weighed exactly as much as «della». This is the real one,
 * and it costs nothing to have — FTS5 ships inside SQLite.
 *
 * `content=` makes it an external-content index: the text is not duplicated,
 * only the inverted index exists, and the three triggers below keep it in step
 * with the table (the delete+insert of `replaceSessionKnowledge` included).
 *
 * The count check is the repair path. An index built by `rebuild` matches the
 * table row for row; if it does not — a database that had fragments before this
 * function existed, or triggers that were missing for a while — it is rebuilt
 * from the table, which is the authority.
 */
function ensureKnowledgeFts(): void {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
        content,
        content='knowledge_fragments',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
    )`);

    db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_knowledge_fts_insert
        AFTER INSERT ON knowledge_fragments BEGIN
            INSERT INTO knowledge_fts(rowid, content) VALUES (new.id, new.content);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_knowledge_fts_delete
        AFTER DELETE ON knowledge_fragments BEGIN
            INSERT INTO knowledge_fts(knowledge_fts, rowid, content) VALUES ('delete', old.id, old.content);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_knowledge_fts_update
        AFTER UPDATE OF content ON knowledge_fragments BEGIN
            INSERT INTO knowledge_fts(knowledge_fts, rowid, content) VALUES ('delete', old.id, old.content);
            INSERT INTO knowledge_fts(rowid, content) VALUES (new.id, new.content);
        END;
    `);

    // `knowledge_fts_docsize`, and NOT `COUNT(*) FROM knowledge_fts`: on an
    // external-content table that count is answered by the CONTENT table, so it
    // equals the number of fragments whether the index holds them or not. It
    // shipped that way and production showed the cost — 450 = 450, no rebuild
    // ever, an empty index of 16 KB, and a lexical half that quietly did nothing
    // because the fallback to vector-only looks exactly like the old behaviour.
    // The shadow table is the only place that knows what was really indexed.
    const indexed = (db.prepare('SELECT COUNT(*) AS n FROM knowledge_fts_docsize').get() as { n: number }).n;
    const fragments = (db.prepare('SELECT COUNT(*) AS n FROM knowledge_fragments').get() as { n: number }).n;
    if (indexed !== fragments) {
        db.exec("INSERT INTO knowledge_fts(knowledge_fts) VALUES('rebuild')");
        console.log(`[DB] 🔤 knowledge_fts rebuilt: ${fragments} fragments indexed.`);
    }
}


function applyBaselineSchema(): void {
    // Mandatory order: tables before the indexes and triggers that reference them.
    for (const statement of TABLES) {
        db.exec(statement);
    }
    // Repair any per-campaign short_id duplicates before the unique indexes are
    // created: CREATE UNIQUE INDEX would throw SQLITE_CONSTRAINT_UNIQUE on a DB
    // that already holds a duplicate (and some do — the merge code has had to
    // clean them up downstream). Idempotent no-op when there are none.
    dedupeShortIds();
    // Same reason, same order: the unique index below refuses to be created on a
    // campaign that already numbers two sessions the same.
    dedupeSessionNumbers();
    for (const statement of [...INDEXES, ...TRIGGERS]) {
        db.exec(statement);
    }
    applySchemaUpgrades();
    rebuildAiJobForReferenceFailures();
    rebuildAiJobForSceneKind();
    rebuildCampaignMediaSubjectForMonsters();
    // After the column upgrades: the rebuild copies whatever columns it finds.
    rebuildEntityMediaForGallery();
    // Last: it copies whatever the migrations above left in place.
    rebuildTablesForWidenedChecks();
    // After that one: it rekeys entity_media and entity_profile, which it rebuilds.
    rebuildCharactersForMultiplePcs();
    // The rebuilds above copy only the columns their own CREATE declares, so a
    // column added by an ALTER after the rebuild shipped is dropped by it. Put
    // it back before anything reads the table.
    applySchemaUpgrades();
    migrateCampaignSeats();
    // After the rebuilds, so it works on the final shape of the table.
    dropRedundantEmbeddingJson();
}

const BASELINE: Migration = { version: 1000, name: 'baseline', up: applyBaselineSchema };

export const initDatabase = () => {
    runMigrations(db, [BASELINE, ...MIGRATIONS]);
    // A repair, not a migration: it rebuilds the lexical index whenever it has drifted
    // from the table, which can happen at any time, not once.
    ensureKnowledgeFts();
    installTestSessionAutofill();
};
