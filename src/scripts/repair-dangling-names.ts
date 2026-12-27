/**
 * One-shot: the sixteen rows whose name points at nothing, decided one at a time.
 *
 * Fourteen were decidable from the evidence. The last two were not, and were decided by the
 * DM — because a guess here is indistinguishable from a fact afterwards, and on one of them
 * the nearest name was the wrong one.
 *
 *   npm run db:repair-dangling -- --campaign 2            # dry run: every decision, checked
 *   npm run db:repair-dangling -- --campaign 2 --apply
 *
 * **Why by hand.** These are the rows `db:backfill-refs` cannot help: nobody wrote an id
 * beside them, so the only evidence left is the name, the event text under it, and what the
 * entity table holds now. That is a reading, not a rule — «Tassello dorato» is «Disco
 * laminato in oro» because the row's own description says *disco di pietra con laminatura
 * dorata*, and no similarity score was going to establish that.
 *
 * Every decision below is checked twice before it writes: the row must still say what it
 * said when it was read (`was`), and the new name must exist in the entity table it is
 * supposed to point at. A production that moved under this script refuses it rather than
 * writing a second wrong name over the first.
 *
 * A row nobody can decide belongs in `LEFT_ALONE`, with the evidence that stopped it,
 * rather than in `DECISIONS` with a plausible name. That list is empty today.
 */

import { db } from '../db/client';
import { initDatabase } from '../db/schema';

const APPLY = process.argv.includes('--apply');
const CAMPAIGN = (() => {
    const i = process.argv.indexOf('--campaign');
    return i >= 0 ? Number.parseInt(process.argv[i + 1], 10) : 2;
})();

interface Decision {
    table: string;
    id: number;
    /** What the row says now. The write is refused if it says anything else. */
    was: Record<string, string>;
    set: Record<string, string | null>;
    /** Where the new name has to exist for the row to point at something again. */
    verify?: { table: string; columns: string[] };
    why: string;
}

