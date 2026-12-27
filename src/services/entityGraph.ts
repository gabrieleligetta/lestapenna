/**
 * What else in the database names an entity, declared once.
 *
 * The defects this exists to stop all had one shape: a change that did not arrive where it
 * had to. A place renamed and its card left under the old name; a paladin spelled three ways
 * across three tables; forty-two world events marked dirty and never carded because one
 * function was missing from one list.
 *
 * Every one of those was invisible because the knowledge of «who else holds this name» lived
 * scattered across repositories, cascades and scripts, each with its own coverage. So it is
 * written down here, once, and **two consumers walk it**: the rename cascade that repairs and
 * the coherence check that verifies. They cannot drift apart, because there is nothing to
 * drift from.
 *
 * The check also scans the schema for name-shaped columns that are NOT declared here and
 * reports them. That is what keeps this file honest: a column added next year and forgotten
 * shows up as a finding instead of as a symptom six months later.
 */

import { db } from '../db/client';
import { ENTITY_FAMILIES, type FamilyName } from '../db/entityFamilies';
import { rebuildAtlasCard } from '../bard/sync/atlas';
import { rebuildNpcCard } from '../bard/sync/npc';
import { rebuildFactionCard } from '../bard/sync/faction';
import { rebuildQuestCard } from '../bard/sync/quest';
import { rebuildBestiaryCard } from '../bard/sync/bestiary';
import { rebuildArtifactCard } from '../bard/sync/artifact';
import { rebuildInventoryCard } from '../bard/sync/inventory';
import { rebuildCharacterCard } from '../bard/sync/character';
import { rebuildTimelineCard } from '../bard/sync/timeline';
import type { CrudEntityType, CrudRow } from './entityDeletion';

/** The families the graph knows, which is the CRUD eight plus the player characters. */
export type GraphFamily = CrudEntityType | 'characters';

/** A column somewhere that holds this family's name rather than a reference to it. */
export interface NameColumn {
    table: string;
    /** The column holding the name. Two of them for the atlas, which is keyed on a pair. */
    columns: readonly string[];
    /**
     * The reference column beside it, when one exists.
     *
     * Its presence is the difference between a row a rename can strand and one it cannot:
     * measured across six history tables, every misaligned row was one with no id.
     */
    ref?: string;
    /** Names live inside a JSON array here rather than in the column itself. */
    json?: boolean;
    /**
     * How this holder spells the entity, when not as its own name columns: the NPC's last
     * place is one string «Macro - Micro», an artifact held by a place names only the micro.
     */
    spell?: (entity: CrudRow) => string[];
    /**
     * Narrows a polymorphic table to this family's rows.
     *
     * `campaign_media_subject` holds a name for six different families in one column and
     * tells them apart by `entity_type`; without this the check would compare a monster's
     * name against the NPC dossier and call every row broken.
     */
    where?: { column: string; value: string };
    /** The row is transient: it is consumed and deleted, so a stale name self-heals. */
    transient?: boolean;
    /**
     * A deliberate snapshot of what was true then, not a reference to what is true now.
     *
     * A recording froze the place and the character the table declared while it was running.
     * That is the point of it, so a mismatch with today's atlas is information and not a
     * defect — reported apart, so eight thousand of them cannot drown the real findings.
     */
    frozen?: boolean;
}

export interface FamilySpec {
    /** The entity's own table and the column its name lives in. */
    table: string;
    nameColumns: readonly string[];
    /** Everything else that writes this family's name down. */
    holders: readonly NameColumn[];
    /** Writes the entity's RAG card again from what is stored. No model call. */
    rebuildCard?: (campaignId: number, row: CrudRow) => Promise<boolean>;
}

const placeLabel = (row: CrudRow) => [`${row.macro_location ?? ''} - ${row.micro_location ?? ''}`];

