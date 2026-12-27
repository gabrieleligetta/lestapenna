/**
 * Entity merge — survivor/loser merge for entities with full merge logic.
 *
 * Extracted from the `$npc merge` Discord command (commands/npcs/npc.ts) and from
 * `artifactRepository.mergeArtifacts` so it can be reused by the HTTP path (web app)
 * as well as by Discord. Both merges act on:
 *   1. the DB record (repoint history, delete loser, propagate is_manual/short_id)
 *   2. the RAG/historical memory (unified card timeline, migrate refs, invalidate vector cache)
 *
 * The artifact merge lives in the repository (artifactRepository.mergeArtifacts) because
 * that is where it already existed; here we only expose a thin wrapper for symmetry. The NPC
 * merge is orchestrated here because it has to coordinate the NPC repository + the knowledge
 * repository + smartMergeBios (LLM, optional) + invalidateEntityVectors.
 */

import { db } from '../../db/client';
import {
    updateNpcDossier,
    getNpc,
    migrateKnowledgeFragments,
    migrateRagNpcReferences,
    deleteNpc,
    artifactRepository,
    knowledgeRepository,
    factionRepository,
} from '../../db';
import { generateShortId } from '../../db/utils/idGenerator';
import { recordAliases } from '../../db/utils/aliases';
import { smartMergeBios } from './npc';
import { invalidateEntityVectors } from './semantic';
import { officialArtifactHeader, officialFactionHeader, officialNpcHeader } from '../rag/cardHeaders';

export interface MergeNpcOptions {
    /** A merged description that is already prepared (e.g. from fieldOverrides). When absent and
     *  autoMergeBio=true, it calls smartMergeBios (LLM). Otherwise the survivor's bio wins. */
    mergedDescription?: string;
    /** When true and no mergedDescription is supplied, it merges the bios via LLM (smartMergeBios). */
    autoMergeBio?: boolean;
}

export interface NpcMergeReport {
    historyRepointed: number;
    ragFragmentsMigrated: number;
    ragRefsMigrated: number;
    shortIdRegenerated: boolean;
    manualPropagated: boolean;
    bioAutoMerged: boolean;
}

export interface PreparedNpcMergeOptions {
    mergedDescription?: string;
    bioAutoMerged?: boolean;
}

/**
 * Merges a "source" NPC (loser) into a "target" (survivor), both by id.
 * Atomic DB transaction plus RAG cleanup; invalidateEntityVectors outside the transaction.
 * Returns null when either does not exist.
 */
export async function mergeNpcs(
    sourceId: number,
    targetId: number,
    opts: MergeNpcOptions = {}
): Promise<NpcMergeReport | null> {
    const source = getNpc(sourceId);
    const target = getNpc(targetId);
    if (!source || !target) return null;

    let mergedDescription = opts.mergedDescription;
    let bioAutoMerged = false;
    if (!mergedDescription && opts.autoMergeBio) {
        const sourceBio = source.description || '';
        const targetBio = target.description || '';
        if (sourceBio && targetBio) {
            mergedDescription = await smartMergeBios(target.name, targetBio, sourceBio);
            bioAutoMerged = !!mergedDescription;
        }
    }

    return mergeNpcsPrepared(sourceId, targetId, { mergedDescription, bioAutoMerged });
}

/**
 * Applies an already planned NPC merge. It is synchronous so it can be composed
 * into the N→1 transaction of the web flow; any AI calls happen beforehand,
 * in `mergeNpcs` or in the capability's registry.
 */
