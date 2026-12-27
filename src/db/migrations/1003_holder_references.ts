/**
 * 1003 — a row that names another entity also references it.
 *
 * Measured on production before this step: 13 of 42 `npc_dossier.last_seen_location` named
 * no place in the atlas, because renaming the place never reached them; `artifacts.owner_id`
 * was empty on 23 of 23 rows, the owner known by name only; `campaigns` and
 * `knowledge_fragments` kept their place as a pair of names.
 *
 * Each of those now carries the id beside the name. The name stays — it is what the prompt
 * and the card print — but it is a copy: the rename cascade rewrites it from the row the id
 * points at.
 *
 * The id is resolved by a trigger on the name rather than by every writer. There are a dozen
 * writers (ingestion, the web edit, merges, repair scripts) and the next one would forget;
 * the trigger is the same expression the backfill below runs, so a row written tomorrow and
 * a row backfilled today are resolved by the same rule. The rule is an exact,
 * case-insensitive match that must be unique — on this data the closest name is not proof —
 * and a name that matches nothing leaves the id NULL for `db:coherence` to report.
 *
 * `artifacts.owner_id` goes: it was never written. The owner is one typed column per family,
 * at most one of them set, chosen by `owner_type`.
 */
import type Database from 'better-sqlite3';
import type { Migration } from './runner';
import { addColumn, addForeignKeys, columnsOf, nullDangling, tableExists } from './helpers';

/** The single atlas row matching `condition`, or NULL when none or several do. */
const atlasWhere = (campaign: string, condition: string) =>
    `(SELECT CASE WHEN COUNT(*) = 1 THEN MIN(a.id) END FROM location_atlas a WHERE a.campaign_id = ${campaign} AND ${condition})`;

const atlasPair = (table: string, macro: string, micro: string) => atlasWhere(`${table}.campaign_id`,
    `lower(a.macro_location) = lower(${table}.${macro}) AND lower(a.micro_location) = lower(${table}.${micro})`);

const uniqueBy = (parent: string, column: string, table: string, value: string) =>
    `(SELECT CASE WHEN COUNT(*) = 1 THEN MIN(p.id) END FROM ${parent} p
       WHERE p.campaign_id = ${table}.campaign_id AND lower(p.${column}) = lower(${table}.${value}))`;

/** A table's id assignments, and the columns whose change re-resolves them. */
export interface Resolver { table: string; key: string; on: string[]; set: string }

const RESOLVERS: Resolver[] = [
    {
        // Written as «Macro - Micro»; one row in production carries the place's short id in
        // brackets after it, which is as exact as the names.
        table: 'npc_dossier', key: 'id', on: ['last_seen_location'],
        set: `last_seen_location_id = ${atlasWhere('npc_dossier.campaign_id',
            `(lower(a.macro_location || ' - ' || a.micro_location) = lower(npc_dossier.last_seen_location)
              OR npc_dossier.last_seen_location LIKE '% [' || a.short_id || ']')`)}`,
    },
    {
        table: 'artifacts', key: 'id', on: ['owner_type', 'owner_name', 'location_macro', 'location_micro'],
        set: [
            `owner_npc_id = CASE WHEN artifacts.owner_type = 'NPC' THEN ${uniqueBy('npc_dossier', 'name', 'artifacts', 'owner_name')} END`,
            `owner_character_id = CASE WHEN artifacts.owner_type = 'PC' THEN ${uniqueBy('characters', 'character_name', 'artifacts', 'owner_name')} END`,
            `owner_faction_id = CASE WHEN artifacts.owner_type = 'FACTION' THEN ${uniqueBy('factions', 'name', 'artifacts', 'owner_name')} END`,
            // A place owner is written as its micro name, inside the macro the artifact is in.
            `owner_location_id = CASE WHEN artifacts.owner_type = 'LOCATION' THEN ${atlasWhere('artifacts.campaign_id',
                `lower(a.micro_location) = lower(artifacts.owner_name)
                 AND lower(a.macro_location) = lower(COALESCE(artifacts.location_macro, a.macro_location))`)} END`,
            `location_id = ${atlasPair('artifacts', 'location_macro', 'location_micro')}`,
        ].join(',\n'),
    },
    {
        table: 'campaigns', key: 'id', on: ['current_macro_location', 'current_micro_location'],
        set: `current_location_id = ${atlasWhere('campaigns.id',
            `lower(a.macro_location) = lower(campaigns.current_macro_location)
             AND lower(a.micro_location) = lower(campaigns.current_micro_location)`)}`,
    },
    {
        table: 'knowledge_fragments', key: 'id', on: ['macro_location', 'micro_location'],
        set: `location_id = ${atlasPair('knowledge_fragments', 'macro_location', 'micro_location')}`,
    },
];