const DECISIONS: Decision[] = [
    {
        table: 'quest_history', id: 35,
        was: { quest_title: 'Indagine su Pestum e Bellum' },
        set: { quest_title: 'Indagare su Pestum e Bellum' },
        verify: { table: 'quests', columns: ['title'] },
        why: 'la quest è stata rinominata: stesso oggetto, «Indagine» → «Indagare»',
    },
    {
        table: 'inventory_history', id: 74,
        was: { item_name: 'Pozione di cura ferite leggere' },
        set: { item_name: 'Pozione di Cura Leggera' },
        verify: { table: 'inventory', columns: ['item_name'] },
        why: 'la scheda viva è «Pozione di Cura Leggera»; «cura ferite leggere» è la vecchia dicitura',
    },
    {
        table: 'inventory_history', id: 79,
        was: { item_name: 'Pozione di cura ferite leggere' },
        set: { item_name: 'Pozione di Cura Leggera' },
        verify: { table: 'inventory', columns: ['item_name'] },
        why: 'come #74, stessa pozione in una seconda sessione',
    },
    {
        table: 'inventory_history', id: 76,
        was: { item_name: 'Tassello dorato' },
        set: { item_name: 'Disco laminato in oro' },
        verify: { table: 'inventory', columns: ['item_name'] },
        why: 'la riga stessa lo descrive: «Disco di pietra con laminatura dorata»',
    },
    {
        table: 'inventory_history', id: 77,
        was: { item_name: 'Tassello argentato' },
        set: { item_name: 'Disco laminato in argento' },
        verify: { table: 'inventory', columns: ['item_name'] },
        why: 'la riga stessa lo descrive: «Disco di pietra con laminatura argentata»',
    },
    {
        table: 'inventory_history', id: 81,
        was: { item_name: 'Disco di pietra dorato' },
        set: { item_name: 'Disco laminato in oro' },
        verify: { table: 'inventory', columns: ['item_name'] },
        why: 'stesso disco di #76, chiamato in un terzo modo',
    },
    {
        table: 'inventory_history', id: 82,
        was: { item_name: 'Disco di pietra argentato' },
        set: { item_name: 'Disco laminato in argento' },
        verify: { table: 'inventory', columns: ['item_name'] },
        why: 'stesso disco di #77, chiamato in un terzo modo',
    },
    {
        table: 'inventory_history', id: 89,
        was: { item_name: 'Stivali Pressione Magica' },
        set: { item_name: 'Stivali della Pressione Magica' },
        verify: { table: 'inventory', columns: ['item_name'] },
        why: 'stesso nome senza l\'articolo, e la descrizione combacia (distribuiscono il peso)',
    },
    {
        table: 'bestiary_history', id: 80,
        was: { monster_name: 'Larve umanoidi' },
        set: { monster_name: 'Costrutti Umanoidi di Larve' },
        verify: { table: 'bestiary', columns: ['name'] },
        why: 'la riga descrive creature bipedi di vermi: è il costrutto umanoide, non l\'amalgama',
    },
    {
        table: 'bestiary_history', id: 81,
        was: { monster_name: 'Creatura Larvale' },
        set: { monster_name: 'Costrutti Umanoidi di Larve' },
        verify: { table: 'bestiary', columns: ['name'] },
        why: 'descrizione identica a #80: «figure umanoidi composte da un ammasso di vermi»',
    },
    {
        table: 'artifacts', id: 19,
        was: { location_macro: 'Famine', location_micro: 'Rifugio' },
        set: { location_micro: 'Rifugio della Chiesa' },
        verify: { table: 'location_atlas', columns: ['macro_location', 'micro_location'] },
        why: 'l\'atlante di Famine ha un solo Rifugio, ed è quello della Chiesa',
    },
    {
        // Not a rename: the column is being used to say «with the party», which is not a
        // place. Where an artifact *is* has an owner column; a place it never was in should
        // not be invented to fill this one.
        table: 'artifacts', id: 28,
        was: { location_macro: 'Caelum', location_micro: 'Inventario del party' },
        set: { location_macro: null, location_micro: null },
        why: '«Inventario del party» non è un luogo: la colonna resta vuota',
    },
    {
        table: 'artifacts', id: 32,
        was: { location_macro: 'Pestum', location_micro: 'In possesso del party' },
        set: { location_macro: null, location_micro: null },
        why: '«In possesso del party» non è un luogo: la colonna resta vuota',
    },
    {
        // Not a dangling name either: the name resolves perfectly, just not among the
        // characters. `owner_type` said PC, and the report looks for a PC — so a correct
        // name was reported as broken because the row was filed under the wrong kind of
        // owner. The dry run of 13-09-2026 is what settled it: «Reduci» exists in
        // `factions.name`, and nowhere else.
        table: 'artifacts', id: 20,
        was: { owner_name: 'Reduci', owner_type: 'PC' },
        set: { owner_type: 'FACTION' },
        verify: { table: 'factions', columns: ['name'] },
        why: '«Reduci» è una fazione, non un personaggio: sbagliato il tipo, non il nome',
    },
    // The last two, decided by the DM on 2026-09-13 — the only person who could. The row's
    // own description argued against both, and that is exactly the case where a script must
    // stop and ask instead of picking the nearest string.
    {
        table: 'inventory_history', id: 83,
        was: { item_name: 'Lettera del governo' },
        set: { item_name: 'Lettera su rovine antiche' },
        verify: { table: 'inventory', columns: ['item_name'] },
        why: 'il DM: il documento del governo è quello sulle rovine antiche, non la lettera imperiale',
    },
    {
        table: 'inventory_history', id: 84,
        was: { item_name: 'Stivali Magici' },
        set: { item_name: 'Stivali della Pressione Magica' },
        verify: { table: 'inventory', columns: ['item_name'] },
        why: 'il DM: stesso paio — «in cuoio» era la descrizione approssimativa di prima dell\'identificazione',
    },
];

/**
 * Rows read and deliberately not decided.
 *
 * Empty now, and kept because it is the half of this script that matters: two rows sat here
 * until the DM answered them, and neither answer was the nearest string. #83 read «prova per
 * l'Imperatore» and the nearest live name was «Lettera dell'Imperatore parzialmente
 * distrutta» — the wrong one.
 */
