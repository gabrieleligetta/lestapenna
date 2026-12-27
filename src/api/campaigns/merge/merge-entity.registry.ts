import {
    artifactRepository,
    bestiaryRepository,
    factionRepository,
    getAllNpcs,
    getNpcByShortId,
    inventoryRepository,
    knowledgeRepository,
    locationRepository,
    npcRepository,
    questRepository,
} from '../../../db';
import { nameOf, type FamilyName } from '../../../db/entityFamilies';
import { historyOf } from '../../../db/repositories/shared';
import { db } from '../../../db/client';
import type { EntityType } from '../../../bard/reconciliation/entityIndex';
import type { EntityMediaType } from '../../../db/types';
import {
    mergeArtifacts,
    mergeNpcsPrepared,
    renameArtifactAfterMerge,
    renameFactionAfterMerge,
    renameNpcAfterMerge,
    type RenameReport,
} from '../../../bard/reconciliation/merge';
import { smartMergeBios } from '../../../bard/reconciliation/npc';
import { normalizeLocationNames, placeNameSimilarity } from '../../../bard/reconciliation/location';
import { normalizeForIndex } from '../../../bard/reconciliation/entityIndex';
import type { MergeableEntityType } from '../dto/merge.dto';
import {
    officialArtifactHeader,
    officialBestiaryHeader,
    officialFactionHeader,
    officialItemHeader,
    officialNpcHeader,
    officialPlaceHeader,
    officialQuestHeader,
} from '../../../bard/rag/cardHeaders';
import { renameEntityCascade } from '../../../services/entityRename';
import { ENTITY_GRAPH, type GraphFamily } from '../../../services/entityGraph';

export interface MergeEntity {
    id: number;
    short_id?: string;
    name: string;
    description?: string | null;
    is_manual?: number;
    manual_description?: string | null;
    [key: string]: unknown;
}

export interface MergeHistoryItem {
    event_type?: string;
    description?: string;
    timestamp?: number;
}

export type MergeFieldPolicy = 'survivor' | 'fill-empty' | 'sum' | 'concat';

export interface MergeFieldSpec {
    key: string;
    /**
     * `survivor`: the survivor's value always wins.
     * `fill-empty`: the first non-empty value from the losers fills an empty survivor.
     * `sum`: the losers' values are added to the survivor's (an item stack).
     * `concat`: the losers' text is appended to the survivor's, one per line —
     * unless the user typed a replacement description, which then wins.
     */
    policy: MergeFieldPolicy;
}

export interface RagReferenceRow {
    id: number;
    header: string;
}

export interface PreparedMerge {
    description?: string;
    bioAutoMerged: boolean;
}

export interface AppliedDropReport {
    shortIdRegenerated: boolean;
    manualPropagated: boolean;
    relationsRepointed: number;
}

export interface MergeRelation {
    relationType: string;
    label: string;
    action: 'repointed' | 'deduplicated';
}

/**
 * Complete adapter for an entity family. The service and the UI always work
 * with the same N→1 flow; the only storage differences live here.
 */
