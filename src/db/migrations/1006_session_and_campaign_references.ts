/**
 * 1006 — the remaining session and campaign references are declared.
 *
 * Measured on production before this step: none of these columns pointed at a missing row.
 * The keys say what happens when the session goes:
 *  - its audio and notes are never taken along silently: NO ACTION, so deleting a session
 *    that still has recordings fails — every path that deletes sessions deletes them first;
 *  - what belongs only to that run goes with it: the RAG outbox, and the hallucination labels,
 *    which hold transcribed text and which the guild erasure otherwise never reached;
 *  - «first seen in», «last updated in», «stale since» are history about an entity that
 *    outlives the session: SET NULL.
 *
 * Left without a key, deliberately: Discord ids (`guild_id`, `user_id`, channels), run keys
 * (`ai_usage_log.run_id`, `ai_job.usage_run_id`), `characters.last_synced_history_id` (a
 * watermark that starts at 0, not a reference), `recording_tombstone` and
 * `storage_inventory_*` (they record objects whose session or campaign may be long gone —
 * that is what they are for).
 */
import type { Migration } from './runner';
import { addForeignKeys, nullDangling } from './helpers';

const SESSION = (onDelete: string) => `sessions(session_id)${onDelete ? ` ON DELETE ${onDelete}` : ''}`;

const KEYS: Array<{ table: string; keys: Array<[column: string, references: string]> }> = [
    { table: 'recordings', keys: [['session_id', SESSION('')]] },
    { table: 'session_notes', keys: [['session_id', SESSION('')]] },
    { table: 'hallucination_label', keys: [['session_id', SESSION('CASCADE')]] },
    { table: 'rag_sync_staging', keys: [['pipeline_session_id', SESSION('CASCADE')], ['target_session_id', SESSION('CASCADE')]] },
    { table: 'quests', keys: [['session_id', SESSION('SET NULL')]] },
    { table: 'inventory', keys: [['session_id', SESSION('SET NULL')]] },
    { table: 'bestiary', keys: [['session_id', SESSION('SET NULL')], ['first_session_id', SESSION('SET NULL')]] },
    { table: 'location_atlas', keys: [['first_session_id', SESSION('SET NULL')], ['last_updated_session_id', SESSION('SET NULL')]] },
    { table: 'npc_dossier', keys: [['first_session_id', SESSION('SET NULL')], ['last_updated_session_id', SESSION('SET NULL')]] },
    { table: 'artifacts', keys: [['first_session_id', SESSION('SET NULL')]] },
    { table: 'factions', keys: [['first_session_id', SESSION('SET NULL')]] },
    { table: 'entity_profile', keys: [['stale_since_session_id', SESSION('SET NULL')]] },
    { table: 'faction_affiliations', keys: [['joined_session_id', SESSION('SET NULL')]] },
    { table: 'ai_usage_log', keys: [['session_id', SESSION('SET NULL')], ['campaign_id', 'campaigns(id) ON DELETE SET NULL']] },
];

export const sessionAndCampaignReferences: Migration = {
    version: 1006,
    name: 'session_and_campaign_references',
    up(db) {
        for (const { table, keys } of KEYS) {
            for (const [column, references] of keys) {
                // Only the metadata keys may be cleared; a broken recording or outbox row is
                // left for the foreign key check to refuse, never silently detached.
                if (references.endsWith('SET NULL')) {
                    const [parent, parentColumn] = references.replace(/\).*/, '').split('(');
                    nullDangling(db, table, column, parent, parentColumn);
                }
            }
            addForeignKeys(db, table, keys.map(([column, references]) => ({ column, references })));
        }
    },
};
