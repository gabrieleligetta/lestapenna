/**
 * A blank nobody typed.
 *
 *   npm run db:repair-blank-manual        # dry run: says what it would do, writes nothing
 *   npm run db:repair-blank-manual -- --campaign 2
 *   npm run db:repair-blank-manual -- --apply
 *
 * `manual_description` answers one question: what prose did the DM write by hand. An empty
 * string is not an answer to it, and the code no longer reads it as one — `manualBioOverride`
 * treats empty and whitespace as «nothing was written». This normalises the rows so the column
 * says on disk what the code says in memory.
 *
 * Where the empties come from: every create path stores the description it was handed into
 * `manual_description` as well (`CASE WHEN $isManual = 1 THEN $description ELSE NULL END`), and
 * an entity created with only a name hands it an empty one. The DM of this campaign types NPC
 * names into the web app *during* a session precisely so the pipeline finds them already in
 * the database — so those rows came out reading «hand-written, and the hand wrote nothing».
 *
 * They were never actually frozen: the pass that runs read the column with `||`, so it
 * regenerated them anyway and their biographies exist. What this repairs is a value that means
 * the wrong thing, on rows where the next reader to take it literally would have locked them
 * empty for good.
 *
 * `is_manual` does not distinguish anything here and is deliberately not consulted: it is true
 * for both «the DM wrote prose» and «the DM made the row», and a first pass of this repair
 * used it as if it meant the first, which left exactly the rows the DM cared about untouched.
 * The editor cannot express the difference either — «I cleared the field» and «I never filled
 * it» are the same gesture and the same empty string.
 */

import { db, initDatabase } from '../db';

const APPLY = process.argv.includes('--apply');
const CAMPAIGN = (() => {
    const i = process.argv.indexOf('--campaign');
    return i >= 0 ? Number.parseInt(process.argv[i + 1], 10) : null;
})();

/** The families whose prose the sync layer can regenerate, and their display name. */
const TABLES: Array<{ table: string; label: string }> = [
    { table: 'npc_dossier', label: 'name' },
    { table: 'location_atlas', label: "macro_location || ' | ' || micro_location" },
    { table: 'factions', label: 'name' },
    { table: 'quests', label: 'title' },
    { table: 'inventory', label: 'item_name' },
    { table: 'artifacts', label: 'name' },
    { table: 'bestiary', label: 'name' },
    { table: 'characters', label: 'character_name' },
];

const hasColumn = (table: string, column: string): boolean =>
    (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>)
        .some(row => row.name === column);

initDatabase();

let blank = 0;
let repaired = 0;

console.log(CAMPAIGN === null ? 'Tutte le campagne.\n' : `Campagna ${CAMPAIGN}.\n`);

for (const { table, label } of TABLES) {
    if (!hasColumn(table, 'manual_description') || !hasColumn(table, 'is_manual')) continue;

    const scope = CAMPAIGN === null ? '' : ' AND campaign_id = ?';
    const args = CAMPAIGN === null ? [] : [CAMPAIGN];

    const rows = db.prepare(`
        SELECT id, campaign_id, ${label} AS etichetta, COALESCE(is_manual, 0) AS is_manual,
               length(COALESCE(description, '')) AS desc_len
        FROM ${table}
        WHERE manual_description IS NOT NULL AND trim(manual_description) = ''${scope}
        ORDER BY campaign_id, id
    `).all(...args) as Array<{ id: number; campaign_id: number; etichetta: string; is_manual: number; desc_len: number }>;

    if (rows.length === 0) continue;
    console.log(`${table}`);

    for (const row of rows) {
        blank += 1;
        const stato = row.desc_len === 0
            ? 'nessuna descrizione: la bio non è mai stata scritta'
            : `descrizione di ${row.desc_len} caratteri, ma congelata`;
        console.log(`  → camp ${row.campaign_id} «${row.etichetta}» — ${stato} (is_manual=${row.is_manual})`);
        if (APPLY) {
            repaired += db.prepare(`UPDATE ${table} SET manual_description = NULL, rag_sync_needed = 1 WHERE id = ?`).run(row.id).changes;
        }
    }
    console.log('');
}

console.log(`${blank} descrizioni manuali vuote da riportare a NULL.`);
console.log(APPLY ? `${repaired} righe scritte.` : '(dry run — rilancia con --apply per scrivere)');
