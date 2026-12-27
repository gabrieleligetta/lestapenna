/**
 * Is the database still in step with itself, and with the Bard's memory?
 *
 * Read-only. It answers five questions that, until now, could only be answered by noticing a
 * symptom months later:
 *
 *   1. which rows name an entity that no longer answers to that name, and whether there is a
 *      reference beside them to recover from;
 *   2. how many entities need their RAG card synchronized (including stale cards);
 *   3. which official cards point at an entity whose name has moved on;
 *   4. which name-shaped columns nobody has declared in `entityGraph.ts`;
 *   5. which name copies no longer match the row their foreign key points at, and whether
 *      `PRAGMA foreign_key_check` finds any broken key at all.
 *
 * The fourth is the one that keeps the other three honest. A column added later and
 * forgotten is invisible to a check that only looks where it was told to look.
 *
 *   npm run db:coherence -- --campaign 2
 *   npm run db:coherence -- --all
 */

import { db, initDatabase } from '../db';
import {
    ENTITY_GRAPH,
    GRAPH_FAMILIES,
    unmappedNameColumns,
    columnExists as has,
    type GraphFamily,
} from '../services/entityGraph';
import type { CrudRow } from '../services/entityDeletion';
import { ENTITY_FAMILIES, type EntityFamily } from '../db/entityFamilies';

const ROWS = process.argv.includes('--rows');
const HEADER = /\[\[OFFICIAL(?: [A-Z ]+?)? RECORD: (.+?)\]\]/;

/** Reference prefix → where the entity's current name lives. */
const REF_TABLES: Record<string, { table: string; name: string }> = Object.fromEntries(
    (Object.values(ENTITY_FAMILIES) as EntityFamily[]).map((family) => [
        family.ref, { table: family.table, name: family.nameColumns.join(" || ' - ' || ") },
    ]),
);

interface Finding {
    at: string;
    rows: number;
    recoverable: number;
    /** The rows themselves, with what they might have meant. Filled only by `--rows`. */
    samples?: string[];
    /** A deliberate snapshot: reported apart, because it is information and not a defect. */
    frozen: boolean;
    note?: string;
}

/**
 * Rows whose name resolves to nothing.
 *
 * `recoverable` is the half that still carries a reference: those can be repaired without
 * asking anybody, because the id says which entity they meant. The rest need a human, which
 * is why they are counted separately rather than lumped into one alarming number.
 */
function danglingNames(campaignId: number | null, family: GraphFamily): Finding[] {
    const graph = ENTITY_GRAPH[family];
    const findings: Finding[] = [];

    for (const holder of graph.holders) {
        if (holder.json || holder.transient) continue;
        if (!has(holder.table, holder.columns[0])) continue;

        // `campaign_media_subject` is keyed on the media, not the campaign: a holder without
        // the column cannot be narrowed, so it is reported whole rather than skipped.
        const scoped = campaignId !== null && has(holder.table, 'campaign_id');
        const scope = scoped ? ' AND x.campaign_id = ?' : '';
        const args = scoped ? [campaignId] : [];
        // A holder keyed on a different shape than the entity's own name cannot be compared
        // column by column; those are reported by the card check instead.
        if (holder.columns.length !== graph.nameColumns.length) continue;

        const match = graph.nameColumns
            .map((column, index) => `lower(y.${column}) = lower(x.${holder.columns[index]})`)
            .join(' AND ');
        const notEmpty = holder.columns.map(column => `COALESCE(x.${column}, '') <> ''`).join(' AND ');
        const where = holder.where ? ` AND x.${holder.where.column} = '${holder.where.value}'` : '';
        const sameCampaign = has(holder.table, 'campaign_id') ? 'y.campaign_id = x.campaign_id AND ' : '';

        const sql = `
            SELECT COUNT(*) AS rows,
                   SUM(CASE WHEN ${holder.ref ? `x.${holder.ref} IS NOT NULL` : '0'} THEN 1 ELSE 0 END) AS recoverable
            FROM ${holder.table} x
            WHERE ${notEmpty}${where}${scope}
              AND NOT EXISTS (SELECT 1 FROM ${graph.table} y WHERE ${sameCampaign}${match})
        `;
        const row = db.prepare(sql).get(...args) as { rows: number; recoverable: number | null };
        if (row.rows > 0) {
            findings.push({
                at: `${holder.table}.${holder.columns.join('+')}`,
                rows: row.rows,
                recoverable: row.recoverable ?? 0,
                frozen: holder.frozen === true,
                note: holder.ref ? undefined : 'nessun riferimento accanto',
                samples: ROWS
                    ? danglingRows(family, holder, `${notEmpty}${where}${scope}`, sameCampaign, match, args)
                    : undefined,
            });
        }
    }
    return findings;
}