export interface MergeEntitySpec {
    reconciliationType: EntityType;
    fragmentType:
        | 'ARTIFACT_UPDATE'
        | 'DOSSIER_UPDATE'
        | 'FACTION_UPDATE'
        | 'QUEST_UPDATE'
        | 'INVENTORY_UPDATE'
        | 'BESTIARY_UPDATE'
        | 'ATLAS_UPDATE';
    /**
     * How this species is addressed in `entity_media`, when it can hold a
     * picture at all. Absent for factions: the table's CHECK admits npc,
     * location, character, artifact and monster, and a faction is none of them.
     */
    mediaType?: EntityMediaType;
    fields: readonly MergeFieldSpec[];
    list(campaignId: number): MergeEntity[];
    /** The duplicate pass's exact key, when normalizing `name` is not enough. */
    matchKey?(entity: MergeEntity): string;
    /**
     * The duplicate pass's fuzzy edge between two records, or null below this family's bar.
     * When present it replaces the reconciliation index, which reads a name as one string.
     */
    pairEvidence?(a: MergeEntity, b: MergeEntity): { score: number; reason: string } | null;
    getByShortId(campaignId: number, shortId: string): MergeEntity | null;
    getByName(campaignId: number, name: string): MergeEntity | null;
    /** The entity's history. Given the row, so each family reads it by its own key. */
    history(campaignId: number, entity: MergeEntity): MergeHistoryItem[];
    officialHeader(name: string): string;
    referenceRows(campaignId: number, entity: MergeEntity, deletedIds: Set<number>): RagReferenceRow[];
    relations?(campaignId: number, entity: MergeEntity, survivor: MergeEntity): MergeRelation[];
    prepare(
        survivor: MergeEntity,
        drops: MergeEntity[],
        opts: { description?: string; autoMergeDescription?: boolean },
    ): Promise<PreparedMerge>;
    validateSelection?(survivor: MergeEntity, drops: MergeEntity[]): string | null;
    /** Folds `drop` into `survivor`, both given as rows: the family reads them by its own key. */
    applyDrop(
        campaignId: number,
        drop: MergeEntity,
        survivor: MergeEntity,
        prepared: PreparedMerge,
    ): AppliedDropReport;
    rename(campaignId: number, survivorId: number, oldName: string, newName: string): RenameReport;
    /** Refuses a final name the adapter cannot store, before anything is written. */
    validateFinalName?(finalName: string): string | null;
    /**
     * Work that awaits a provider and so cannot sit inside the merge transaction:
     * moving whatever else still names the losers, and writing the cards again.
     * Runs after the COMMIT and is best-effort, like the re-embedding.
     */
    afterCommit?(
        campaignId: number,
        drops: MergeEntity[],
        survivorBefore: MergeEntity,
        survivorAfter: MergeEntity,
    ): Promise<void>;
}

const artifactFields: readonly MergeFieldSpec[] = [
    { key: 'description', policy: 'fill-empty' },
    { key: 'effects', policy: 'fill-empty' },
    { key: 'owner_name', policy: 'survivor' },
    { key: 'status', policy: 'survivor' },
    { key: 'curse_description', policy: 'survivor' },
    { key: 'location_macro', policy: 'survivor' },
    { key: 'location_micro', policy: 'survivor' },
];

const npcFields: readonly MergeFieldSpec[] = [
    { key: 'description', policy: 'survivor' },
    { key: 'role', policy: 'survivor' },
    { key: 'status', policy: 'survivor' },
];

const factionFields: readonly MergeFieldSpec[] = [
    { key: 'description', policy: 'fill-empty' },
    { key: 'type', policy: 'survivor' },
    { key: 'status', policy: 'survivor' },
];

function contentPreview(content: string | null): string {
    return (content ?? '').split('\n', 1)[0].slice(0, 100);
}

function npcReferenceRows(campaignId: number, entity: MergeEntity, deletedIds: Set<number>): RagReferenceRow[] {
    const rows = db.prepare(
        `SELECT id, content, associated_npcs, associated_entity_ids
         FROM knowledge_fragments
         WHERE campaign_id = ?`,
    ).all(campaignId) as Array<{
        id: number;
        content: string;
        associated_npcs: string | null;
        associated_entity_ids: string | null;
    }>;

    const oldEntityRef = `npc:${entity.id}`;
    return rows.flatMap((row) => {
        if (deletedIds.has(row.id)) return [];

        let hasNameReference = false;
        try {
            const names = JSON.parse(row.associated_npcs ?? '[]');
            hasNameReference = Array.isArray(names) && names.includes(entity.name);
        } catch {
            // Legacy non-JSON data: the other references may still be valid.
        }
        const entityRefs = (row.associated_entity_ids ?? '').split(',').map((value) => value.trim());
        if (!hasNameReference && !entityRefs.includes(oldEntityRef)) return [];
        return [{ id: row.id, header: contentPreview(row.content) }];
    });
}

function factionReferenceRows(campaignId: number, entity: MergeEntity, deletedIds: Set<number>): RagReferenceRow[] {
    const rows = db.prepare(`
        SELECT id, content, associated_npcs, associated_entity_ids
        FROM knowledge_fragments
        WHERE campaign_id = ?
    `).all(campaignId) as Array<{
        id: number;
        content: string;
        associated_npcs: string | null;
        associated_entity_ids: string | null;
    }>;
    const oldEntityRef = `faction:${entity.id}`;

    return rows.flatMap((row) => {
        if (deletedIds.has(row.id)) return [];
        let hasNameReference = false;
        try {
            const names = JSON.parse(row.associated_npcs ?? '[]');
            hasNameReference = Array.isArray(names) && names.includes(entity.name);
        } catch {
            // I ref tipizzati restano comunque verificabili.
        }
        const entityRefs = (row.associated_entity_ids ?? '')
            .split(',')
            .map((value) => value.trim());
        if (!hasNameReference && !entityRefs.includes(oldEntityRef)) return [];
        return [{ id: row.id, header: contentPreview(row.content) }];
    });
}