const LEFT_ALONE: Array<{ table: string; id: number; name: string; why: string }> = [];

/** Where a name actually lives, asked of every table that holds one. */
function whereElse(value: string): string[] {
    const candidates: Array<[string, string]> = [
        ['npc_dossier', 'name'], ['characters', 'character_name'], ['factions', 'name'],
        ['quests', 'title'], ['inventory', 'item_name'], ['bestiary', 'name'],
        ['artifacts', 'name'], ['location_atlas', 'micro_location'],
    ];
    return candidates.filter(([table, column]) => {
        const row = db.prepare(
            `SELECT COUNT(*) AS n FROM ${table} WHERE campaign_id = ? AND lower(${column}) = lower(?)`,
        ).get(CAMPAIGN, value) as { n: number };
        return row.n > 0;
    }).map(([table, column]) => `${table}.${column}`);
}

function exists({ verify, set, was }: Decision): boolean {
    if (!verify) return true;
    // The row's columns and the target's are matched by position, and a multi-column target
    // is checked as a whole: the new micro has to belong to the macro the row already
    // carries, not to some other one. A column the decision leaves alone contributes what
    // the row already says.
    const keys = Object.keys(was);
    const values = verify.columns.map((_, index) => String(set[keys[index]] ?? was[keys[index]]));
    const where = verify.columns.map(column => `lower(${column}) = lower(?)`).join(' AND ');
    const row = db.prepare(
        `SELECT COUNT(*) AS n FROM ${verify.table} WHERE campaign_id = ? AND ${where}`,
    ).get(CAMPAIGN, ...values) as { n: number };
    return row.n > 0;
}

initDatabase();
console.log(`Campagna ${CAMPAIGN} — ${DECISIONS.length} decisioni, ${LEFT_ALONE.length} righe lasciate stare.\n`);

let applied = 0;
let refused = 0;
for (const decision of DECISIONS) {
    const row = db.prepare(`SELECT * FROM ${decision.table} WHERE id = ?`).get(decision.id) as Record<string, unknown> | undefined;
    const label = `${decision.table} #${decision.id}`;

    if (!row) { console.log(`  ✗ ${label}: la riga non c'è più.`); refused += 1; continue; }

    const moved = Object.entries(decision.was).find(([column, value]) => String(row[column] ?? '') !== value);
    if (moved) {
        console.log(`  ✗ ${label}: ${moved[0]} dice «${String(row[moved[0]] ?? '')}», non «${moved[1]}». Non tocco.`);
        refused += 1;
        continue;
    }
    if (!exists(decision)) {
        console.log(`  ✗ ${label}: il bersaglio non esiste in ${decision.verify?.table}. Non tocco.`);
        refused += 1;
        continue;
    }

    const change = Object.entries(decision.set)
        .map(([column, value]) => `${column}: «${String(row[column] ?? '')}» → ${value === null ? 'NULL' : `«${value}»`}`)
        .join(', ');
    console.log(`  ✓ ${label}  ${change}\n      ${decision.why}`);

    if (APPLY) {
        const columns = Object.keys(decision.set);
        db.prepare(`UPDATE ${decision.table} SET ${columns.map(c => `${c} = ?`).join(', ')} WHERE id = ?`)
            .run(...columns.map(c => decision.set[c]), decision.id);
        applied += 1;
    }
}

console.log('\nLASCIATE STARE');
for (const row of LEFT_ALONE) {
    console.log(`  · ${row.table} #${row.id} «${row.name}»\n      ${row.why}`);
    const elsewhere = whereElse(row.name.split(' (')[0]);
    if (elsewhere.length > 0) console.log(`      quel nome esiste in: ${elsewhere.join(', ')}`);
}

console.log(`\n${APPLY ? `${applied} righe riparate` : 'dry run'}, ${refused} rifiutate.`);
if (!APPLY) console.log('(rilancia con --apply per scrivere)');
