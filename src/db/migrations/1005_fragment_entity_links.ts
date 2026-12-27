/**
 * 1005 — which entities a memory fragment is about, as rows.
 *
 * `knowledge_fragments.associated_entity_ids` is a comma-separated list of typed references
 * (`npc:59,loc:12`): 456 of 728 fragments in production carry one, 1053 references, all but
 * six pointing at a row that exists. Every reader matched it with `INSTR` over the whole
 * table, and nothing could declare what it points at.
 *
 * `knowledge_fragment_entity` holds one row per reference, kept by triggers from the list —
 * the list stays what every writer writes (ingestion, merges, repairs), the table is what the
 * readers query and what the foreign keys guard. `ref` keeps the reference as written, so a
 * fragment is still found by the reference of an entity being merged or deleted while that
 * happens; the typed columns point at the row, `SET NULL` when it goes.
 *
 * `associated_npc_ids`, the older NPC-only list, is empty on every row in production and
 * goes. `associated_npcs` stays: it is the names, a copy the rename cascade keeps current.
 */
import type { Migration } from './runner';
import { columnsOf, tableExists } from './helpers';

/** Reference prefix → the table its id points at, and the link column holding it. */
const TYPES: Array<[prefix: string, parent: string, column: string]> = [
    ['npc', 'npc_dossier', 'npc_id'],
    ['pc', 'characters', 'character_id'],
    ['loc', 'location_atlas', 'location_id'],
    ['quest', 'quests', 'quest_id'],
    ['item', 'inventory', 'item_id'],
    ['monster', 'bestiary', 'monster_id'],
    ['faction', 'factions', 'faction_id'],
    ['artifact', 'artifacts', 'artifact_id'],
];

const REF = 'trim(j.value)';
const PREFIX = `substr(${REF}, 1, instr(${REF}, ':') - 1)`;
const ID = `CAST(substr(${REF}, instr(${REF}, ':') + 1) AS INTEGER)`;

/**
 * The links of fragment `f` (a row alias, or NEW), from its list: well-formed references,
 * once each. `from` is what precedes the list in the FROM clause, for the backfill.
 */
const linksOf = (f: string, from = '') => `
    INSERT INTO knowledge_fragment_entity (fragment_id, ref, ${TYPES.map(([, , column]) => column).join(', ')})
    SELECT DISTINCT ${f}.id, ${REF}, ${TYPES.map(([prefix, parent]) =>
        `CASE WHEN ${PREFIX} = '${prefix}' THEN (SELECT p.id FROM ${parent} p WHERE p.id = ${ID} AND p.campaign_id = ${f}.campaign_id) END`).join(', ')}
    FROM ${from}json_each('["' || replace(replace(${f}.associated_entity_ids, '"', ''), ',', '","') || '"]') j
    WHERE instr(${REF}, ':') > 1`;

export const fragmentEntityLinks: Migration = {
    version: 1005,
    name: 'fragment_entity_links',
    up(db) {
        if (!tableExists(db, 'knowledge_fragments')) return;

        db.exec(`CREATE TABLE IF NOT EXISTS knowledge_fragment_entity (
            fragment_id INTEGER NOT NULL REFERENCES knowledge_fragments(id) ON DELETE CASCADE,
            ref TEXT NOT NULL,
            ${TYPES.map(([, parent, column]) => `${column} INTEGER REFERENCES ${parent}(id) ON DELETE SET NULL`).join(',\n            ')},
            PRIMARY KEY (fragment_id, ref),
            CHECK (${TYPES.map(([, , column]) => `(${column} IS NOT NULL)`).join(' + ')} <= 1)
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_fragment_entity_ref ON knowledge_fragment_entity (ref)');

        db.exec('DELETE FROM knowledge_fragment_entity');
        db.exec(`${linksOf('f', 'knowledge_fragments f, ')} AND f.associated_entity_ids IS NOT NULL`);

        db.exec(`CREATE TRIGGER IF NOT EXISTS trg_fragment_entity_insert AFTER INSERT ON knowledge_fragments
            WHEN NEW.associated_entity_ids IS NOT NULL
            BEGIN ${linksOf('NEW')}; END`);
        db.exec(`CREATE TRIGGER IF NOT EXISTS trg_fragment_entity_update AFTER UPDATE OF associated_entity_ids ON knowledge_fragments
            WHEN NEW.associated_entity_ids IS NOT OLD.associated_entity_ids
            BEGIN
                DELETE FROM knowledge_fragment_entity WHERE fragment_id = NEW.id;
                ${linksOf('NEW')};
            END`);

        if (columnsOf(db, 'knowledge_fragments').includes('associated_npc_ids')) {
            db.exec('ALTER TABLE knowledge_fragments DROP COLUMN associated_npc_ids');
        }
    },
};