export function mergeNpcsPrepared(
    sourceId: number,
    targetId: number,
    opts: PreparedNpcMergeOptions = {},
): NpcMergeReport | null {
    const source = getNpc(sourceId);
    const target = getNpc(targetId);
    if (!source || !target || sourceId === targetId) return null;
    const campaignId = target.campaign_id;

    const propagateManual = target.is_manual !== 1 && source.is_manual === 1;
    const shortIdCollision = target.short_id && target.short_id === source.short_id;

    const report: NpcMergeReport = {
        historyRepointed: 0,
        ragFragmentsMigrated: 0,
        ragRefsMigrated: 0,
        shortIdRegenerated: false,
        manualPropagated: propagateManual,
        bioAutoMerged: opts.bioAutoMerged ?? false,
    };

    db.transaction(() => {
        // 1. The source's history becomes the survivor's: key and name copy together.
        report.historyRepointed = db.prepare(
            `UPDATE npc_history SET entity_id = ?, npc_name = ? WHERE entity_id = ?`
        ).run(targetId, target.name, sourceId).changes;

        // 2. The merged biography, when one was prepared.
        if (opts.mergedDescription) {
            updateNpcDossier(targetId, { description: opts.mergedDescription, isManual: true });
        }

        // 3. Propagate manual + regenerate the survivor's short_id
        if (propagateManual) {
            db.prepare(
                `UPDATE npc_dossier SET is_manual = 1, manual_description = COALESCE(?, manual_description) WHERE id = ?`
            ).run(source.manual_description ?? null, targetId);
        }
        if (shortIdCollision) {
            const newShortId = generateShortId('npc_dossier');
            db.prepare(`UPDATE npc_dossier SET short_id = ? WHERE id = ?`)
                .run(newShortId, targetId);
            // The portrait gallery and appearance card are keyed on the old
            // short_id too — repoint them or the merge silently orphans them.
            db.prepare(`UPDATE entity_media SET entity_key = ? WHERE campaign_id = ? AND entity_type = 'npc' AND entity_key = ?`)
                .run(newShortId, campaignId, target.short_id);
            db.prepare(`UPDATE entity_profile SET entity_key = ? WHERE campaign_id = ? AND entity_type = 'npc' AND entity_key = ?`)
                .run(newShortId, campaignId, target.short_id);
            report.shortIdRegenerated = true;
        }

        // 3b. From now on the survivor also answers to the name just absorbed.
        //     A merge is a person stating that the two records are one entity; that
        //     statement used to be deleted along with the loser, and with it the
        //     aliases the loser had already collected.
        recordAliases(
            campaignId,
            'npc_dossier',
            { id: targetId, name: target.name },
            { id: sourceId, name: source.name, aliases: source.aliases },
        );

        // 4. Move faction_affiliations (conflict-delete: if the target already has an affiliation
        //    with the same faction, drop the source's instead of violating the unique).
        const sourceAffiliations = db.prepare(
            `SELECT id, faction_id FROM faction_affiliations WHERE entity_type = 'npc' AND entity_id = ?`
        ).all(sourceId) as { id: number; faction_id: number }[];
        for (const aff of sourceAffiliations) {
            const conflict = db.prepare(
                `SELECT id FROM faction_affiliations WHERE faction_id = ? AND entity_type = 'npc' AND entity_id = ?`
            ).get(aff.faction_id, targetId) as { id: number } | undefined;
            if (conflict) {
                db.prepare(`DELETE FROM faction_affiliations WHERE id = ?`).run(aff.id);
            } else {
                db.prepare(`UPDATE faction_affiliations SET entity_id = ? WHERE id = ?`).run(targetId, aff.id);
            }
        }

        // 5. Unify the DOSSIER_UPDATE cards: a single canonical fragment, with
        //    the current state and the full history of both identities.
        knowledgeRepository.mergeEntityRagSnapshots(
            campaignId,
            'DOSSIER_UPDATE',
            officialNpcHeader(source.name),
            officialNpcHeader(target.name),
        );

        // 6. The name lists of the remaining fragments (session chunks) follow.
        migrateKnowledgeFragments(campaignId, source.name, target.name);

        // 7. The typed references (npc:SOURCE → npc:TARGET).
        report.ragRefsMigrated = migrateRagNpcReferences(campaignId, sourceId, targetId);

        // 8. The source goes; its history has already moved.
        deleteNpc(sourceId);
    })();

    // The survivor inherited the source's affiliations and events: every
    // faction either belonged to may now read a different set of contributions.
    factionRepository.recomputeAlignments(campaignId);

    // Outside the transaction: invalidates the entity vector cache (bard layer).
    try {
        invalidateEntityVectors(campaignId);
    } catch (e) {
        console.warn('[Merge] ⚠️ invalidateEntityVectors skip:', (e as Error).message);
    }

    console.log(`[Merge] 👤 NPC merged: ${source.name} -> ${target.name} (hist=${report.historyRepointed}, refs=${report.ragRefsMigrated})`);
    return report;
}

/** Folds an artifact into another, both by id. The full logic lives in artifactRepository.mergeArtifacts. */
export function mergeArtifacts(sourceId: number, targetId: number, mergedDescription?: string): boolean {
    return artifactRepository.mergeArtifacts(sourceId, targetId, mergedDescription);
}

// --- Renaming the survivor after a merge (final_name chosen by the user) ---

export interface RenameReport {
    historyRepointed: number;
    ragHeadersRewritten: number;
    ragRefsRewritten: number;
}

/** Renames the surviving artifact to the final name chosen by the user (when
 *  `final_name` ≠ the survivor's current name). Updates the record, repoints the history,
 *  rewrites the header of the ARTIFACT_UPDATE RAG card + the INVENTORY_UPDATE refs to the
 *  new name, invalidates the vector cache. No LLM call. */
