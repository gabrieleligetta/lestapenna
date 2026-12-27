/**
 * 1002 — every history row references its entity and its session by key.
 *
 * Before this step six histories carried an `entity_id` that no constraint backed, and three
 * had nothing but names: `atlas_history` (55 rows in production), `location_history` (97) and
 * `character_history` (70). Their entity is now a column, filled here by exact match on the
 * name — case-insensitive, never fuzzy: on this data the closest name is not proof — and a row
 * that matches nothing keeps a NULL and its name, as it did.
 *
 * `ON DELETE SET NULL`, not CASCADE, and deliberately: three merges in the repositories delete
 * the losing row before they move its history onto the survivor, and recover it by name. A
 * cascade would destroy that history in between. Deleting an entity still deletes its history
 * explicitly (`services/entityDeletion.ts`), as it always has.
 */
import type { Migration } from './runner';
import { addColumn, addForeignKeys, nullDangling, tableExists } from './helpers';

const SESSION = 'sessions(session_id) ON DELETE SET NULL';

const ENTITY_HISTORIES: Array<{ history: string; parent: string }> = [
    { history: 'npc_history', parent: 'npc_dossier' },
    { history: 'artifact_history', parent: 'artifacts' },
    { history: 'faction_history', parent: 'factions' },
    { history: 'quest_history', parent: 'quests' },
    { history: 'inventory_history', parent: 'inventory' },
    { history: 'bestiary_history', parent: 'bestiary' },
];

export const historyReferences: Migration = {
    version: 1002,
    name: 'history_references',
    up(db) {
        for (const { history, parent } of ENTITY_HISTORIES) {
            nullDangling(db, history, 'entity_id', parent);
            nullDangling(db, history, 'session_id', 'sessions', 'session_id');
            addForeignKeys(db, history, [
                { column: 'entity_id', references: `${parent}(id) ON DELETE SET NULL` },
                { column: 'session_id', references: SESSION },
            ]);
        }

        // Places: keyed on the pair of names until now.
        for (const history of ['atlas_history', 'location_history']) {
            if (!tableExists(db, history)) continue;
            addColumn(db, history, 'location_id', 'INTEGER');
            db.exec(`UPDATE ${history} SET location_id = (
                SELECT a.id FROM location_atlas a
                 WHERE a.campaign_id = ${history}.campaign_id
                   AND lower(a.macro_location) = lower(${history}.macro_location)
                   AND lower(a.micro_location) = lower(${history}.micro_location))
              WHERE location_id IS NULL`);
            nullDangling(db, history, 'session_id', 'sessions', 'session_id');
            addForeignKeys(db, history, [
                { column: 'location_id', references: 'location_atlas(id) ON DELETE SET NULL' },
                { column: 'session_id', references: SESSION },
            ], { after: [`CREATE INDEX IF NOT EXISTS idx_${history}_location ON ${history} (location_id)`] });
        }

        // Player characters: keyed on the name until now. Only an unambiguous match is filled —
        // a retired character and their successor may share a name.
        if (tableExists(db, 'character_history')) {
            addColumn(db, 'character_history', 'character_id', 'INTEGER');
            db.exec(`UPDATE character_history SET character_id = (
                SELECT c.id FROM characters c
                 WHERE c.campaign_id = character_history.campaign_id
                   AND lower(c.character_name) = lower(character_history.character_name))
              WHERE character_id IS NULL
                AND (SELECT COUNT(*) FROM characters c
                      WHERE c.campaign_id = character_history.campaign_id
                        AND lower(c.character_name) = lower(character_history.character_name)) = 1`);
            nullDangling(db, 'character_history', 'session_id', 'sessions', 'session_id');
            addForeignKeys(db, 'character_history', [
                { column: 'character_id', references: 'characters(id) ON DELETE SET NULL' },
                { column: 'session_id', references: SESSION },
            ], { after: ['CREATE INDEX IF NOT EXISTS idx_character_history_character ON character_history (character_id)'] });
        }

        // World events belong to the session they were narrated in.
        nullDangling(db, 'world_history', 'session_id', 'sessions', 'session_id');
        addForeignKeys(db, 'world_history', [{ column: 'session_id', references: SESSION }]);
    },
};
