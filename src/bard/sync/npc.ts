/**
 * Bard Sync - NPC: sync of the dossier towards the RAG with bio regeneration.
 * Single card builder + shared batch loop (see entitySync.ts).
 */

import { getNpc, updateNpcDossier, clearNpcDirtyFlag, getDirtyNpcs, deleteEntityCards, getNpcHistory } from '../../db';
import type { NpcEntry } from '../../db/types';
import { ingestEntitySnapshot } from '../rag';
import { syncDirtyInBatches, formatHistoryEvents, manualBioOverride, RAG_PRIORITY_FOOTER } from './entitySync';
import { officialNpcHeader } from '../rag/cardHeaders';
import { createEntityRef } from '../../db/utils';
import { logger } from '../../utils/logger';

const log = logger('Sync/NPC');

function buildNpcRagContent(npcName: string, role: string, status: string, bio: string): string {
    return `${officialNpcHeader(npcName)}
ROLE: ${role}
STATUS: ${status}
FULL BIOGRAPHY: ${bio}
${RAG_PRIORITY_FOOTER}`;
}

/** The dossier's card, by its ref — by its header when it was written before cards had one. */
function dropNpcCard(campaignId: number, npc: { id: number; name: string }): void {
    deleteEntityCards(campaignId, {
        snapshotSessionId: 'DOSSIER_UPDATE', entityRef: createEntityRef('npc', npc.id), headerNeedle: officialNpcHeader(npc.name),
    });
}

/**
 * The dossier's card, written from what is already stored.
 *
 * No model is asked anything, which is what makes it usable on a rename: the biography does
 * not change when the name does, but the card carries the name in its header and in its
 * embedding, so it has to be written again or the Bard keeps answering under the old one.
 * Measured in production: «Pier» was renamed to «Vierre» and its card kept the old name.
 */
export async function rebuildNpcCard(campaignId: number, npcId: number, minBioLength = 0): Promise<boolean> {
    const npc = getNpc(npcId);
    if (!npc) return false;
    const bio = npc.description ?? '';
    if (bio.length <= minBioLength) {
        dropNpcCard(campaignId, npc);
        return false;
    }

    const written = await ingestEntitySnapshot(
        campaignId,
        'DOSSIER_UPDATE',
        buildNpcRagContent(npc.name, npc.role ?? '', npc.status ?? '', bio),
        [npc.name],
        undefined,
        createEntityRef('npc', npc.id),
    );
    // The card is written, so the entity is no longer waiting for one. Without this the
    // hourly sweep finds it again every hour and pays for the same embedding for ever —
    // measured in production the first time it ran: eight cards written, eight still
    // flagged, and every pass would have rewritten the same eight.
    //
    // Only if it really was written, though. An embedding failure is swallowed further down,
    // so this used to lower the flag for a card that did not exist, and the sweep — the one
    // thing that would have come back for it — never saw it again.
    if (written) clearNpcDirtyFlag(npc.id);
    return written;
}

/**
 * Updates the dossier, replaces the RAG card (only above `minBioLength`,
 * so stub biographies are not ingested) and clears the dirty flag.
 */
async function finalizeNpcSync(
    campaignId: number,
    npc: NpcEntry,
    role: string,
    status: string,
    description: string,
    minBioLength: number
): Promise<void> {
    updateNpcDossier(npc.id, { description, role });

    let settled = true;
    if (description.length > minBioLength) {
        settled = await ingestEntitySnapshot(
            campaignId,
            'DOSSIER_UPDATE',
            buildNpcRagContent(npc.name, role, status, description),
            [npc.name],
            undefined,
            createEntityRef('npc', npc.id),
        );
    } else {
        dropNpcCard(campaignId, npc);
    }

    // A card written, or a card deliberately not written: either way the dossier is no
    // longer waiting. An embedding that could not be bought is neither, and keeps the flag.
    if (settled) clearNpcDirtyFlag(npc.id);
}

/**
 * Batch sync of every dirty NPC.
 */
export async function syncAllDirtyNpcs(campaignId: number): Promise<number> {
    const dirtyNpcs = getDirtyNpcs(campaignId);

    if (dirtyNpcs.length === 0) {
        log.info(`Campaign ${campaignId}: no dossier is waiting.`);
        return 0;
    }

    log.info(`Campaign ${campaignId}: ${dirtyNpcs.length} dossiers to sync`, {
        entities: dirtyNpcs.map((npc: any) => npc.name).join(', '),
    });

    return syncDirtyInBatches(dirtyNpcs, 'NPC',
        (npc: any) => ({
            entity: npc,
            name: npc.name,
            context: {
                name: npc.name,
                role: npc.role || 'Sconosciuto',
                currentDesc: npc.description || '',
                // Through the shared reader, never a truthiness check: `''` is a DM who
                // deliberately blanked the bio, and `|| undefined` used to turn that into
                // «nobody wrote one» — handing the entity straight back to the model.
                manualDescription: manualBioOverride(npc) ?? undefined,
            },
            history: formatHistoryEvents(getNpcHistory(npc.id) as any)
        }),
        async (npc: any, newDesc: string) => {
            await finalizeNpcSync(campaignId, npc, npc.role || 'Sconosciuto', npc.status || 'Sconosciuto', newDesc, 50);
        }
    );
}