const questFields: readonly MergeFieldSpec[] = [
    { key: 'description', policy: 'fill-empty' },
    { key: 'status', policy: 'survivor' },
    { key: 'type', policy: 'survivor' },
];

// Mirrors `mergeInventoryItems`: a duplicate item is a stack split in two.
const inventoryFields: readonly MergeFieldSpec[] = [
    { key: 'quantity', policy: 'sum' },
    { key: 'description', policy: 'concat' },
    { key: 'notes', policy: 'concat' },
];

const bestiaryFields: readonly MergeFieldSpec[] = [
    { key: 'description', policy: 'fill-empty' },
    { key: 'status', policy: 'survivor' },
];

const placeFields: readonly MergeFieldSpec[] = [
    { key: 'description', policy: 'fill-empty' },
];

/** A row whose own key is not `name`, exposed under `name` so the service stays generic. */
/** A family's name for a row, and its history: both as the family's one description has them. */
const spelledAs = (family: FamilyName) => (row: object) => nameOf(family, row as Record<string, unknown>);
const historyByKey = (family: FamilyName) => (_campaignId: number, entity: MergeEntity) => historyOf<MergeHistoryItem>(family, entity.id);

function named<T extends object>(row: T | null | undefined, name: (row: T) => string): MergeEntity | null {
    return row ? ({ ...row, name: name(row) } as unknown as MergeEntity) : null;
}

/**
 * The atlas is keyed on a pair. Its label is the one the official card header and the
 * reconciliation index already write, so RAG presence and the fuzzy pass need no special case.
 */
const placeLabel = spelledAs('locations');

/** Splits on the last separator: a region's name is likelier to carry a dash than a room's. */
function splitPlace(label: string): { macro: string; micro: string } | null {
    const at = label.lastIndexOf(' - ');
    if (at <= 0) return null;
    const macro = label.slice(0, at).trim();
    const micro = label.slice(at + 3).trim();
    return macro && micro ? { macro, micro } : null;
}

const placeOf = (entity: MergeEntity) =>
    normalizeLocationNames(String(entity.macro_location ?? ''), String(entity.micro_location ?? ''));

/**
 * Measured on the 31 places of the 2026-09-16 snapshot plus known duplicate shapes: 0.78
 * keeps «Sala del Trono» ~ «Sala con Trono» (0.79) and «Locanda» ~ «Locanda - La Lancia di
 * Tyr» (0.80), and leaves out «Anello arancione verso il pensatoio» ~ «Livello superiore
 * verso il pensatoio» (0.75). It also keeps out `combined` inside one region, which weighs the
 * identical region at 0.4 and so scores any two rooms of it from 0.4 up to 0.76 — «Caverna del
 * Fiume Sotterraneo» ~ «Sala Degenze» at 0.61. Thirty-one places is a small sample: move it
 * with evidence.
 */
const PLACE_DUPLICATE_BAR = 0.78;

function listPlaces(campaignId: number): MergeEntity[] {
    return (locationRepository.listAllAtlasEntries(campaignId) as Array<Record<string, unknown>>)
        .map((row) => named(row, placeLabel)!);
}

function getPlaceByLabel(campaignId: number, label: string): MergeEntity | null {
    const wanted = label.trim().toLowerCase();
    const hit = listPlaces(campaignId).find((place) => place.name.toLowerCase() === wanted);
    return hit ? named(locationRepository.getAtlasEntry(hit.id), placeLabel) : null;
}

/**
 * The repository merges behind these families find both records by name, case-insensitively.
 * Two records that differ only in letter case would resolve to the same row, and the
 * repository would delete the survivor as the loser.
 */
// ponytail: refused rather than folded by id; add an id-based fold if such pairs turn up.
function rejectCaseTwins(survivor: MergeEntity, drops: MergeEntity[]): string | null {
    const key = survivor.name.toLowerCase();
    return drops.some((drop) => drop.name.toLowerCase() === key)
        ? 'These records differ only in letter case: rename one of them first'
        : null;
}

