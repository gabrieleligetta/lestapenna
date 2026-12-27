/**
 * Artifact Repository - CRUD and history operations for magical artifacts
 */

import { db } from '../client';
import {
    EntityNameConflictError, clearDirty, countEntities, findByName, getById, getByShortId, historyOf, listEntities, ListOptions, markDirty, NO_LIMIT,
} from './shared';
import { knowledgeRepository } from './KnowledgeRepository';
import { ArtifactEntry, ArtifactHistoryEntry, ArtifactStatus, ArtifactOwnerType } from '../types';
import { recordAliases } from '../utils/aliases';
import { generateShortId, withShortIdRetry } from '../utils/idGenerator';
import { officialArtifactHeader } from '../../bard/rag/cardHeaders';

export interface ArtifactDetails {
    description?: string;
    effects?: string;
    is_cursed?: boolean;
    curse_description?: string;
    owner_type?: ArtifactOwnerType;
    owner_name?: string;
    location_macro?: string;
    location_micro?: string;
    faction_id?: number;
}

export const artifactRepository = {
    upsertArtifact: (
        campaignId: number,
        name: string,
        status: ArtifactStatus = 'FUNCTIONAL',
        sessionId?: string,
        details?: ArtifactDetails,
        isManual: boolean = false,
        timestamp?: number
    ): number => db.transaction((): number => {
        // Check if exists to determine if we need a new short_id
        const existing = findByName<ArtifactEntry>('artifacts', campaignId, [name]);

        const upsert = db.prepare(`
            INSERT INTO artifacts (
                campaign_id, name, status, description, effects,
                is_cursed, curse_description, owner_type, owner_name,
                location_macro, location_micro, faction_id,
                first_session_id, rag_sync_needed, is_manual, short_id, manual_description
            )
            VALUES (
                $campaignId, $name, $status, $description, $effects,
                $isCursed, $curseDesc, $ownerType, $ownerName,
                $locationMacro, $locationMicro, $factionId,
                $sessionId, 1, $isManual, $shortId, CASE WHEN $isManual = 1 THEN $description ELSE NULL END
            )
            ON CONFLICT(campaign_id, name COLLATE NOCASE)
            DO UPDATE SET
                status = COALESCE($status, status),
                description = COALESCE($description, description),
                effects = COALESCE($effects, effects),
                is_cursed = COALESCE($isCursed, is_cursed),
                curse_description = COALESCE($curseDesc, curse_description),
                owner_type = COALESCE($ownerType, owner_type),
                owner_name = COALESCE($ownerName, owner_name),
                location_macro = COALESCE($locationMacro, location_macro),
                location_micro = COALESCE($locationMicro, location_micro),
                faction_id = COALESCE($factionId, faction_id),
                last_updated = CURRENT_TIMESTAMP,
                rag_sync_needed = 1,
                is_manual = CASE WHEN $isManual = 1 THEN 1 ELSE is_manual END,
                manual_description = CASE WHEN $isManual = 1 THEN $description ELSE manual_description END
        `);
        const baseParams = {
            campaignId,
            name,
            status,
            description: details?.description || null,
            effects: details?.effects || null,
            isCursed: details?.is_cursed ? 1 : 0,
            curseDesc: details?.curse_description || null,
            ownerType: details?.owner_type || null,
            ownerName: details?.owner_name || null,
            locationMacro: details?.location_macro || null,
            locationMicro: details?.location_micro || null,
            factionId: details?.faction_id || null,
            sessionId: sessionId || null,
            isManual: isManual ? 1 : 0
        };
        // Keep the existing row's short_id on update; on insert, let the DB
        // unique index guarantee uniqueness and recover the rare race via retry.
        let shortId: string;
        if (existing?.short_id) {
            shortId = existing.short_id;
            upsert.run({ ...baseParams, shortId });
        } else {
            shortId = withShortIdRetry('artifacts', sid => upsert.run({ ...baseParams, shortId: sid }));
        }

        console.log(`[Artifact] ✨ Artefatto tracciato/aggiornato: ${name} [#${shortId}]`);
        return findByName<ArtifactEntry>('artifacts', campaignId, [name])!.id;
    }).immediate(),

    getArtifact: (id: number): ArtifactEntry | null => getById<ArtifactEntry>('artifacts', id),

    /** Exact, case-insensitive. For what a model wrote or a person typed — never as a key. */
    findArtifactByName: (campaignId: number, name: string): ArtifactEntry | null =>
        findByName<ArtifactEntry>('artifacts', campaignId, [name]),

    getArtifactByShortId: (campaignId: number, shortId: string): ArtifactEntry | null =>
        getByShortId<ArtifactEntry>('artifacts', campaignId, shortId),

    listAllArtifacts: (campaignId: number): ArtifactEntry[] => {
        return db.prepare(`
            SELECT * FROM artifacts 
            WHERE campaign_id = ? 
            ORDER BY name ASC
        `).all(campaignId) as ArtifactEntry[];
    },

    listArtifacts: (campaignId: number, limit: number = NO_LIMIT, offset: number = 0, opts: ListOptions = {}): ArtifactEntry[] =>
        listEntities<ArtifactEntry>('artifacts', '*', campaignId, 'last_updated DESC', { limit, offset, ...opts }),

    countArtifacts: (campaignId: number, opts: ListOptions = {}): number =>
        countEntities('artifacts', campaignId, opts),

    deleteArtifact: (id: number): boolean => db.transaction(() => {
        db.prepare('DELETE FROM artifact_history WHERE entity_id = ?').run(id);
        return db.prepare('DELETE FROM artifacts WHERE id = ?').run(id).changes > 0;
    })(),

    addArtifactEvent: (
        artifactId: number,
        sessionId: string | null,
        description: string,
        eventType: string,
        isManual: boolean = false,
        timestamp?: number
    ): void => {
        db.prepare(`
            INSERT INTO artifact_history (campaign_id, entity_id, artifact_name, session_id, description, event_type, timestamp, is_manual)
            SELECT campaign_id, id, name, ?, ?, ?, ?, ? FROM artifacts WHERE id = ?
        `).run(sessionId || null, description, eventType, timestamp || Date.now(), isManual ? 1 : 0, artifactId);
    },

    getArtifactHistory: (artifactId: number): ArtifactHistoryEntry[] => historyOf<ArtifactHistoryEntry>('artifacts', artifactId),

    markArtifactDirty: (id: number): void => markDirty('artifacts', id),

    getDirtyArtifacts: (campaignId: number): ArtifactEntry[] => {
        return db.prepare('SELECT * FROM artifacts WHERE campaign_id = ? AND rag_sync_needed = 1').all(campaignId) as ArtifactEntry[];
    },

    clearArtifactDirtyFlag: (id: number): void => clearDirty('artifacts', id),

    updateArtifactDescription: (id: number, description: string): void => {
        // "AND is_manual = 0" is the guarantee, not the convention: every caller of this helper is
        // the AI bio pipeline, and a row the DM wrote by hand must survive regeneration even when a
        // future call site forgets to check first.
        db.prepare('UPDATE artifacts SET description = ?, rag_sync_needed = 1 WHERE id = ? AND is_manual = 0').run(description, id);
    },

    /** Folds `sourceId` into `targetId`: history, RAG card and aliases follow; the source goes. */
    mergeArtifacts: (
        sourceId: number,
        targetId: number,
        mergedDescription?: string
    ): boolean => {
        const source = getById<ArtifactEntry>('artifacts', sourceId);
        const target = getById<ArtifactEntry>('artifacts', targetId);
        if (!source || !target || sourceId === targetId) return false;
        const campaignId = target.campaign_id;
        const oldName = source.name;
        const newName = target.name;

        // Propagate is_manual / manual_description from loser to survivor when the survivor
        // is not already manual: an explicit user merge must not lose manual data
        // (unlike AI regeneration, which respects the survivor's is_manual).
        const propagateManual =
            target && (target as any).is_manual !== 1 && (source as any).is_manual === 1;

        db.transaction(() => {
            // Merge into target
            const mergedDesc = mergedDescription || target.description || source.description;
            const mergedEffects = target.effects || source.effects;

            // Regenerate the survivor's short_id when it collides with the loser's (e.g. dup
            // "Corona di spine/Spine" both with short_id='fts4d').
            const shortIdCollision = target.short_id === source.short_id;
            if (shortIdCollision && target.short_id) {
                const newShortId = generateShortId('artifacts');
                db.prepare('UPDATE artifacts SET short_id = ? WHERE id = ?')
                    .run(newShortId, target.id);
                // The portrait gallery and appearance card are keyed on the old
                // short_id too — repoint them or the merge silently orphans them.
                db.prepare('UPDATE entity_media SET entity_key = ? WHERE campaign_id = ? AND entity_type = ? AND entity_key = ?')
                    .run(newShortId, campaignId, 'artifact', target.short_id);
                db.prepare('UPDATE entity_profile SET entity_key = ? WHERE campaign_id = ? AND entity_type = ? AND entity_key = ?')
                    .run(newShortId, campaignId, 'artifact', target.short_id);
            }

            const manualCols = propagateManual
                ? ', is_manual = 1, manual_description = COALESCE(?, manual_description)'
                : '';
            const updateParams: any[] = [mergedDesc, mergedEffects];
            if (propagateManual) updateParams.push((source as any).manual_description ?? null);
            updateParams.push(target.id);
            db.prepare(`
                UPDATE artifacts
                SET description = ?, effects = ?, rag_sync_needed = 1${manualCols}
                WHERE id = ?
            `).run(...updateParams);

            // Update history to point to new name + target id (before deleting the source)
            db.prepare('UPDATE artifact_history SET artifact_name = ?, entity_id = ? WHERE entity_id = ?')
                .run(newName, target.id, source.id);

            // Merge the loser's RAG state + history into the survivor's card.
            // Only one fragment remains, but no historical version is lost.
            knowledgeRepository.mergeEntityRagSnapshots(
                campaignId,
                'ARTIFACT_UPDATE',
                officialArtifactHeader(oldName),
                officialArtifactHeader(newName),
            );
            knowledgeRepository.rewriteArtifactRagNameRefs(campaignId, oldName, newName);

            // From now on the survivor also answers to the absorbed name: a merge
            // is a person stating the two are one item, and that statement used to
            // die with the deleted row.
            recordAliases(
                campaignId,
                'artifacts',
                { id: target.id, name: newName },
                { id: source.id, name: oldName, aliases: (source as any).aliases },
            );

            // Delete source
            db.prepare('DELETE FROM artifacts WHERE id = ?').run(source.id);
        })();

        // Outside the transaction: the entity vector cache (bard/layer) must be invalidated
        // after the commit. Lazy require to avoid a static db→bard dependency (and a cycle).
        try {
            const { invalidateEntityVectors } = require('../../bard/reconciliation/semantic');
            invalidateEntityVectors(campaignId);
        } catch (e) {
            console.warn('[Artifact] ⚠️ invalidateEntityVectors non disponibile (skip):', (e as Error).message);
        }

        console.log(`[Artifact] 🔀 Merged: ${oldName} -> ${newName}`);
        return true;
    },

    updateArtifactFields: (
        id: number,
        fields: Partial<{
            name: string;
            status: ArtifactStatus;
            description: string;
            effects: string;
            owner_type: ArtifactOwnerType;
            owner_name: string;
            location_macro: string;
            location_micro: string;
            is_cursed: boolean;
            curse_description: string;
        }>,
        isManual: boolean = false
    ): boolean => db.transaction((): boolean => {
        const artifact = getById<ArtifactEntry>('artifacts', id);
        if (!artifact) return false;
        if (fields.name !== undefined) {
            const other = findByName<ArtifactEntry>('artifacts', artifact.campaign_id, [fields.name]);
            if (other && other.id !== id) throw new EntityNameConflictError('artifacts', fields.name);
        }

        const updates: string[] = [];
        const params: any = { id: artifact.id };

        if (fields.name !== undefined) {
            updates.push('name = $name');
            params.name = fields.name;
        }

        if (fields.status !== undefined) {
            updates.push('status = $status');
            params.status = fields.status;
        }
        if (fields.description !== undefined) {
            updates.push('description = $description');
            params.description = fields.description;
            if (isManual) {
                updates.push('manual_description = $description');
            }
        }
        if (fields.effects !== undefined) {
            updates.push('effects = $effects');
            params.effects = fields.effects;
        }
        if (fields.owner_type !== undefined) {
            updates.push('owner_type = $ownerType');
            params.ownerType = fields.owner_type;
        }
        if (fields.owner_name !== undefined) {
            updates.push('owner_name = $ownerName');
            params.ownerName = fields.owner_name;
        }
        if (fields.location_macro !== undefined) {
            updates.push('location_macro = $locationMacro');
            params.locationMacro = fields.location_macro;
        }
        if (fields.location_micro !== undefined) {
            updates.push('location_micro = $locationMicro');
            params.locationMicro = fields.location_micro;
        }
        if (fields.is_cursed !== undefined) {
            updates.push('is_cursed = $isCursed');
            params.isCursed = fields.is_cursed ? 1 : 0;
        }
        if (fields.curse_description !== undefined) {
            updates.push('curse_description = $curseDesc');
            params.curseDesc = fields.curse_description;
        }

        if (updates.length === 0) return false;

        updates.push('rag_sync_needed = 1');
        updates.push('last_updated = CURRENT_TIMESTAMP');
        if (isManual) updates.push('is_manual = 1');

        const result = db.transaction(() => {
            const res = db.prepare(`UPDATE artifacts SET ${updates.join(', ')} WHERE id = $id`).run(params);

            if (fields.name !== undefined && res.changes > 0) {
                db.prepare('UPDATE artifact_history SET artifact_name = ? WHERE entity_id = ?').run(fields.name, artifact.id);
            }

            return res;
        })();

        return result.changes > 0;
    }).immediate()
};
