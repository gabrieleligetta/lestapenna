/**
 * A known entity changing name, the same way for every family.
 *
 * Before this, "same id, new name" meant something different in each ingestion path: the
 * artifact was renamed, the NPC and the faction kept their old name, the place was treated as
 * a new place (a deliberate guard: ids for places had pointed at the wrong row), and monsters
 * and items had no id at all. Session 26 showed the cost — «Regina Scarlatta» became the
 * «Regina d'Argento» in the chronicle while the sheet kept the old name.
 *
 * So a rename is now declared, not inferred. The Analyst writes the new name and, in
 * `previous_name`, the name it had (`RENAME_RULE` in `bard/prompts.ts`). Here it is accepted
 * only when that proof matches the record the id (or the old name) points at, so a wrong id
 * renames nothing. The write goes through the same cascade as an edit from the web
 * (`renameEntityCascade`): other tables, the RAG card, the stamped mentions — and, unlike the
 * web edit, it never marks the row as written by hand.
 */
import {
    artifactRepository,
    bestiaryRepository,
    factionRepository,
    inventoryRepository,
    locationRepository,
    npcRepository,
    questRepository,
} from '../../db';
import { normalizeForIndex } from '../../bard/reconciliation/entityIndex';
import { renameEntityCascade } from '../../services/entityRename';
import { resolveEntity } from '../../services/entityResolver';
import { namesOf } from '../../db/entityFamilies';
import { findByName, getById } from '../../db/repositories/shared';
import type { CrudRow } from '../../services/entityDeletion';
import { logger } from '../../utils/logger';

const log = logger('RenameOnIngest');

export type RenamableFamily = 'npcs' | 'locations' | 'factions' | 'quests' | 'inventory' | 'artifacts' | 'bestiary';

/** How each family renames a record; finding it is the resolver's job, spelling it the descriptor's. */
interface FamilyNaming {
    /** Writes the new name the way the repository moves it. Never marks the row manual. */
    rename(campaignId: number, row: CrudRow, next: string[]): boolean;
}

const NAMING: Record<RenamableFamily, FamilyNaming> = {
    npcs: {
        rename: (_campaignId, row, [next]) => npcRepository.renameNpc(row.id, next),
    },
    factions: {
        rename: (_campaignId, row, [next]) => factionRepository.renameFaction(row.id, next),
    },
    quests: {
        rename: (_campaignId, row, [next]) => questRepository.renameQuest(row.id, next),
    },
    inventory: {
        rename: (_campaignId, row, [next]) =>
            inventoryRepository.updateInventoryFields(row.id, { item_name: next }, false),
    },
    artifacts: {
        rename: (_campaignId, row, [next]) => artifactRepository.updateArtifactFields(row.id, { name: next }, false),
    },
    bestiary: {
        rename: (_campaignId, row, [next]) =>
            bestiaryRepository.updateBestiaryFields(row.id, { name: next }, false),
    },
    locations: {
        rename: (_campaignId, row, [macro, micro]) => locationRepository.renameAtlasEntry(row.id, macro, micro),
    },
};

export interface DeclaredRename {
    /** The short id the Analyst copied from the context, when it had one. */
    id?: unknown;
    /** The name the record had until now, as the Analyst quoted it (`previous_name`…). */
    previous?: ReadonlyArray<unknown>;
    /** The name it has from this session on. */
    next: ReadonlyArray<unknown>;
}

/**
 * The record a short id points at, with the names it is filed under.
 *
 * The id says WHICH record and wins over the name written next to it: a different name with no
 * declared rename is a spelling, not a new entity, so callers keep the filed name.
 */
export function knownByShortId(
    campaignId: number,
    family: RenamableFamily,
    id: unknown,
): { row: CrudRow; names: string[] } | null {
    const row = resolveEntity<CrudRow>(campaignId, family, { id });
    return row ? { row, names: namesOf(family, row) } : null;
}

const clean = (values: ReadonlyArray<unknown> | undefined) =>
    (values ?? []).map((value) => (typeof value === 'string' ? value.trim() : ''));
const sameNames = (a: string[], b: string[]) =>
    a.length === b.length && a.every((value, i) => normalizeForIndex(value) === normalizeForIndex(b[i]));

/**
 * Renames the record if, and only if, the Analyst declared it and the declaration holds.
 * Answers whether it did; either way the caller goes on with `next`, which now finds the row.
 */
export async function applyDeclaredRename(
    campaignId: number,
    family: RenamableFamily,
    declared: DeclaredRename,
): Promise<boolean> {
    const naming = NAMING[family];
    const previous = clean(declared.previous);
    const next = clean(declared.next);
    if (previous.length === 0 || previous.some((value) => !value) || next.some((value) => !value)) return false;
    if (sameNames(previous, next)) return false;

    const shortId = typeof declared.id === 'string' ? declared.id.trim() : '';
    // The id alone when there is one: here it is half of the proof, so a contradiction with the
    // names must reach the check below and refuse — not be settled in favour of the names, as
    // the resolver does for a place when it only has to identify one.
    const row = resolveEntity<CrudRow>(campaignId, family, shortId ? { id: shortId } : { names: previous });
    const label = (names: string[]) => names.join(' | ');

    if (!row) {
        log.warn(`${family}: rename "${label(previous)}" → "${label(next)}" refused, no such record`, { campaignId, shortId });
        return false;
    }
    // The proof: a wrong id points at a record whose name is not the one quoted.
    if (!sameNames(namesOf(family, row), previous)) {
        log.warn(`${family}: rename refused, [#${row.short_id}] is "${label(namesOf(family, row))}", not "${label(previous)}"`, { campaignId });
        return false;
    }
    if (row.is_manual === 1) {
        log.info(`${family}: "${label(previous)}" is kept, the record was written by hand`, { campaignId });
        return false;
    }
    const holder = findByName<CrudRow>(family, campaignId, next);
    if (holder && holder.id !== row.id) {
        // Two records that may be one: the merge wizard decides that, with its preview.
        log.warn(`${family}: rename refused, "${label(next)}" already belongs to [#${holder.short_id}]`, { campaignId });
        return false;
    }

    if (!naming.rename(campaignId, row, next)) {
        log.warn(`${family}: the repository refused "${label(previous)}" → "${label(next)}"`, { campaignId });
        return false;
    }
    const after = getById<CrudRow>(family, row.id);
    if (after) {
        try {
            await renameEntityCascade(campaignId, family, row, after);
        } catch (error) {
            // The row has its new name; what still holds the old one is left for db:coherence.
            log.warn(`${family}: cascade after rename incomplete`, { campaignId, reason: String(error) });
        }
    }
    log.info(`${family}: "${label(previous)}" → "${label(next)}" [#${row.short_id}]`, { campaignId });
    return true;
}
