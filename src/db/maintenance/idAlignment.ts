import { db } from '../client';
import { generateShortId } from '../utils/idGenerator';

/**
 * Whether this table is ready to be asked about short ids.
 *
 * Both passes below already skipped a table that does not exist yet. A table
 * that exists **without the column** is the same situation and used to throw:
 * `dedupeShortIds` runs early in `initDatabase`, before the migrations that add
 * columns, so the first database to reach it with `characters` still in its old
 * shape brought the whole boot down with `no such column: short_id`.
 */
function hasShortId(table: string): boolean {
    const exists = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
    ).get(table);
    if (!exists) return false;
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
        .some(column => column.name === 'short_id');
}

/**
 * Entity tables that carry a `short_id` (the alternate, human-typable key shown
 * to users as `#xxxxx`). Shared by `alignEntityShortIds` (NULL backfill) and
 * `dedupeShortIds` (duplicate repair), so the two never drift apart.
 *
 * `characters` is here too since a player may hold more than one: they used to
 * be addressed by their player's Discord id, which stopped identifying anything
 * the moment the same person could have two.
 */
const SHORT_ID_TABLES = [
    { name: 'npc_dossier', label: 'NPCs' },
    { name: 'location_atlas', label: 'Atlas' },
    { name: 'quests', label: 'Quests' },
    { name: 'bestiary', label: 'Bestiary' },
    { name: 'inventory', label: 'Inventory' },
    { name: 'location_history', label: 'Travel Log' },
    { name: 'world_history', label: 'Timeline' },
    { name: 'factions', label: 'Factions' },
    { name: 'artifacts', label: 'Artifacts' },
    { name: 'characters', label: 'Characters' }
];

/**
 * Ensures all entities (NPCs, Locations, Quests, Monsters, Items, Factions, Artifacts) have a stable Short ID.
 * Generates and saves SIDs for any records missing one.
 */
export function alignEntityShortIds() {
    console.log('[DB] Running Universal Entity ID Alignment...');

    // Verify table existence
    const missingTables: string[] = [];
    const existingTables: string[] = [];

    for (const table of SHORT_ID_TABLES) {
        const exists = db.prepare(
            `SELECT name FROM sqlite_master WHERE type='table' AND name=?`
        ).get(table.name);

        if (exists) {
            existingTables.push(table.label);
        } else {
            missingTables.push(table.label);
        }
    }

    if (missingTables.length > 0) {
        console.log(`[DB] ⚠️ Missing tables: ${missingTables.join(', ')}`);
    }

    console.log(`[DB] ✅ Tables verified: ${existingTables.join(', ')}`);

    db.transaction(() => {
        for (const table of SHORT_ID_TABLES) {
            // Skip a table that is not there yet, or not yet that shape.
            if (!hasShortId(table.name)) continue;

            const records = db.prepare(`SELECT id FROM ${table.name} WHERE short_id IS NULL`).all() as { id: number }[];

            if (records.length > 0) {
                console.log(`[DB] 🔹 Backfilling Short IDs for ${records.length} ${table.label}...`);

                const updateStmt = db.prepare(`UPDATE ${table.name} SET short_id = ? WHERE id = ?`);
                for (const record of records) {
                    const sid = generateShortId(table.name);
                    updateStmt.run(sid, record.id);
                }
            }
        }
    })();

    console.log('[DB] Entity ID Alignment complete.');
}

/**
 * Repairs per-campaign `short_id` duplicates so the unique index
 * `idx_<table>_short_campaign ON (campaign_id, lower(short_id))` can be created
 * (and kept) on databases that already hold duplicates — which the merge code
 * has had to clean up downstream (e.g. `dup 'fts4d'`).
 *
 * For each group of rows sharing the same `(campaign_id, lower(short_id))`, one
 * survivor is kept (preferring `is_manual = 1`, then the lowest `id`) and every
 * other row gets a fresh `generateShortId`. History tables link via numeric
 * `entity_id`, not `short_id`, so no FKs are broken; the only externals that
 * reference a `#xxxxx` are transcripts/RAG, and accepting a one-time id change
 * for a rare duplicate is the same tradeoff the merge code already makes.
 *
 * Idempotent: a no-op when no duplicates exist, so it is safe to run every
 * startup (which we do, before the unique index is created in `initDatabase`).
 *
 * The survivor keeps the shared short_id, so any `entity_media`/`entity_profile`
 * row keyed to it (portrait, appearance card) stays correctly attached without
 * needing to be touched — repointing it onto the *loser*'s freshly regenerated
 * id would misattribute it, since the survivor (oldest / manually-curated) is
 * the more likely original owner of a duplicate that arose later. This is why
 * `withShortIdRetry`'s merge-time collision repair (`ArtifactRepository.ts`,
 * `bard/reconciliation/merge.ts`) does the opposite: there the survivor's own
 * id is the one regenerated and the loser is deleted, so nothing is left to
 * hold the old key — that repair *does* repoint entity_media/entity_profile.
 */
export function dedupeShortIds() {
    db.transaction(() => {
        for (const table of SHORT_ID_TABLES) {
            // Skip a table that is not there yet, or not yet that shape: this pass
            // runs before the migrations that add columns.
            if (!hasShortId(table.name)) continue;

            const dupes = db.prepare(`
                SELECT campaign_id, lower(short_id) AS sid_lower, COUNT(*) AS cnt
                FROM ${table.name}
                WHERE short_id IS NOT NULL
                GROUP BY campaign_id, lower(short_id)
                HAVING COUNT(*) > 1
            `).all() as { campaign_id: number; sid_lower: string; cnt: number }[];

            if (dupes.length === 0) continue;

            const updateStmt = db.prepare(`UPDATE ${table.name} SET short_id = ? WHERE id = ?`);
            let repaired = 0;

            for (const group of dupes) {
                // Survivor: prefer the manually-curated row, else the oldest.
                const rows = db.prepare(`
                    SELECT id FROM ${table.name}
                    WHERE campaign_id = ? AND lower(short_id) = ?
                    ORDER BY is_manual DESC, id ASC
                `).all(group.campaign_id, group.sid_lower) as { id: number }[];

                // rows[0] survives; the rest get a fresh short_id.
                for (let i = 1; i < rows.length; i++) {
                    const sid = generateShortId(table.name);
                    updateStmt.run(sid, rows[i].id);
                    repaired++;
                }
            }

            if (repaired > 0) {
                console.log(`[DB] 🔧 Repaired ${repaired} duplicate short_id row(s) in ${table.label}`);
            }
        }
    })();
}