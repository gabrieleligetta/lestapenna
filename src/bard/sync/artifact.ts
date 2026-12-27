/**
 * Bard Sync - Artifact: sync towards the RAG with bio regeneration.
 * Single card builder + shared batch loop (see entitySync.ts).
 */

import { clearArtifactDirtyFlag, getDirtyArtifacts } from '../../db';
import { artifactRepository } from '../../db/repositories/ArtifactRepository';
import { ingestEntitySnapshot } from '../rag';
import { syncDirtyInBatches, formatHistoryEvents, manualBioOverride, RAG_PRIORITY_FOOTER } from './entitySync';
import { officialArtifactHeader } from '../rag/cardHeaders';
import { createEntityRef } from '../../db/utils';
import { logger } from '../../utils/logger';

const log = logger('Sync/Artifact');

function buildArtifactRagContent(artifact: any, bio: string): string {
    let ragContent = `${officialArtifactHeader(artifact.name)}\n`;
    ragContent += `FULL DESCRIPTION: ${bio}\n`;
    if (artifact.effects) ragContent += `KNOWN EFFECTS: ${artifact.effects}\n`;
    if (artifact.status) ragContent += `STATUS: ${artifact.status}\n`;
    if (artifact.is_cursed) {
        ragContent += `CURSED: yes\n`;
        if (artifact.curse_description) ragContent += `CURSE: ${artifact.curse_description}\n`;
    }
    if (artifact.owner_name) ragContent += `CURRENT OWNER: ${artifact.owner_name} (${artifact.owner_type})\n`;
    if (artifact.location_macro || artifact.location_micro) {
        ragContent += `LOCATION: ${artifact.location_macro || ''} ${artifact.location_micro ? '- ' + artifact.location_micro : ''}\n`;
    }
    return ragContent + RAG_PRIORITY_FOOTER;
}

/** Writes the card and lowers the flag, and lowers it only if the card was written. */
async function ingestArtifact(campaignId: number, artifact: any, bio: string): Promise<boolean> {
    const written = await ingestEntitySnapshot(campaignId, 'ARTIFACT_UPDATE', buildArtifactRagContent(artifact, bio), [artifact.name],
        undefined, createEntityRef('artifact', artifact.id));
    if (written) clearArtifactDirtyFlag(artifact.id);
    return written;
}

/**
 * The artifact's card, written from what is already stored.
 *
 * No model is asked anything, which is what makes it usable on a rename and on a hand-written
 * edit: the name or the words change, and the words are already there. Same shape as
 * `rebuildAtlasCard` and `rebuildNpcCard`, which the rename cascade already uses.
 */
export async function rebuildArtifactCard(campaignId: number, artifactId: number): Promise<boolean> {
    const artifact = artifactRepository.getArtifact(artifactId);
    if (!artifact) return false;
    return ingestArtifact(campaignId, artifact, artifact.description ?? '');
}

/**
 * Batch sync of every dirty artifact.
 */
export async function syncAllDirtyArtifacts(campaignId: number): Promise<number> {
    const dirty = getDirtyArtifacts(campaignId);
    if (dirty.length === 0) {
        log.info(`Campaign ${campaignId}: no artifact is waiting.`);
        return 0;
    }

    log.info(`Campaign ${campaignId}: ${dirty.length} artifacts to sync`, {
        entities: dirty.map((artifact: any) => artifact.name).join(', '),
    });

    return syncDirtyInBatches(dirty, 'ARTIFACT',
        (artifact: any) => ({
            entity: artifact,
            name: artifact.name,
            context: {
                name: artifact.name,
                campaignId,
                currentDesc: artifact.description || '',
                manualDescription: manualBioOverride(artifact) ?? undefined,
            },
            history: formatHistoryEvents(artifactRepository.getArtifactHistory(artifact.id) as any) || 'No events.'
        }),
        async (artifact: any, newDesc: string) => {
            artifactRepository.updateArtifactDescription(artifact.id, newDesc);
            await ingestArtifact(campaignId, artifact, newDesc);
        }
    );
}