/** The survivor's description, or the first one a loser carries. Never an LLM call. */
async function inheritDescription(
    survivor: MergeEntity,
    drops: MergeEntity[],
    opts: { description?: string },
): Promise<PreparedMerge> {
    const override = opts.description?.trim();
    if (override) return { description: override, bioAutoMerged: false };
    const inherited = String(survivor.description ?? '').trim()
        || drops.map((drop) => String(drop.description ?? '').trim()).find(Boolean);
    return { description: inherited || undefined, bioAutoMerged: false };
}

const plainDrop: AppliedDropReport = { shortIdRegenerated: false, manualPropagated: false, relationsRepointed: 0 };

/**
 * The loser's card is not deleted: its versions join the survivor's timeline, as they do
 * for the other families (ROADMAP MERGE-04 — one card per entity, current state on top and
 * every snapshot below). Done here, inside the transaction, so that the cascade after the
 * commit finds no card left under the loser's name to drop.
 */
function foldCard(campaignId: number, fragmentType: string, loserHeader: string, survivorHeader: string): void {
    knowledgeRepository.mergeEntityRagSnapshots(campaignId, fragmentType, loserHeader, survivorHeader);
}

/**
 * Renames the survivor row and its history inside the merge transaction, from what
 * `ENTITY_GRAPH` declares. The RAG side follows in `afterCommit`.
 */
function renameByGraph(
    family: 'quests' | 'inventory' | 'bestiary',
    fragmentType: string,
    header: (name: string) => string,
): MergeEntitySpec['rename'] {
    const graph = ENTITY_GRAPH[family];
    const [column] = graph.nameColumns;
    const history = graph.holders.find((holder) => holder.ref === 'entity_id')!;
    const [historyColumn] = history.columns;
    return (campaignId, survivorId, oldName, newName) => {
        db.prepare(`UPDATE ${graph.table} SET ${column} = ?, rag_sync_needed = 1 WHERE id = ?`).run(newName, survivorId);
        const moved = db.prepare(`UPDATE ${history.table} SET ${historyColumn} = ? WHERE entity_id = ?`)
            .run(newName, survivorId).changes;
        // Rewritten, not rebuilt: the card carries the timeline the merge just folded into it.
        const headers = knowledgeRepository.rewriteEntityRagHeader(campaignId, fragmentType, header(oldName), header(newName));
        return { historyRepointed: moved, ragHeadersRewritten: headers, ragRefsRewritten: 0 };
    };
}

/**
 * What the repository merges leave behind: other tables still naming a loser, stamped
 * mentions, and a survivor card whose current state predates the fold. The rename cascade
 * already walks all of that, so a merge is a rename of each loser onto the survivor.
 */
function cascadeAfterMerge(family: GraphFamily): NonNullable<MergeEntitySpec['afterCommit']> {
    return async (campaignId, drops, survivorBefore, survivorAfter) => {
        await renameEntityCascade(campaignId, family, survivorBefore, survivorAfter);
        for (const drop of drops) await renameEntityCascade(campaignId, family, drop, survivorAfter);
    };
}

