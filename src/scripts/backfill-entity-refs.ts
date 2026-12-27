/**
 * Gives a history row the reference it was written without.
 *
 * Measured across production, the id system works: of six history families, the rows whose
 * `entity_id` resolves and whose name disagrees with it number **zero**. Every orphan is a
 * row written before the column existed — seventeen of them — and those are the only ones a
 * rename can still strand, because a name is all they have.
 *
 * So this fills the reference wherever the name still resolves, and says plainly which rows
 * it cannot: a name that matches nothing is a decision for a person, not for a script that
 * would have to guess which entity was meant.
 *
 *   npm run db:backfill-refs -- --campaign 2
 *   npm run db:backfill-refs -- --all --apply
 */

import { db, initDatabase } from '../db';
import { ENTITY_GRAPH, GRAPH_FAMILIES, type GraphFamily } from '../services/entityGraph';

const has = (table: string, column: string): boolean =>
    (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>)
        .some(row => row.name === column);

function main() {
    const argv = process.argv.slice(2);
    const at = argv.indexOf('--campaign');
    const campaignId = at >= 0 ? Number(argv[at + 1]) : null;
    const apply = argv.includes('--apply');
    if (campaignId === null && !argv.includes('--all')) {
        console.log('Usage: --campaign <id> | --all   [--apply]');
        process.exit(1);
    }

    initDatabase();
    console.log(`${campaignId === null ? 'Tutte le campagne' : `Campagna ${campaignId}`}, ${apply ? 'APPLY' : 'prova a vuoto'}.\n`);

    let filled = 0;
    let stranded = 0;

    for (const family of GRAPH_FAMILIES as GraphFamily[]) {
        const graph = ENTITY_GRAPH[family];
        for (const holder of graph.holders) {
            if (!holder.ref || holder.json || holder.transient) continue;
            if (holder.columns.length !== graph.nameColumns.length) continue;
            if (!has(holder.table, holder.ref)) continue;

            const scoped = campaignId !== null && has(holder.table, 'campaign_id');
            // A polymorphic holder names this family only on its own rows.
            const scope = (scoped ? ' AND x.campaign_id = ?' : '')
                + (holder.where ? ` AND x.${holder.where.column} = '${holder.where.value}'` : '');
            const args = scoped ? [campaignId] : [];
            const sameCampaign = has(holder.table, 'campaign_id') ? 'y.campaign_id = x.campaign_id AND ' : '';
            const match = graph.nameColumns
                .map((column, index) => `lower(y.${column}) = lower(x.${holder.columns[index]})`)
                .join(' AND ');

            const missing = `${holder.table}.${holder.ref}`;
            const recoverable = db.prepare(`
                SELECT COUNT(*) n FROM ${holder.table} x
                WHERE x.${holder.ref} IS NULL${scope}
                  AND EXISTS (SELECT 1 FROM ${graph.table} y WHERE ${sameCampaign}${match})
            `).get(...args) as { n: number };

            const lost = db.prepare(`
                SELECT COUNT(*) n FROM ${holder.table} x
                WHERE x.${holder.ref} IS NULL${scope}
                  AND NOT EXISTS (SELECT 1 FROM ${graph.table} y WHERE ${sameCampaign}${match})
            `).get(...args) as { n: number };

            if (recoverable.n === 0 && lost.n === 0) continue;
            console.log(`— ${missing}: ${recoverable.n} da riempire, ${lost.n} senza un'entità che risponda`);
            filled += recoverable.n;
            stranded += lost.n;

            if (lost.n > 0) {
                const examples = db.prepare(`
                    SELECT ${holder.columns.join(", ' | ', ")} AS name FROM ${holder.table} x
                    WHERE x.${holder.ref} IS NULL${scope}
                      AND NOT EXISTS (SELECT 1 FROM ${graph.table} y WHERE ${sameCampaign}${match})
                    LIMIT 6
                `).all(...args) as Array<{ name: string }>;
                for (const row of examples) console.log(`      «${row.name}»`);
            }

            if (apply && recoverable.n > 0) {
                db.prepare(`
                    UPDATE ${holder.table} AS x SET ${holder.ref} = (
                        SELECT y.id FROM ${graph.table} y WHERE ${sameCampaign}${match}
                    )
                    WHERE x.${holder.ref} IS NULL${scope}
                      AND EXISTS (SELECT 1 FROM ${graph.table} y WHERE ${sameCampaign}${match})
                `).run(...args);
            }
        }
    }

    if (filled === 0 && stranded === 0) console.log('Niente da fare: ogni riga ha già il suo riferimento.');
    console.log(apply
        ? `\nScritto: ${filled} riferimenti riempiti. ${stranded} righe restano senza, e vogliono un occhio umano.`
        : `\nNiente scritto: ${filled} riempibili, ${stranded} da decidere a mano. Rilancia con --apply.`);
}

main();
