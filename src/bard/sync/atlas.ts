/**
 * Bard Sync - Atlas: sync towards the RAG with bio regeneration.
 * Single finalize + shared batch loop (see entitySync.ts).
 */

import { getAtlasEntry, clearAtlasDirtyFlag, getDirtyAtlasEntries, deleteEntityCards, getAtlasHistory, updateAtlasDescription } from '../../db';
import type { AtlasEntryFull } from '../../db/types';
import { ingestEntitySnapshot } from '../rag';
import { generateBio } from '../bio';
import { syncDirtyInBatches, formatHistoryEvents, manualBioOverride } from './entitySync';
import { officialPlaceHeader } from '../rag/cardHeaders';
import { createEntityRef } from '../../db/utils';
import { logger } from '../../utils/logger';

const log = logger('Sync/Atlas');

/**
 * Shortest description that earns a RAG card.
 *
 * Below it a place just discovered, with no events behind it, would be indexed as a line of
 * nothing — so the floor exists to keep junk out. It is also a cliff, which is what
 * `keepTheBetterDescription` is about.
 */
const CARD_FLOOR = 50;

const substantial = (text: string | null | undefined): boolean => Boolean(text && text.length > CARD_FLOOR);

/**
 * A regeneration may improve a description. It may not cost the entry its card.
 *
 * Measured in production: asked to rewrite «Pestum | Caverna del Fiume Sotterraneo», the bio
 * pass returned 37 characters where 203 stood — and because 37 is under the floor, the next
 * few lines deleted the card, and the line after that lowered the dirty flag. The entry was
 * left shorter, uncited and with nothing scheduled to try again, and every step of that
 * reported success. The same cliff waits for any place whose records thin out.
 *
 * So a new description that cannot carry a card never replaces one that can. What is already
 * written wins, and the card is rebuilt from it rather than deleted.
 */
function keepTheBetterDescription(place: AtlasEntryFull, fresh: string): string {
    if (substantial(fresh)) return fresh;

    const stored = getAtlasEntry(place.id)?.description ?? null;
    if (!substantial(stored)) return fresh;

    console.warn(`[Sync Atlas] ⚠️ ${place.macro_location} - ${place.micro_location}: rigenerazione di ${fresh.length} caratteri scartata, `
        + `ne restano ${stored!.length} già scritti (sotto ${CARD_FLOOR} la scheda RAG sparirebbe).`);
    return stored!;
}

/**
 * Updates the description, replaces the RAG card and clears the dirty flag.
 * A single place for both paths (single and batch).
 * NB: it only ingests when the description is substantial (> CARD_FLOOR chars) — this
 * avoids junk cards for locations just discovered with no events.
 */
/**
 * The place's card, written from the description already stored.
 *
 * No model is asked anything here, which is what makes it usable on a rename: the words
 * do not change when the name does, but the card carries the name in its own text and in
 * its embedding, so it has to be written again or the Bard keeps answering about a place
 * the atlas no longer has.
 */
export async function rebuildAtlasCard(campaignId: number, locationId: number): Promise<boolean> {
    const place = getAtlasEntry(locationId);
    if (!place) return false;
    const { macro_location: macro, micro_location: micro } = place;
    const description = place.description ?? '';
    if (!substantial(description)) {
        deleteEntityCards(campaignId, {
            snapshotSessionId: 'ATLAS_UPDATE', entityRef: createEntityRef('loc', place.id), locationId: place.id,
            headerNeedle: officialPlaceHeader(macro, micro),
        });
        return false;
    }

    const ragContent = `${officialPlaceHeader(macro, micro)}
MACRO REGION: ${macro}
SPECIFIC PLACE: ${micro}
FULL DESCRIPTION: ${description}
KEY: ${macro}|${micro}

(This official place record takes priority over earlier fragmentary information)`;

    // The atlas keys its card on macro|micro, which are the very fields a
    // place gets renamed on; the row id does not move.
    const written = await ingestEntitySnapshot(campaignId, 'ATLAS_UPDATE', ragContent, [],
        undefined, createEntityRef('loc', place.id));
    // Same reason as `rebuildNpcCard`: a card that is written is not still owed, and a
    // flag left up turns an hourly sweep into an hourly charge. And, for the same reason as
    // there, only when it was actually written.
    if (written) clearAtlasDirtyFlag(place.id);
    return written;
}