/**
 * Whether a table really has that column here.
 *
 * The graph is written against the schema as it should be; a database in front of us may be
 * older, and a holder whose column has not been added yet must be skipped rather than
 * crash the rename that happens to run first. Every consumer of the graph needs this, so it
 * lives beside the graph instead of being copied into each of them.
 */
export const columnExists = (table: string, column: string): boolean =>
    (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>)
        .some(row => row.name === column);

/** The entity's own table and name columns, from the family's one description. */
const own = (family: FamilyName) => ({ table: ENTITY_FAMILIES[family].table, nameColumns: ENTITY_FAMILIES[family].nameColumns });

/** The family's history as a holder of its name: keyed, like every holder that has a key. */
const historyHolder = (family: FamilyName): NameColumn => {
    const { table, nameColumns, key } = ENTITY_FAMILIES[family].history;
    return { table, columns: nameColumns, ref: key };
};

export const ENTITY_GRAPH: Record<GraphFamily, FamilySpec> = {
    npcs: {
        ...own('npcs'),
        holders: [
            historyHolder('npcs'),
            { table: 'knowledge_fragments', columns: ['associated_npcs'], ref: 'associated_entity_ids', json: true },
            // Who was on stage, under the name said that evening: scene search wants the spoken drift.
            // Nothing resolves it into an entity any more (the session book goes by history and links).
            { table: 'recordings', columns: ['present_npcs'], json: true, frozen: true },
            { table: 'campaign_media_subject', columns: ['name'], ref: 'npc_id', where: { column: 'entity_type', value: 'npc' } },
            { table: 'artifacts', columns: ['owner_name'], ref: 'owner_npc_id', where: { column: 'owner_type', value: 'NPC' } },
        ],
        rebuildCard: (campaignId, row) => rebuildNpcCard(campaignId, Number(row.id)),
    },
    locations: {
        ...own('locations'),
        holders: [
            historyHolder('locations'),
            { table: 'location_history', columns: ['macro_location', 'micro_location'], ref: 'location_id' },
            { table: 'knowledge_fragments', columns: ['macro_location', 'micro_location'], ref: 'location_id' },
            { table: 'npc_dossier', columns: ['last_seen_location'], ref: 'last_seen_location_id', spell: placeLabel },
            { table: 'artifacts', columns: ['location_macro', 'location_micro'], ref: 'location_id' },
            { table: 'campaigns', columns: ['current_macro_location', 'current_micro_location'], ref: 'current_location_id' },
            { table: 'recordings', columns: ['macro_location', 'micro_location'], frozen: true },
            {
                table: 'artifacts', columns: ['owner_name'], ref: 'owner_location_id', spell: (row) => [String(row.micro_location ?? '')],
                where: { column: 'owner_type', value: 'LOCATION' },
            },
            { table: 'campaign_media_subject', columns: ['name'], ref: 'location_id', where: { column: 'entity_type', value: 'location' } },
            // The RAG outbox: written, embedded, then deleted in the same transaction. A
            // rename mid-flush is the only way a stale name here reaches a fragment.
            { table: 'rag_sync_staging', columns: ['macro_location', 'micro_location'], transient: true },
        ],
        rebuildCard: (campaignId, row) =>
            rebuildAtlasCard(campaignId, Number(row.id)),
    },
    factions: {
        ...own('factions'),
        holders: [
            historyHolder('factions'),
            { table: 'artifacts', columns: ['owner_name'], ref: 'owner_faction_id', where: { column: 'owner_type', value: 'FACTION' } },
            { table: 'campaign_media_subject', columns: ['name'], ref: 'faction_id', where: { column: 'entity_type', value: 'faction' } },
        ],
        rebuildCard: (campaignId, row) => rebuildFactionCard(campaignId, Number(row.id)),
    },
    quests: {
        ...own('quests'),
        holders: [
            historyHolder('quests'),
            { table: 'quest_lifecycle_suggestions', columns: ['proposed_title'], ref: 'quest_id' },
        ],
        rebuildCard: (campaignId, row) => rebuildQuestCard(campaignId, Number(row.id)),
    },
    inventory: {
        ...own('inventory'),
        holders: [historyHolder('inventory')],
        rebuildCard: (campaignId, row) => rebuildInventoryCard(campaignId, Number(row.id)),
    },
    artifacts: {
        ...own('artifacts'),
        holders: [
            historyHolder('artifacts'),
            { table: 'campaign_media_subject', columns: ['name'], ref: 'artifact_id', where: { column: 'entity_type', value: 'artifact' } },
        ],
        rebuildCard: (campaignId, row) => rebuildArtifactCard(campaignId, Number(row.id)),
    },
    bestiary: {
        ...own('bestiary'),
        holders: [
            historyHolder('bestiary'),
            { table: 'campaign_media_subject', columns: ['name'], ref: 'monster_id', where: { column: 'entity_type', value: 'monster' } },
        ],
        rebuildCard: (campaignId, row) => rebuildBestiaryCard(campaignId, Number(row.id)),
    },
    characters: {
        ...own('characters'),
        holders: [
            historyHolder('characters'),
            { table: 'recordings', columns: ['character_name_snapshot'], ref: 'character_id', frozen: true },
            { table: 'artifacts', columns: ['owner_name'], ref: 'owner_character_id', where: { column: 'owner_type', value: 'PC' } },
            { table: 'campaign_media_subject', columns: ['name'], ref: 'character_id', where: { column: 'entity_type', value: 'character' } },
        ],
        rebuildCard: (campaignId, row) => rebuildCharacterCard(campaignId, Number(row.id)),
    },
    timeline: {
        table: 'world_history',
        nameColumns: [],
        holders: [],
        // The only family whose handle is the id: a world event has no name, and the sweep
        // always selects `id`. Without this entry the sweep skipped it — thirty-one events
        // marked dirty and carded by nothing.
        rebuildCard: (campaignId, row) => rebuildTimelineCard(campaignId, Number(row.id)),
    },
};