/**
 * The dangling rows themselves, each with the live names it might have meant.
 *
 * A count says «sixteen» and leaves a person nothing to do. These rows are the ones the
 * reference cannot repair — nobody wrote an id next to them — so the only way through is to
 * read them, and reading them needs the row, its context, and what is near it in the table
 * it no longer points at.
 */
function danglingRows(
    family: GraphFamily,
    holder: { table: string; columns: readonly string[] },
    where: string,
    sameCampaign: string,
    match: string,
    args: unknown[],
): string[] {
    const graph = ENTITY_GRAPH[family];
    const context = ['event', 'description', 'reason', 'session_id']
        .find(column => has(holder.table, column));
    const columns = ['x.id', ...holder.columns.map(c => `x.${c}`), ...(context ? [`x.${context}`] : [])];

    const rows = db.prepare(`
        SELECT ${columns.join(', ')} FROM ${holder.table} x
        WHERE ${where} AND NOT EXISTS (SELECT 1 FROM ${graph.table} y WHERE ${sameCampaign}${match})
        ORDER BY x.id LIMIT 40
    `).all(...args) as Array<Record<string, unknown>>;

    // Every live name of the family, to say what the row was probably reaching for.
    const live = (db.prepare(
        `SELECT ${graph.nameColumns.join(" || ' | ' || ")} AS name FROM ${graph.table}`
        + (has(graph.table, 'campaign_id') && args.length > 0 ? ' WHERE campaign_id = ?' : ''),
    ).all(...(has(graph.table, 'campaign_id') ? args : [])) as Array<{ name: string }>)
        .map(row => String(row.name ?? '')).filter(Boolean);

    return rows.map(row => {
        const wanted = holder.columns.map(column => String(row[column] ?? '')).join(' | ');
        const near = live.filter(name => close(name, wanted)).slice(0, 5);
        const tail = context && row[context] ? `  — ${String(row[context]).slice(0, 70)}` : '';
        return `#${row.id} «${wanted}»${tail}\n          vicini: ${near.length > 0 ? near.join(' · ') : '—'}`;
    });
}

/**
 * Near enough to be worth a person's glance.
 *
 * One contains the other, they open the same way, or they share a word worth sharing. The
 * last one is what finds a rename that rewrote the phrase rather than extending it —
 * «Stivali Magici» and «Stivali della Pressione Magica» have no common prefix.
 */
function close(candidate: string, wanted: string): boolean {
    const a = candidate.toLowerCase();
    const b = wanted.toLowerCase();
    if (!a || !b) return false;
    if (a.includes(b) || b.includes(a) || a.slice(0, 4) === b.slice(0, 4)) return true;

    const words = (text: string) => new Set(
        text.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .split(/[^a-z0-9]+/).filter(word => word.length >= 4),
    );
    const theirs = words(a);
    return [...words(b)].some(word => theirs.has(word));
}

