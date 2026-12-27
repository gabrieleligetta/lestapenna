/**
 * Cascade deletion of a campaign entity.
 *
 * It lives in the domain, not under `src/api/`, because it has two callers: the
 * web CRUD and the Discord commands. Stopping at the entity row — as every
 * `$... delete` of the bot used to — leaves the history orphaned and, above all,
 * the RAG card intact: the Bardo keeps answering about an NPC that the list
 * shows as deleted.
 *
 * The storage differences between the eight families all live here, as is
 * already the case for merge in `api/campaigns/merge/merge-entity.registry.ts`.
 */

import { db } from '../db/client';
import {
    artifactRepository,
    bestiaryRepository,
    entityMediaRepository,
    factionRepository,
    inventoryRepository,
    knowledgeRepository,
    locationRepository,
    npcRepository,
    questRepository,
    worldRepository,
} from '../db';
import type { EntityFragmentQuery } from '../db/repositories/KnowledgeRepository';
import { ENTITY_FAMILIES, type FamilyName } from '../db/entityFamilies';
import { historyOf } from '../db/repositories/shared';
import { EntityMediaStorage } from './entityMediaStorage';
import { logger } from '../utils/logger';
import { officialArtifactHeader, officialFactionHeader, officialNpcHeader, officialPlaceHeader } from '../bard/rag/cardHeaders';

const log = logger('EntityDeletion');

/**
 * The entity families that can be managed end to end (creation, editing,
 * deletion).
 *
 * `characters` and `sessions` are deliberately left out: a character is born
 * from a Discord user and a session from a recording, so "create" and
 * "delete" there are not record operations but account and archive ones.
 */
export const CRUD_ENTITY_TYPES = [
    'npcs',
    'locations',
    'factions',
    'quests',
    'inventory',
    'artifacts',
    'bestiary',
    'timeline',
] as const;

export type CrudEntityType = typeof CRUD_ENTITY_TYPES[number];

export function isCrudEntityType(value: unknown): value is CrudEntityType {
    return typeof value === 'string' && (CRUD_ENTITY_TYPES as readonly string[]).includes(value);
}

/**
 * The families whose HISTORY can be corrected, which is a wider set than the families whose RECORD
 * can be created and deleted.
 *
 * A player character is born from a Discord user, so creating or deleting one is an account
 * operation and stays out of `CRUD_ENTITY_TYPES`. Fixing a line in the chronicle is not: an event
 * filed against the wrong character, or a description the transcription mangled, is the same kind
 * of correction it is on an NPC, and the person at the table is the one who knows it is wrong.
 * Conflating the two left every player's history read-only for want of a create button nobody
 * asked for.
 */
export const EVENT_EDITABLE_TYPES = [...CRUD_ENTITY_TYPES, 'characters'] as const;

export type EventEditableType = typeof EVENT_EDITABLE_TYPES[number];

export function isEventEditableType(value: unknown): value is EventEditableType {
    return typeof value === 'string' && (EVENT_EDITABLE_TYPES as readonly string[]).includes(value);
}

/**
 * The repositories' entities are closed interfaces (NpcEntry, FactionEntry, …);
 * here they are needed as generic records, and each spec knows which columns it reads.
 */
export interface CrudRow {
    id: number;
    short_id?: string | null;
    [key: string]: unknown;
}

export function asRow(value: unknown): CrudRow | null {
    return (value ?? null) as CrudRow | null;
}

/** How an entity's history is reached: its table, and the column keying a row to the entity. */
export interface HistorySpec {
    table: string;
    /** The foreign key to the entity's row (`entity_id`, `location_id`, `character_id`). */
    key: string;
    /** The history rows, exactly as the GET endpoint already reads them. */
    list(campaignId: number, row: CrudRow): unknown[];
}