export function renameArtifactAfterMerge(
    campaignId: number,
    survivorId: number,
    oldName: string,
    newName: string,
): RenameReport {
    const report: RenameReport = { historyRepointed: 0, ragHeadersRewritten: 0, ragRefsRewritten: 0 };
    if (!oldName || !newName || oldName === newName) return report;
    const oldHeader = officialArtifactHeader(oldName);
    const newHeader = officialArtifactHeader(newName);
    db.transaction(() => {
        db.prepare(`UPDATE artifacts SET name = ?, rag_sync_needed = 1 WHERE id = ?`).run(newName, survivorId);
        // The name it used to carry is still the name the table says out loud.
        recordAliases(campaignId, 'artifacts', { id: survivorId, name: newName }, { name: oldName });
        const h = db.prepare('UPDATE artifact_history SET artifact_name = ? WHERE entity_id = ?').run(newName, survivorId);
        report.historyRepointed = h.changes;
        report.ragHeadersRewritten = knowledgeRepository.rewriteEntityRagHeader(campaignId, 'ARTIFACT_UPDATE', oldHeader, newHeader);
        report.ragRefsRewritten = knowledgeRepository.rewriteArtifactRagNameRefs(campaignId, oldName, newName);
    })();
    try { invalidateEntityVectors(campaignId); } catch (e) { console.warn('[Merge] ⚠️ invalidateEntityVectors skip:', (e as Error).message); }
    console.log(`[Merge] ✏️ Artifact survivor renamed: "${oldName}" → "${newName}" (hist=${report.historyRepointed}, refs=${report.ragRefsRewritten})`);
    return report;
}

/** Renames the surviving NPC to the final name. Rewrites the DOSSIER_UPDATE
 header */
export function renameNpcAfterMerge(
    campaignId: number,
    survivorId: number,
    oldName: string,
    newName: string,
): RenameReport {
    const report: RenameReport = { historyRepointed: 0, ragHeadersRewritten: 0, ragRefsRewritten: 0 };
    if (!oldName || !newName || oldName === newName) return report;
    const oldHeader = officialNpcHeader(oldName);
    const newHeader = officialNpcHeader(newName);
    db.transaction(() => {
        db.prepare(`UPDATE npc_dossier SET name = ?, rag_sync_needed = 1 WHERE id = ?`).run(newName, survivorId);
        // The name it used to carry is still the name the table says out loud.
        recordAliases(campaignId, 'npc_dossier', { id: survivorId, name: newName }, { name: oldName });
        const h = db.prepare('UPDATE npc_history SET npc_name = ? WHERE entity_id = ?').run(newName, survivorId);
        report.historyRepointed = h.changes;
        report.ragHeadersRewritten = knowledgeRepository.rewriteEntityRagHeader(campaignId, 'DOSSIER_UPDATE', oldHeader, newHeader);
        report.ragRefsRewritten = knowledgeRepository.rewriteNpcRagAssociatedRefs(campaignId, oldName, newName);
    })();
    try { invalidateEntityVectors(campaignId); } catch (e) { console.warn('[Merge] ⚠️ invalidateEntityVectors skip:', (e as Error).message); }
    console.log(`[Merge] ✏️ NPC survivor renamed: "${oldName}" → "${newName}" (hist=${report.historyRepointed}, refs=${report.ragRefsRewritten})`);
    return report;
}

/** Renames the surviving faction and keeps the history, the official FACTION_UPDATE
 * card and the by-name references stored in the RAG fragments consistent. */
export function renameFactionAfterMerge(
    campaignId: number,
    survivorId: number,
    oldName: string,
    newName: string,
): RenameReport {
    const report: RenameReport = { historyRepointed: 0, ragHeadersRewritten: 0, ragRefsRewritten: 0 };
    if (!oldName || !newName || oldName === newName) return report;
    const oldHeader = officialFactionHeader(oldName);
    const newHeader = officialFactionHeader(newName);

    db.transaction(() => {
        const renamed = db.prepare(`
            UPDATE factions
            SET name = ?, rag_sync_needed = 1, last_updated = CURRENT_TIMESTAMP
            WHERE id = ? AND campaign_id = ?
        `).run(newName, survivorId, campaignId);
        if (renamed.changes !== 1) throw new Error('Faction survivor could not be renamed');
        // The name it used to carry is still the name the table says out loud.
        recordAliases(campaignId, 'factions', { id: survivorId, name: newName }, { name: oldName });

        const history = db.prepare('UPDATE faction_history SET faction_name = ? WHERE entity_id = ?').run(newName, survivorId);
        report.historyRepointed = history.changes;
        report.ragHeadersRewritten = knowledgeRepository.rewriteEntityRagHeader(
            campaignId,
            'FACTION_UPDATE',
            oldHeader,
            newHeader,
        );
        report.ragRefsRewritten = knowledgeRepository.rewriteFactionRagAssociatedRefs(
            campaignId,
            oldName,
            newName,
        );
    })();

    try {
        invalidateEntityVectors(campaignId);
    } catch (error) {
        console.warn('[Merge] ⚠️ invalidateEntityVectors skip:', (error as Error).message);
    }
    console.log(`[Merge] ✏️ Faction survivor renamed: "${oldName}" → "${newName}" (hist=${report.historyRepointed}, refs=${report.ragRefsRewritten})`);
    return report;
}