function dirtyCount(family: GraphFamily, campaignId: number | null): number | null {
    const table = ENTITY_GRAPH[family].table;
    if (!has(table, 'rag_sync_needed')) return null;
    const scope = campaignId === null || !has(table, 'campaign_id') ? '' : ' AND campaign_id = ?';
    const args = campaignId === null || !has(table, 'campaign_id') ? [] : [campaignId];
    return (db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE rag_sync_needed = 1${scope}`)
        .get(...args) as { n: number }).n;
}

/** Official cards whose header names something its reference no longer does. */
function detachedCards(campaignId: number | null): string[] {
    const scope = campaignId === null ? '' : 'campaign_id = ? AND ';
    const args = campaignId === null ? [] : [campaignId];
    const cards = db.prepare(
        `SELECT id, campaign_id, content, associated_entity_ids refs FROM knowledge_fragments
         WHERE ${scope}content LIKE '[[OFFICIAL%'`,
    ).all(...args) as Array<{ id: number; campaign_id: number; content: string; refs: string | null }>;

    const detached: string[] = [];
    for (const card of cards) {
        const header = HEADER.exec(card.content);
        if (!header) continue;
        const subject = header[1].trim();
        const ref = String(card.refs ?? '').split(',').map(part => part.trim())
            .find(part => REF_TABLES[part.split(':')[0]]);
        if (!ref) continue;

        const [kind, id] = ref.split(':');
        const family = REF_TABLES[kind];
        const row = db.prepare(`SELECT ${family.name} AS n FROM ${family.table} WHERE id = ?`)
            .get(id) as { n: string } | undefined;
        if (!row) { detached.push(`c${card.campaign_id} ${ref} non esiste più — la scheda dice «${subject}»`); continue; }
        if (String(row.n).trim().toLowerCase() !== subject.toLowerCase()) {
            detached.push(`c${card.campaign_id} ${ref} ora si chiama «${row.n}» — la scheda dice «${subject}»`);
        }
    }
    return detached;
}

/**
 * Sessions whose per-act writer output is still on disk.
 *
 * `session_summary_checkpoints` is kept until the session is deleted, the janitor sweeps it
 * or somebody forces a regeneration — so an evening ingested months ago may still be able to
 * say what act three said, which is the only way to give its chunks a place and a time
 * without paying the writer again.
 */
function sessionActCheckpoints(campaignId: number | null): Array<{ session_id: string; acts: number }> {
    return db.prepare(`
        SELECT c.session_id, COUNT(*) AS acts
        FROM session_summary_checkpoints c JOIN sessions s ON s.session_id = c.session_id
        WHERE c.role = 'writer' ${campaignId === null ? '' : 'AND s.campaign_id = ?'}
        GROUP BY c.session_id ORDER BY c.session_id
    `).all(...(campaignId === null ? [] : [campaignId])) as Array<{ session_id: string; acts: number }>;
}

/**
 * Name copies checked against the row their key points at.
 *
 * Since migrations 1002–1005 a holder with a foreign key is found by id, and the name beside it
 * is a copy the rename cascade keeps current. `stale` copies differ from the row — a rename that
 * did not reach them; `unlinked` rows carry a name and no key — nothing in the family answers to
 * that name, and choosing one is a decision for a human.
 */
function nameCopies(campaignId: number | null): Array<{ at: string; stale: number; unlinked: number; samples: string[] }> {
    const out: Array<{ at: string; stale: number; unlinked: number; samples: string[] }> = [];
    for (const family of GRAPH_FAMILIES) {
        const graph = ENTITY_GRAPH[family];
        for (const holder of graph.holders) {
            if (!holder.ref || holder.json || holder.transient || holder.frozen) continue;
            const keyed = (db.prepare(`SELECT "from", "table" FROM pragma_foreign_key_list('${holder.table}')`).all() as Array<{ from: string; table: string }>)
                .some(key => key.from === holder.ref && key.table === graph.table);
            if (!keyed) continue;

            const where: string[] = [];
            const args: unknown[] = [];
            if (holder.where) { where.push(`x.${holder.where.column} = ?`); args.push(holder.where.value); }
            if (campaignId !== null) {
                where.push(has(holder.table, 'campaign_id') ? 'x.campaign_id = ?' : 'y.campaign_id = ?');
                args.push(campaignId);
            }
            const filter = where.length ? ` AND ${where.join(' AND ')}` : '';
            const cached = holder.columns.map((column, i) => `x.${column} AS __copy${i}`).join(', ');

            const linked = db.prepare(`SELECT ${cached}, y.* FROM ${holder.table} x JOIN ${graph.table} y ON y.id = x.${holder.ref}
                WHERE 1 = 1${filter}`).all(...args) as CrudRow[];
            const samples: string[] = [];
            let stale = 0;
            for (const row of linked) {
                const spelled = holder.spell ? holder.spell(row) : graph.nameColumns.map(column => String(row[column] ?? ''));
                const copy = holder.columns.map((_, i) => String(row[`__copy${i}`] ?? ''));
                if (copy.some((value, i) => value.toLowerCase() !== spelled[i].toLowerCase())) {
                    stale++;
                    if (samples.length < 5) samples.push(`«${copy.join(' | ')}» → «${spelled.join(' | ')}»`);
                }
            }

            // No join here, so a holder without its own campaign column is counted across campaigns.
            const own: string[] = [];
            const ownArgs: unknown[] = [];
            if (holder.where) { own.push(`x.${holder.where.column} = ?`); ownArgs.push(holder.where.value); }
            if (campaignId !== null && has(holder.table, 'campaign_id')) { own.push('x.campaign_id = ?'); ownArgs.push(campaignId); }
            const unlinked = (db.prepare(`SELECT COUNT(*) n FROM ${holder.table} x WHERE x.${holder.ref} IS NULL
                AND COALESCE(x.${holder.columns[0]}, '') <> ''${own.map(clause => ` AND ${clause}`).join('')}`)
                .get(...ownArgs) as { n: number }).n;
            if (stale || unlinked) out.push({ at: `${family}: ${holder.table}.${holder.columns.join('+')} → ${holder.ref}`, stale, unlinked, samples });
        }
    }
    return out;
}

/** What `PRAGMA foreign_key_check` finds, by table and parent. Must be empty: the boot checks it. */
function brokenKeys(): Array<{ at: string; rows: number }> {
    const counts = new Map<string, number>();
    for (const row of db.prepare('PRAGMA foreign_key_check').all() as Array<{ table: string; parent: string }>) {
        const at = `${row.table} → ${row.parent}`;
        counts.set(at, (counts.get(at) ?? 0) + 1);
    }
    return [...counts].map(([at, rows]) => ({ at, rows }));
}

function main() {
    const argv = process.argv.slice(2);
    const at = argv.indexOf('--campaign');
    const campaignId = at >= 0 ? Number(argv[at + 1]) : null;
    if (campaignId === null && !argv.includes('--all')) {
        console.log('Usage: --campaign <id> | --all');
        process.exit(1);
    }

    initDatabase();
    console.log(campaignId === null ? 'Tutte le campagne.\n' : `Campagna ${campaignId}.\n`);

    const all = GRAPH_FAMILIES.flatMap(family =>
        danglingNames(campaignId, family).map(finding => ({ family, ...finding })));
    const line = (f: typeof all[number]) => {
        const recoverable = f.recoverable > 0
            ? `${f.recoverable} recuperabili dal riferimento`
            : (f.note ?? 'nessuna recuperabile');
        return `  ${String(f.rows).padStart(5)}  ${f.family}: ${f.at}  (${recoverable})`;
    };

    console.log('NOMI CHE NON RISOLVONO PIÙ');
    const live = all.filter(f => !f.frozen);
    for (const finding of live) {
        console.log(line(finding));
        for (const sample of finding.samples ?? []) console.log(`        ${sample}`);
    }
    if (live.length === 0) console.log('  nessuno.');
    const dangling = live.reduce((total, f) => total + f.rows, 0);

    const frozen = all.filter(f => f.frozen);
    if (frozen.length > 0) {
        console.log('\nCONGELATI ALLA REGISTRAZIONE (informativo: dicono cosa era vero allora)');
        for (const finding of frozen) console.log(line(finding));
    }

    console.log('\nDA SINCRONIZZARE CON IL RAG (la scheda precedente può ancora esistere)');
    let dirty = 0;
    for (const family of GRAPH_FAMILIES) {
        const n = dirtyCount(family, campaignId);
        if (n) { dirty += n; console.log(`  ${String(n).padStart(5)}  ${family}`); }
    }
    if (dirty === 0) console.log('  nessuna.');

    console.log('\nSCHEDE STACCATE DALLA LORO ENTITÀ');
    const detached = detachedCards(campaignId);
    for (const line of detached) console.log(`  ✗ ${line}`);
    if (detached.length === 0) console.log('  nessuna.');

    console.log('\nSERATE RI-SPEZZETTABILI SENZA RICOMPRARE LO SCRITTORE');
    // A fragment's place and time are the evening's first place and the evening's start,
    // for every chunk. Fixing that means chunking act by act — and an act's narrative is
    // only recoverable for a session whose writer checkpoints are still here. This says for
    // how many of them that is true; the rest can only have the wrong place removed.
    for (const row of sessionActCheckpoints(campaignId)) {
        console.log(`  ${String(row.acts).padStart(5)} atti  ${row.session_id}`);
    }
    const withActs = sessionActCheckpoints(campaignId).length;
    if (withActs === 0) console.log('  nessuna: i checkpoint dello scrittore non ci sono più.');

    console.log('\nCOLONNE NON DICHIARATE IN entityGraph.ts');
    const unmapped = unmappedNameColumns();
    for (const column of unmapped) console.log(`  ? ${column}`);
    if (unmapped.length === 0) console.log('  nessuna.');

    console.log('\nCOPIE DEL NOME CONTRO LA RIGA A CUI PUNTA LA CHIAVE');
    const copies = nameCopies(campaignId);
    for (const copy of copies) {
        console.log(`  ${copy.at}: ${copy.stale} copie vecchie, ${copy.unlinked} nomi senza chiave`);
        for (const sample of copy.samples) console.log(`        ${sample}`);
    }
    if (copies.length === 0) console.log('  tutte allineate.');
    const stale = copies.reduce((total, copy) => total + copy.stale, 0);

    console.log('\nCHIAVI ROTTE (PRAGMA foreign_key_check)');
    const broken = brokenKeys();
    for (const key of broken) console.log(`  ✗ ${String(key.rows).padStart(5)}  ${key.at}`);
    if (broken.length === 0) console.log('  nessuna.');

    console.log(`\nTotale: ${dangling} nomi appesi, ${stale} copie vecchie, ${broken.length} chiavi rotte, ${dirty} entità da sincronizzare, ${detached.length} schede staccate, ${unmapped.length} colonne non dichiarate.`);
}

main();