/** The families in a stable order, for reports that a human reads top to bottom. */
export const GRAPH_FAMILIES = Object.keys(ENTITY_GRAPH) as GraphFamily[];

/**
 * Columns that look like they hold an entity's name but are not declared above.
 *
 * The shape test is deliberately broad and the exclusions are deliberately explicit: a false
 * positive costs a line in a report, a false negative costs a defect nobody sees. Titles that
 * belong to the row itself — a session's, a conversation's — are named here rather than
 * pattern-matched away, so adding one is a decision somebody wrote down.
 */
const NOT_A_REFERENCE = new Set([
    'sessions.title',
    'campaign_media.title',
    'ask_conversations.title',
    'reference_preset.name',
    'campaigns.name',
    'users.character_name',
    'session_notes.macro_location',
    'session_notes.micro_location',
    'recordings.scene_title',
    'campaigns.current_location',
    'location_history.location',
    // Snapshot of what a reviewed proposal called the entity; the short id is the live link.
    'faction_rebuild_suggestions.entity_name',
]);

const NAME_SHAPED = /(^|_)(name|location|title)$/;

export function unmappedNameColumns(): string[] {
    const declared = new Set<string>();
    for (const spec of Object.values(ENTITY_GRAPH)) {
        for (const column of spec.nameColumns) declared.add(`${spec.table}.${column}`);
        for (const holder of spec.holders) {
            for (const column of holder.columns) declared.add(`${holder.table}.${column}`);
        }
    }

    const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'knowledge_fts%'",
    ).all() as Array<{ name: string }>;

    const unmapped: string[] = [];
    for (const { name: table } of tables) {
        const columns = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>;
        for (const { name: column } of columns) {
            if (!NAME_SHAPED.test(column)) continue;
            const key = `${table}.${column}`;
            if (declared.has(key) || NOT_A_REFERENCE.has(key)) continue;
            unmapped.push(key);
        }
    }
    return unmapped.sort();
}