/** Backfills the ids, then keeps them resolved on every insert and every change of `on`. */
export function installResolver(db: Database.Database, resolver: Resolver): void {
    const { table, key, on, set } = resolver;
    db.exec(`UPDATE ${table} SET ${set}`);
    const changed = on.map((column) => `NEW.${column} IS NOT OLD.${column}`).join(' OR ');
    for (const [suffix, event] of [['insert', 'INSERT'], ['update', `UPDATE OF ${on.join(', ')}`]]) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS trg_${table}_refs_${suffix} AFTER ${event} ON ${table}
            ${suffix === 'update' ? `WHEN ${changed}` : ''}
            BEGIN UPDATE ${table} SET ${set} WHERE ${key} = NEW.${key}; END`);
    }
}

const ATLAS = 'location_atlas(id) ON DELETE SET NULL';

export const holderReferences: Migration = {
    version: 1003,
    name: 'holder_references',
    up(db) {
        addColumn(db, 'npc_dossier', 'last_seen_location_id', 'INTEGER');
        addForeignKeys(db, 'npc_dossier', [{ column: 'last_seen_location_id', references: ATLAS }]);

        if (tableExists(db, 'artifacts')) {
            if (columnsOf(db, 'artifacts').includes('owner_id')) db.exec('ALTER TABLE artifacts DROP COLUMN owner_id');
            for (const column of ['owner_npc_id', 'owner_character_id', 'owner_faction_id', 'owner_location_id', 'location_id']) {
                addColumn(db, 'artifacts', column, 'INTEGER');
            }
            nullDangling(db, 'artifacts', 'faction_id', 'factions');
            addForeignKeys(db, 'artifacts', [
                { column: 'owner_npc_id', references: 'npc_dossier(id) ON DELETE SET NULL' },
                { column: 'owner_character_id', references: 'characters(id) ON DELETE SET NULL' },
                { column: 'owner_faction_id', references: 'factions(id) ON DELETE SET NULL' },
                { column: 'owner_location_id', references: ATLAS },
                { column: 'location_id', references: ATLAS },
                { column: 'faction_id', references: 'factions(id) ON DELETE SET NULL' },
            ], {
                checks: ['(owner_npc_id IS NOT NULL) + (owner_character_id IS NOT NULL)'
                    + ' + (owner_faction_id IS NOT NULL) + (owner_location_id IS NOT NULL) <= 1'],
            });
        }

        nullDangling(db, 'factions', 'leader_npc_id', 'npc_dossier');
        nullDangling(db, 'factions', 'headquarters_location_id', 'location_atlas');
        addForeignKeys(db, 'factions', [
            { column: 'leader_npc_id', references: 'npc_dossier(id) ON DELETE SET NULL' },
            { column: 'headquarters_location_id', references: ATLAS },
        ]);

        addColumn(db, 'campaigns', 'current_location_id', 'INTEGER');
        addForeignKeys(db, 'campaigns', [{ column: 'current_location_id', references: ATLAS }]);

        // A fragment belongs to its session: deleting the session takes them along, as the
        // session deletion already does by hand. Cards carry a kind and no session.
        addColumn(db, 'knowledge_fragments', 'location_id', 'INTEGER');
        nullDangling(db, 'knowledge_fragments', 'session_id', 'sessions', 'session_id');
        addForeignKeys(db, 'knowledge_fragments', [
            { column: 'location_id', references: ATLAS },
            { column: 'session_id', references: 'sessions(session_id) ON DELETE CASCADE' },
        ], { after: ['CREATE INDEX IF NOT EXISTS idx_knowledge_location ON knowledge_fragments (location_id)'] });

        for (const resolver of RESOLVERS) {
            if (tableExists(db, resolver.table)) installResolver(db, resolver);
        }
    },
};
