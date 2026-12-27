/**
 * Bard Sync - Timeline synchronization functions
 */

import { getDirtyWorldEvents, getWorldEvent, clearWorldEventDirtyFlag } from '../../db';
import { ingestWorldEvent } from '../rag';

/**
 * Writes one timeline event into the memory, and settles the debt that asked for it.
 *
 * Extracted so the hourly sweep can reach this family at all. `ENTITY_GRAPH` hands a
 * `rebuildCard` the row it found dirty, and `timeline` declared none — so `waitingFor`
 * skipped exactly the events that were waiting (`ragSweep.service.ts`: `if (!graph.rebuildCard) continue`).
 * Production had thirty-one of them, flagged by every edit and lowered by nothing but the end
 * of a session. The batch pass below is now this function in a loop, so the two cannot
 * disagree about what writing an event means.
 */
export async function rebuildTimelineCard(campaignId: number, id: number): Promise<boolean> {
    const event = getWorldEvent(id);
    // The campaign is checked rather than assumed: the id arrives from a caller's row, and an
    // event belongs to one table's chronicle.
    if (!event || event.campaign_id !== campaignId || !event.description) return false;

    const written = await ingestWorldEvent(
        campaignId, event.session_id || 'MANUAL_ENTRY', event.description, event.event_type,
    );
    // Only against an event that reached the memory: an embedding failure is swallowed
    // downstream, and this flag is the only thing that would bring the sweep back for it.
    if (written) clearWorldEventDirtyFlag(id);
    return written;
}

/**
 * Batch sync of every dirty timeline event
 */
export async function syncAllDirtyTimeline(campaignId: number): Promise<number> {
    const dirtyEvents = getDirtyWorldEvents(campaignId);

    if (dirtyEvents.length === 0) {
        console.log('[Sync Timeline] Nessun evento da sincronizzare.');
        return 0;
    }

    console.log(`[Sync Timeline] Sincronizzazione batch di ${dirtyEvents.length} eventi...`);

    for (const evt of dirtyEvents) {
        try {
            await rebuildTimelineCard(campaignId, evt.id);
        } catch (e) {
            console.error(`[Sync Timeline] Errore sync evento #${evt.id}:`, e);
        }
    }

    return dirtyEvents.length;
}