export const MERGE_ENTITY_SPECS: Record<MergeableEntityType, MergeEntitySpec> = {
    artifacts: {
        reconciliationType: 'artifact',
        mediaType: 'artifact',
        fragmentType: 'ARTIFACT_UPDATE',
        fields: artifactFields,
        list: (campaignId) => artifactRepository.listAllArtifacts(campaignId) as unknown as MergeEntity[],
        getByShortId: (campaignId, shortId) =>
            (artifactRepository.getArtifactByShortId(campaignId, shortId) as MergeEntity | null) ?? null,
        getByName: (campaignId, name) =>
            (artifactRepository.findArtifactByName(campaignId, name) as MergeEntity | null) ?? null,
        history: historyByKey('artifacts'),
        officialHeader: (name) => officialArtifactHeader(name),
        referenceRows: (campaignId, entity) => {
            const header = officialArtifactHeader(entity.name);
            const rows = db.prepare(
                `SELECT id, content FROM knowledge_fragments
                 WHERE campaign_id = ? AND card_kind = 'INVENTORY_UPDATE' AND INSTR(content, ?) > 0`,
            ).all(campaignId, header) as Array<{ id: number; content: string }>;
            return rows.map((row) => ({ id: row.id, header: contentPreview(row.content) }));
        },
        prepare: async (_survivor, _drops, opts) => ({
            description: opts.description?.trim() || undefined,
            bioAutoMerged: false,
        }),
        applyDrop: (campaignId, drop, survivor, prepared) => {
            const target = survivor;
            if (!mergeArtifacts(drop.id, survivor.id, prepared.description)) {
                throw new Error(`Artifact "${drop.name}" could not be merged`);
            }
            return {
                shortIdRegenerated: Boolean(target.short_id && target.short_id === drop.short_id),
                manualPropagated: target.is_manual !== 1 && drop.is_manual === 1,
                relationsRepointed: 0,
            };
        },
        rename: renameArtifactAfterMerge,
    },
    npcs: {
        reconciliationType: 'npc',
        mediaType: 'npc',
        fragmentType: 'DOSSIER_UPDATE',
        fields: npcFields,
        list: (campaignId) => getAllNpcs(campaignId) as unknown as MergeEntity[],
        getByShortId: (campaignId, shortId) =>
            (getNpcByShortId(campaignId, shortId) as MergeEntity | null) ?? null,
        getByName: (campaignId, name) =>
            (npcRepository.findNpcByName(campaignId, name) as MergeEntity | null) ?? null,
        history: historyByKey('npcs'),
        officialHeader: (name) => officialNpcHeader(name),
        referenceRows: npcReferenceRows,
        prepare: async (survivor, drops, opts) => {
            const override = opts.description?.trim();
            if (override) return { description: override, bioAutoMerged: false };
            if (!opts.autoMergeDescription) return { bioAutoMerged: false };

            let description = String(survivor.description ?? '');
            let bioAutoMerged = false;
            for (const drop of drops) {
                const sourceDescription = String(drop.description ?? '');
                if (!sourceDescription) continue;
                const merged = await smartMergeBios(survivor.name, description, sourceDescription);
                bioAutoMerged = bioAutoMerged || merged !== description;
                description = merged;
            }
            return { description: description || undefined, bioAutoMerged };
        },
        applyDrop: (_campaignId, drop, survivor, prepared) => {
            const report = mergeNpcsPrepared(drop.id, survivor.id, {
                mergedDescription: prepared.description,
                bioAutoMerged: prepared.bioAutoMerged,
            });
            if (!report) throw new Error(`NPC "${drop.name}" could not be merged`);
            return {
                shortIdRegenerated: report.shortIdRegenerated,
                manualPropagated: report.manualPropagated,
                relationsRepointed: 0,
            };
        },
        rename: renameNpcAfterMerge,
    },
    factions: {
        reconciliationType: 'faction',
        fragmentType: 'FACTION_UPDATE',
        fields: factionFields,
        // The Party faction is structural and cannot be absorbed/deleted.
        list: (campaignId) =>
            factionRepository.listFactions(campaignId, false) as unknown as MergeEntity[],
        getByShortId: (campaignId, shortId) =>
            (factionRepository.getFactionByShortId(campaignId, shortId) as MergeEntity | null) ?? null,
        getByName: (campaignId, name) =>
            (factionRepository.findFactionByName(campaignId, name) as MergeEntity | null) ?? null,
        history: historyByKey('factions'),
        officialHeader: (name) => officialFactionHeader(name),
        referenceRows: factionReferenceRows,
        relations: (campaignId, entity, survivor) => {
            const targetRelations = new Set(
                (db.prepare(`
                    SELECT entity_type, entity_id
                    FROM faction_affiliations
                    WHERE faction_id = ?
                `).all(survivor.id) as Array<{ entity_type: string; entity_id: number }>)
                    .map((row) => `${row.entity_type}:${row.entity_id}`),
            );
            const memberships = factionRepository
                .listFactionMembersDetailed(entity.id, false)
                .map((row) => ({
                    relationType: 'membership',
                    label: `${row.name ?? `${row.entity_type}:${row.entity_id}`} · ${row.role}`,
                    action: targetRelations.has(`${row.entity_type}:${row.entity_id}`)
                        ? 'deduplicated' as const
                        : 'repointed' as const,
                }));
            const artifacts = db.prepare(`
                SELECT name FROM artifacts
                WHERE campaign_id = ? AND faction_id = ?
                ORDER BY name
            `).all(campaignId, entity.id) as Array<{ name: string }>;
            return [
                ...memberships,
                ...artifacts.map((artifact) => ({
                    relationType: 'artifact',
                    label: artifact.name,
                    action: 'repointed' as const,
                })),
            ];
        },
        prepare: async (survivor, drops, opts) => {
            const override = opts.description?.trim();
            if (override) return { description: override, bioAutoMerged: false };
            const inherited = String(survivor.description ?? '').trim()
                || drops.map((drop) => String(drop.description ?? '').trim()).find(Boolean);
            return { description: inherited || undefined, bioAutoMerged: false };
        },
        validateSelection: (survivor, drops) =>
            [survivor, ...drops].some((entity) => entity.is_party === 1)
                ? 'The Party faction cannot be merged'
                : null,
        applyDrop: (campaignId, drop, survivor, prepared) => {
            const report = factionRepository.mergeFactionsById(
                campaignId,
                drop.id,
                survivor.id,
                prepared.description,
            );
            if (!report) throw new Error(`Faction "${drop.name}" could not be merged`);
            return {
                shortIdRegenerated: report.shortIdRegenerated,
                manualPropagated: report.manualPropagated,
                relationsRepointed: report.affiliationsRepointed + report.artifactsRepointed,
            };
        },
        rename: renameFactionAfterMerge,
    },
    quests: {
        reconciliationType: 'quest',
        fragmentType: 'QUEST_UPDATE',
        fields: questFields,
        list: (campaignId) =>
            questRepository.listAllQuests(campaignId).map((quest) => named(quest, spelledAs('quests'))!),
        getByShortId: (campaignId, shortId) =>
            named(questRepository.getQuestByShortId(campaignId, shortId), spelledAs('quests')),
        getByName: (campaignId, name) =>
            named(questRepository.findQuestByTitle(campaignId, name), spelledAs('quests')),
        history: historyByKey('quests'),
        officialHeader: (name) => officialQuestHeader(name),
        referenceRows: () => [],
        prepare: inheritDescription,
        validateSelection: rejectCaseTwins,
        applyDrop: (campaignId, drop, survivor, prepared) => {
            foldCard(campaignId, 'QUEST_UPDATE', officialQuestHeader(drop.name), officialQuestHeader(survivor.name));
            if (!questRepository.mergeQuests(drop.id, survivor.id, prepared.description)) {
                throw new Error(`Quest "${drop.name}" could not be merged`);
            }
            return plainDrop;
        },
        rename: renameByGraph('quests', 'QUEST_UPDATE', officialQuestHeader),
        afterCommit: cascadeAfterMerge('quests'),
    },
    inventory: {
        reconciliationType: 'item',
        fragmentType: 'INVENTORY_UPDATE',
        fields: inventoryFields,
        list: (campaignId) =>
            inventoryRepository.listAllInventory(campaignId).map((item) => named(item, spelledAs('inventory'))!),
        getByShortId: (campaignId, shortId) =>
            named(inventoryRepository.getInventoryItemByShortId(campaignId, shortId), spelledAs('inventory')),
        getByName: (campaignId, name) =>
            named(inventoryRepository.findInventoryItemByName(campaignId, name), spelledAs('inventory')),
        history: historyByKey('inventory'),
        officialHeader: (name) => officialItemHeader(name),
        referenceRows: () => [],
        // The descriptions are concatenated by the repository; only a typed one replaces them.
        prepare: async (_survivor, _drops, opts) => ({
            description: opts.description?.trim() || undefined,
            bioAutoMerged: false,
        }),
        validateSelection: rejectCaseTwins,
        applyDrop: (campaignId, drop, survivor, prepared) => {
            foldCard(campaignId, 'INVENTORY_UPDATE', officialItemHeader(drop.name), officialItemHeader(survivor.name));
            if (!inventoryRepository.mergeInventoryItems(drop.id, survivor.id)) {
                throw new Error(`Item "${drop.name}" could not be merged`);
            }
            if (prepared.description) {
                db.prepare('UPDATE inventory SET description = ?, rag_sync_needed = 1 WHERE id = ?')
                    .run(prepared.description, survivor.id);
            }
            return plainDrop;
        },
        rename: renameByGraph('inventory', 'INVENTORY_UPDATE', officialItemHeader),
        afterCommit: cascadeAfterMerge('inventory'),
    },
    bestiary: {
        reconciliationType: 'monster',
        mediaType: 'monster',
        fragmentType: 'BESTIARY_UPDATE',
        fields: bestiaryFields,
        list: (campaignId) => bestiaryRepository.listAllMonsters(campaignId) as unknown as MergeEntity[],
        getByShortId: (campaignId, shortId) =>
            (bestiaryRepository.getMonsterByShortId(campaignId, shortId) as unknown as MergeEntity | null) ?? null,
        getByName: (campaignId, name) =>
            (bestiaryRepository.findMonsterByName(campaignId, name) as unknown as MergeEntity | null) ?? null,
        history: historyByKey('bestiary'),
        officialHeader: (name) => officialBestiaryHeader(name),
        referenceRows: () => [],
        prepare: inheritDescription,
        validateSelection: rejectCaseTwins,
        applyDrop: (campaignId, drop, survivor, prepared) => {
            foldCard(campaignId, 'BESTIARY_UPDATE', officialBestiaryHeader(drop.name), officialBestiaryHeader(survivor.name));
            if (!bestiaryRepository.mergeMonsters(drop.id, survivor.id, prepared.description)) {
                throw new Error(`Monster "${drop.name}" could not be merged`);
            }
            return plainDrop;
        },
        rename: renameByGraph('bestiary', 'BESTIARY_UPDATE', officialBestiaryHeader),
        afterCommit: cascadeAfterMerge('bestiary'),
    },
    locations: {
        reconciliationType: 'location',
        mediaType: 'location',
        fragmentType: 'ATLAS_UPDATE',
        fields: placeFields,
        list: listPlaces,
        // The whole path, each half stripped of its article: a pair split differently
        // («Pestum - City» | «Hall» against «Pestum» | «City - Hall») is the same place.
        matchKey: (entity) => {
            const place = placeOf(entity);
            return `${normalizeForIndex(place.macro)} ${normalizeForIndex(place.micro)}`;
        },
        pairEvidence: (a, b) => {
            const evidence = placeNameSimilarity(placeOf(a), placeOf(b));
            return evidence.score >= PLACE_DUPLICATE_BAR ? evidence : null;
        },
        getByShortId: (campaignId, shortId) =>
            named(locationRepository.getAtlasEntryByShortId(campaignId, shortId), placeLabel),
        getByName: getPlaceByLabel,
        history: historyByKey('locations'),
        officialHeader: (name) => {
            const place = splitPlace(name);
            return place ? officialPlaceHeader(place.macro, place.micro) : officialPlaceHeader(name, '');
        },
        referenceRows: () => [],
        prepare: inheritDescription,
        validateSelection: rejectCaseTwins,
        validateFinalName: (finalName) =>
            splitPlace(finalName) ? null : 'A place name must read "Region - Place"',
        applyDrop: (campaignId, drop, survivor, prepared) => {
            const target = locationRepository.getAtlasEntry(survivor.id);
            if (!target) throw new Error(`Place survivor "${survivor.name}" not found`);
            foldCard(
                campaignId,
                'ATLAS_UPDATE',
                officialPlaceHeader(String(drop.macro_location), String(drop.micro_location)),
                officialPlaceHeader(String(target.macro_location), String(target.micro_location)),
            );
            const merged = locationRepository.mergeAtlasEntries(
                drop.id,
                target.id,
                prepared.description ?? String(target.description ?? ''),
            );
            if (!merged) throw new Error(`Place "${drop.name}" could not be merged`);
            return plainDrop;
        },
        rename: (campaignId, survivorId, _oldName, newName) => {
            const from = locationRepository.getAtlasEntry(survivorId);
            const to = splitPlace(newName);
            if (!from || !to || !locationRepository.renameAtlasEntry(survivorId, to.macro, to.micro)) {
                throw new Error(`Place "${newName}" could not be renamed`);
            }
            return {
                historyRepointed: locationRepository.countAtlasHistory(survivorId),
                ragHeadersRewritten: knowledgeRepository.rewriteEntityRagHeader(
                    campaignId,
                    'ATLAS_UPDATE',
                    officialPlaceHeader(from.macro_location, from.micro_location),
                    officialPlaceHeader(to.macro, to.micro),
                ),
                ragRefsRewritten: 0,
            };
        },
        afterCommit: cascadeAfterMerge('locations'),
    },
};