async function finalizeAtlasSync(campaignId: number, place: AtlasEntryFull, description: string): Promise<string> {
    description = keepTheBetterDescription(place, description);
    updateAtlasDescription(place.id, { description });
    const written = await rebuildAtlasCard(campaignId, place.id);
    // Three outcomes, and they are not the same. A card written lowered the flag inside. A
    // description too thin to index leaves it up *there*, on purpose — the sweep re-reads it
    // for free and will card it the day somebody writes something worth indexing — but here
    // the regeneration has just had its say, so the entry is settled rather than waiting.
    // The third is an embedding nobody could buy, and that one keeps the flag: it is the
    // only record that this place is still owed a card.
    if (!written && !substantial(description)) clearAtlasDirtyFlag(place.id);
    console.log(`[Sync Atlas] ✅ ${place.macro_location} - ${place.micro_location} sincronizzato.`);
    return description;
}

/**
 * Syncs an Atlas entry into the RAG (LAZY - only when needed).
 * Returns the description (regenerated or current).
 */
export async function syncAtlasEntryIfNeeded(
    campaignId: number,
    locationId: number,
    force: boolean = false
): Promise<string | null> {
    const entry = getAtlasEntry(locationId);
    if (!entry) return null;
    const { macro_location: macro, micro_location: micro } = entry;

    const needsSync = (entry as any).rag_sync_needed === 1;
    if (!force && !needsSync) return entry?.description || null;

    const history = getAtlasHistory(entry.id);

    // The DM's own words, read the one way this codebase reads them. An empty one still counts:
    // blanking a description is an edit like any other, and the truthiness check that used to
    // stand in for this is what made the batch pass and this one disagree.
    const manualDesc = manualBioOverride(entry);
    if (manualDesc !== null) {
        log.info(`${macro} | ${micro}: the DM wrote this one, no model asked`, { campaignId });
    } else {
        log.info(`${macro} | ${micro}: regenerating the description`, { campaignId, events: history.length });
    }
    const newDesc = manualDesc !== null
        ? manualDesc
        : await generateBio('LOCATION', {
            name: `${macro} - ${micro}`,
            macro: macro,
            micro: micro,
            campaignId,
            currentDesc: entry?.description || ""
        }, history);

    // What was written, not what was asked for: the two differ whenever the regeneration was
    // refused, and a caller that prints this line has to be told the truth about it.
    return finalizeAtlasSync(campaignId, entry, newDesc);
}

/**
 * Batch sync of every dirty location.
 */
export async function syncAllDirtyAtlas(campaignId: number): Promise<number> {
    const dirtyEntries = getDirtyAtlasEntries(campaignId);

    if (dirtyEntries.length === 0) {
        log.info(`Campaign ${campaignId}: no place is waiting.`);
        return 0;
    }

    log.info(`Campaign ${campaignId}: ${dirtyEntries.length} places to sync`, {
        entities: dirtyEntries.map((e: any) => `${e.macro_location} | ${e.micro_location}`).join(', '),
    });

    return syncDirtyInBatches(dirtyEntries, 'LOCATION',
        (entry: any) => ({
            entity: entry,
            name: `${entry.macro_location} - ${entry.micro_location}`,
            context: {
                name: `${entry.macro_location} - ${entry.micro_location}`,
                macro: entry.macro_location,
                micro: entry.micro_location,
                campaignId,
                currentDesc: entry.description || "",
                manualDescription: manualBioOverride(entry) ?? undefined,
            },
            history: formatHistoryEvents(getAtlasHistory(entry.id) as any)
        }),
        async (entry: any, newDesc: string) => {
            await finalizeAtlasSync(campaignId, entry, newDesc);
        }
    );
}