/** A family's history, as its one description places it: the rows keyed to the entity. */
export const familyHistory = (family: FamilyName): HistorySpec => ({
    table: ENTITY_FAMILIES[family].history.table,
    key: ENTITY_FAMILIES[family].history.key,
    list: (_campaignId, row) => historyOf(family, Number(row.id)),
});

/** What is needed to delete an entity and everything that names it. */
export interface EntityDeleteSpec {
    /** `null` for the timeline: a world event has no history of its own. */
    history: HistorySpec | null;
    /** Prefix of the typed references in the RAG fragments (`npc:12`). */
    ragRefType: string | null;
    /** Readable name, for user-facing messages and history keys. */
    label(row: CrudRow): string;
    /** Deletes the entity row alone: `deleteEntityCascade` does the rest. */
    remove(campaignId: number, current: CrudRow): boolean;
    /** How the memory fragments that talk about this entity are recognized. */
    fragmentQuery(current: CrudRow): EntityFragmentQuery;
    /** Why the entity cannot be deleted, or `null` when it can. */
    deleteBlockedReason?(current: CrudRow): string | null;
}

/** The families that can have an uploaded image (entity_media). */
const MEDIA_TYPE_BY_ENTITY: Partial<Record<CrudEntityType, 'npc' | 'location' | 'artifact' | 'monster'>> = {
    npcs: 'npc',
    locations: 'location',
    artifacts: 'artifact',
    bestiary: 'monster',
};

/** The families that can appear in faction_affiliations. */
const AFFILIATION_TYPE_BY_ENTITY: Partial<Record<CrudEntityType, 'npc' | 'location'>> = {
    npcs: 'npc',
    locations: 'location',
};

export const ENTITY_DELETE_SPECS: Record<CrudEntityType, EntityDeleteSpec> = {
    npcs: {
        history: familyHistory('npcs'),
        ragRefType: 'npc',
        label: (row) => String(row.name),
        remove: (_campaignId, current) => npcRepository.deleteNpc(Number(current.id)),
        // NPCs are found by both generations of references still alive: the
        // typed ref and the name in the JSON.
        fragmentQuery: (current) => ({
            snapshotSessionId: 'DOSSIER_UPDATE',
            headerNeedle: officialNpcHeader(String(current.name)),
            entityRef: `npc:${current.id}`,
            associatedName: String(current.name),
        }),
    },

    locations: {
        history: familyHistory('locations'),
        ragRefType: 'loc',
        // The travel log only names places that exist, and its rows are the party's journey:
        // they can follow the place into another one, not disappear with it.
        deleteBlockedReason: (current) =>
            db.prepare('SELECT 1 FROM location_history WHERE location_id = ? LIMIT 1').get(current.id)
                ? 'The party travelled here: merge this place into another one instead'
                : null,
        label: (row) => `${row.macro_location} — ${row.micro_location}`,
        remove: (_campaignId, current) => locationRepository.deleteAtlasEntry(Number(current.id)),
        // The atlas also indexes its cards by place; the header still covers the snapshots
        // written before those columns existed.
        fragmentQuery: (current) => ({
            snapshotSessionId: 'ATLAS_UPDATE',
            headerNeedle: officialPlaceHeader(String(current.macro_location), String(current.micro_location)),
            locationId: Number(current.id),
            entityRef: `loc:${current.id}`,
        }),
    },

    factions: {
        history: familyHistory('factions'),
        ragRefType: 'faction',
        label: (row) => String(row.name),
        remove: (_campaignId, current) => factionRepository.deleteFaction(Number(current.id)),
        fragmentQuery: (current) => ({
            snapshotSessionId: 'FACTION_UPDATE',
            headerNeedle: officialFactionHeader(String(current.name)),
            entityRef: `faction:${current.id}`,
            associatedName: String(current.name),
        }),
        // Mirrors MERGE_ENTITY_SPECS.factions: the party faction is
        // structural, and the campaign derives its group alignment from it.
        deleteBlockedReason: (current) =>
            current.is_party === 1 ? 'The Party faction cannot be deleted' : null,
    },

    quests: {
        history: familyHistory('quests'),
        ragRefType: 'quest',
        label: (row) => String(row.title),
        // deleteQuest already cascades on its own (history + RAG + lifecycle proposals).
        remove: (_campaignId, current) => questRepository.deleteQuest(current.id),
        fragmentQuery: (current) => ({
            snapshotSessionId: 'QUEST_UPDATE',
            headerNeedle: `: ${current.title}]]`,
            entityRef: `quest:${current.id}`,
        }),
    },

    inventory: {
        history: familyHistory('inventory'),
        ragRefType: 'item',
        label: (row) => String(row.item_name),
        remove: (_campaignId, current) => inventoryRepository.deleteInventoryItem(Number(current.id)),
        fragmentQuery: (current) => ({
            snapshotSessionId: 'INVENTORY_UPDATE',
            headerNeedle: `: ${current.item_name}]]`,
            entityRef: `item:${current.id}`,
        }),
    },

    artifacts: {
        history: familyHistory('artifacts'),
        ragRefType: 'artifact',
        label: (row) => String(row.name),
        remove: (_campaignId, current) => artifactRepository.deleteArtifact(Number(current.id)),
        fragmentQuery: (current) => ({
            snapshotSessionId: 'ARTIFACT_UPDATE',
            headerNeedle: officialArtifactHeader(String(current.name)),
            entityRef: `artifact:${current.id}`,
        }),
    },

    bestiary: {
        history: familyHistory('bestiary'),
        ragRefType: 'monster',
        label: (row) => String(row.name),
        remove: (_campaignId, current) => bestiaryRepository.deleteMonster(Number(current.id)),
        fragmentQuery: (current) => ({
            snapshotSessionId: 'BESTIARY_UPDATE',
            headerNeedle: `: ${current.name}]]`,
            entityRef: `monster:${current.id}`,
        }),
    },

    timeline: {
        // A world event already is the event: it has no history of its own.
        history: null,
        ragRefType: null,
        label: (row) => String(row.description).slice(0, 80),
        remove: (_campaignId, current) => worldRepository.deleteWorldEvent(current.id),
        // `ingestWorldEvent` writes the event inside the fragment of the session
        // in which it was narrated, so the only anchor is the text.
        fragmentQuery: (current) => ({ headerNeedle: String(current.description) }),
    },
};

