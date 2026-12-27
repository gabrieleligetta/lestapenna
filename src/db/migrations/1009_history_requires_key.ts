/**
 * 1009 — a history row says whose it is.
 *
 * Since 1002 every history row carries a foreign key to its entity, but the key could still be
 * NULL: a writer that named an entity nobody had recorded wrote the row anyway, filed under a
 * name that pointed nowhere. Those rows were invisible to the entity's page and to its
 * alignment, and a later rename could adopt them by name — or not. The code no longer writes
 * one (events naming an unknown entity are logged and skipped); this makes it a rule of the
 * database rather than a habit of the code.
 *
 * Reading a history by its key alone needs the rows to have one, and some named an entity that
 * was never linked to them: measured on production, 12 rows of 14, shown on the entity's page
 * only by a fallback on the name that is gone. They get their key here, under the rule 1003
 * uses: an exact, case-insensitive match that must be unique. A row that names nothing, or two
 * entities, keeps a NULL key for `db:coherence` to report: nothing proves what it meant.
 *
 * Not `inventory_history`: an item the party spent without it ever being declared is still
 * worth a line. Not `location_history`: it is the party's travel log, the places as the table
 * declared them, whether or not the atlas has an entry yet.
 *
 * The list is literal on purpose: a shipped step must not change when the code around it does.
 */
import type { Migration } from './runner';
import { tableExists } from './helpers';

const KEYED: ReadonlyArray<[table: string, key: string]> = [
    ['npc_history', 'entity_id'],
    ['atlas_history', 'location_id'],
    ['faction_history', 'entity_id'],
    ['quest_history', 'entity_id'],
    ['artifact_history', 'entity_id'],
    ['bestiary_history', 'entity_id'],
    ['character_history', 'character_id'],
];

/** Where each history finds its entity: key, parent, and [history column, parent column] pairs. */
const NAMED: ReadonlyArray<[table: string, key: string, parent: string, names: ReadonlyArray<[string, string]>]> = [
    ['npc_history', 'entity_id', 'npc_dossier', [['npc_name', 'name']]],
    ['atlas_history', 'location_id', 'location_atlas', [['macro_location', 'macro_location'], ['micro_location', 'micro_location']]],
    ['faction_history', 'entity_id', 'factions', [['faction_name', 'name']]],
    ['quest_history', 'entity_id', 'quests', [['quest_title', 'title']]],
    ['artifact_history', 'entity_id', 'artifacts', [['artifact_name', 'name']]],
    ['bestiary_history', 'entity_id', 'bestiary', [['monster_name', 'name']]],
    ['character_history', 'character_id', 'characters', [['character_name', 'character_name']]],
    ['inventory_history', 'entity_id', 'inventory', [['item_name', 'item_name']]],
];

export const historyRequiresKey: Migration = {
    version: 1009,
    name: 'history_requires_key',
    up(db) {
        for (const [table, key, parent, names] of NAMED) {
            if (!tableExists(db, table) || !tableExists(db, parent)) continue;
            const match = names.map(([own, theirs]) => `lower(p.${theirs}) = lower(${table}.${own})`).join(' AND ');
            db.exec(`UPDATE ${table} SET ${key} = (
                    SELECT CASE WHEN COUNT(*) = 1 THEN MIN(p.id) END FROM ${parent} p
                    WHERE p.campaign_id = ${table}.campaign_id AND ${match})
                WHERE ${key} IS NULL`);
        }
        for (const [table, key] of KEYED) {
            if (!tableExists(db, table)) continue;
            db.exec(`CREATE TRIGGER IF NOT EXISTS trg_${table}_requires_key BEFORE INSERT ON ${table}
                WHEN NEW.${key} IS NULL
                BEGIN SELECT RAISE(ABORT, '${table}: a history row needs its ${key}'); END`);
        }
    },
};
