import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { ENTITY_GRAPH, GRAPH_FAMILIES, unmappedNameColumns } from '../../../src/services/entityGraph';

/**
 * The map has to describe the database that exists.
 *
 * It is the single declaration two consumers walk — the rename cascade that repairs and the
 * coherence check that verifies — so a table or column renamed out from under it would make
 * both of them quietly stop covering that column. Quietly is how every defect this map exists
 * to prevent behaved, so it is asserted rather than trusted.
 */
describe('the entity graph describes the schema it claims to', () => {
    beforeAll(() => initDatabase());

    const columnsOf = (table: string) =>
        (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>)
            .map(row => row.name);

    it.each(GRAPH_FAMILIES)('%s: its own table and name columns exist', (family) => {
        const spec = ENTITY_GRAPH[family];
        const columns = columnsOf(spec.table);
        expect(columns.length).toBeGreaterThan(0);
        for (const column of spec.nameColumns) expect(columns).toContain(column);
    });

    it.each(GRAPH_FAMILIES)('%s: every table that holds its name exists, with that column', (family) => {
        for (const holder of ENTITY_GRAPH[family].holders) {
            const columns = columnsOf(holder.table);
            expect({ table: holder.table, found: columns.length > 0 })
                .toEqual({ table: holder.table, found: true });
            for (const column of holder.columns) {
                expect({ at: `${holder.table}.${column}`, found: columns.includes(column) })
                    .toEqual({ at: `${holder.table}.${column}`, found: true });
            }
            if (holder.ref) {
                expect({ at: `${holder.table}.${holder.ref}`, found: columns.includes(holder.ref) })
                    .toEqual({ at: `${holder.table}.${holder.ref}`, found: true });
            }
        }
    });

    it('knows how to write every family\'s card back', () => {
        // `timeline` was the exception, and the exception was the defect: `waitingFor` skips
        // a family with no builder, so thirty-one dirty world events on production were
        // invisible to the only pass that would ever have carded them. A family without one
        // is not a family the sweep leaves alone — it is a family the sweep cannot see.
        const without = GRAPH_FAMILIES.filter(family => !ENTITY_GRAPH[family].rebuildCard);
        expect(without).toEqual([]);
    });

    it('reports a name-shaped column nobody declared', () => {
        // This is the property that keeps the map from rotting: a column added later and
        // forgotten becomes a line in a report instead of a defect found from a symptom.
        const unmapped = unmappedNameColumns();
        expect(Array.isArray(unmapped)).toBe(true);
        // The known exclusions are deliberate, so a fresh schema has nothing to say.
        expect(unmapped).toEqual([]);
    });
});