export interface EntityDeleteReport {
    history_deleted: number;
    rag_fragments_deleted: number;
    rag_refs_stripped: number;
    affiliations_deleted: number;
    media_deleted: boolean;
}

export interface EntityDeleteOutcome {
    report: EntityDeleteReport;
    /** Keys of the storage objects left to delete outside the transaction. */
    mediaObjectKeys: string[];
}

/** The entity exists but cannot be deleted (today: only the party faction). */
export class EntityDeleteBlockedError extends Error {}

/** Every history row of the entity, by its key. */
function deleteHistory(history: HistorySpec, row: CrudRow): number {
    return db.prepare(`DELETE FROM ${history.table} WHERE ${history.key} = ?`).run(row.id).changes;
}

/**
 * Deletes the entity and everything that names it, in a transaction.
 *
 * `row` must already be resolved by the caller (short-id, name, wizard…): nothing
 * is looked up here, so the function does not have to know the different ways
 * web and bot identify an entity.
 *
 * Media live on object storage and cannot be deleted inside a SQLite
 * transaction: their keys are returned to the caller, who passes them to
 * `purgeOrphanedMediaObjects` after the commit.
 */
export function deleteEntityCascade(
    campaignId: number,
    entityType: CrudEntityType,
    row: CrudRow,
): EntityDeleteOutcome {
    const spec = ENTITY_DELETE_SPECS[entityType];

    const blocked = spec.deleteBlockedReason?.(row);
    if (blocked) throw new EntityDeleteBlockedError(blocked);

    const report: EntityDeleteReport = {
        history_deleted: 0,
        rag_fragments_deleted: 0,
        rag_refs_stripped: 0,
        affiliations_deleted: 0,
        media_deleted: false,
    };
    const mediaObjectKeys: string[] = [];
    const mediaType = MEDIA_TYPE_BY_ENTITY[entityType];
    db.transaction(() => {
        const fragments = knowledgeRepository.listEntityFragments(campaignId, spec.fragmentQuery(row));

        if (spec.history) {
            report.history_deleted = deleteHistory(spec.history, row);
        }

        // The fragments found by the query — the ones the panel shows the user, the card among
        // them: by its typed ref, or by its header when it was written before cards had one.
        for (const fragment of fragments) {
            if (knowledgeRepository.deleteFragment(campaignId, fragment.id)) {
                report.rag_fragments_deleted++;
            }
        }

        if (spec.ragRefType) {
            report.rag_refs_stripped = knowledgeRepository.removeEntityRagRefs(
                campaignId,
                `${spec.ragRefType}:${row.id}`,
            );
        }

        const affiliationType = AFFILIATION_TYPE_BY_ENTITY[entityType];
        if (affiliationType) {
            report.affiliations_deleted = db.prepare(
                'DELETE FROM faction_affiliations WHERE entity_type = ? AND entity_id = ?',
            ).run(affiliationType, row.id).changes;
            // Its actions stop counting for the factions it belonged to.
            if (report.affiliations_deleted > 0) factionRepository.recomputeAlignments(campaignId);
        }

        if (mediaType) {
            const media = entityMediaRepository.deleteForEntity(campaignId, mediaType, String(row.id));
            if (media.length > 0) {
                report.media_deleted = true;
                for (const picture of media) {
                    mediaObjectKeys.push(picture.display_object_key, picture.thumbnail_object_key);
                }
            }

            /*
             * The appearance dossier, which this cascade had never heard of.
             *
             * The merge flow already knows to repoint it; deletion did not, so a subject
             * deleted and recreated would inherit a description of somebody else's face,
             * with the quotes to prove it.
             *
             * **The two tables are not keyed alike, however much they look it.** Measured on
             * production: `entity_media.entity_key` holds the row id (`275`) and
             * `entity_profile.entity_key` holds the public short id (`8j4u4`). Passing the
             * wrong one here deletes nothing and reports success.
             */
            if (row.short_id) {
                db.prepare('DELETE FROM entity_profile WHERE campaign_id = ? AND entity_type = ? AND entity_key = ?')
                    .run(campaignId, mediaType, String(row.short_id));
            }
        }

        if (!spec.remove(campaignId, row)) {
            // Throw inside the transaction: every history/RAG deletion above must roll back.
            throw new Error(`${entityType} entry could not be deleted`);
        }
    })();

    return { report, mediaObjectKeys };
}

/**
 * Deletes the storage objects left orphaned after the cascade.
 *
 * Best-effort by construction: the entity is already gone, and a storage error
 * must not turn a successful deletion into a failure.
 */
export async function purgeOrphanedMediaObjects(objectKeys: string[]): Promise<void> {
    if (objectKeys.length === 0) return;
    let storage: EntityMediaStorage;
    try {
        storage = new EntityMediaStorage();
    } catch (error) {
        // Usually "storage not configured", in which case there is genuinely
        // nothing to clean up — but a broken provider config lands here too, and
        // that one leaves the objects paid for and unreachable.
        log.warn(`Cannot reach storage to purge ${objectKeys.length} orphaned object(s): ${(error as Error).message}`);
        return;
    }
    if (!storage.isEnabled()) return;

    const results = await Promise.allSettled(objectKeys.map((key) => storage.delete(key)));
    results.forEach((result, index) => {
        if (result.status === 'rejected') {
            log.error(
                `Orphaned media object after entity deletion: ${objectKeys[index]}`,
                result.reason as Error,
            );
        }
    });
}
