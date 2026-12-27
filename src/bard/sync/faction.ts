/**
 * Bard Sync - Faction: sync towards the RAG with bio regeneration.
 * Single card builder + shared batch loop (see entitySync.ts).
 */

import { factionRepository } from '../../db';
import { ingestEntitySnapshot } from '../rag';
import { syncDirtyInBatches, formatHistoryEvents, manualBioOverride, RAG_PRIORITY_FOOTER } from './entitySync';
import { officialFactionHeader } from '../rag/cardHeaders';
import { createEntityRef } from '../../db/utils';
import { logger } from '../../utils/logger';

const log = logger('Sync/Faction');

function buildFactionRagContent(campaignId: number, faction: any, bio: string): string {
    const members = factionRepository.listFactionMembersDetailed(faction.id);
    const reputation = factionRepository.getFactionReputation(campaignId, faction.id);
    // Names and roles, not counts: «who leads the Cult of Tyr» and «where does
    // the Empire sit» are the questions a table asks about a faction.
    const named = (type: string) => members
        .filter(member => member.entity_type === type)
        .map(member => `${member.name ?? '?'} (${member.role})`)
        .join(', ') || 'none';

    return `${officialFactionHeader(faction.name)}
TYPE: ${faction.type}
STATUS: ${faction.status}
ALIGNMENT: ${faction.alignment_ethical ?? 'NEUTRAL'} ${faction.alignment_moral ?? 'NEUTRAL'}
REPUTATION WITH THE PARTY: ${reputation}
NPC MEMBERS: ${named('npc')}
CHARACTER MEMBERS: ${named('pc')}
PLACES: ${named('location')}
FULL DESCRIPTION: ${bio}
${RAG_PRIORITY_FOOTER}`;
}

/** Writes the card and lowers the flag, and lowers it only if the card was written. */
async function ingestFaction(campaignId: number, faction: any, bio: string): Promise<boolean> {
    const written = await ingestEntitySnapshot(campaignId, 'FACTION_UPDATE', buildFactionRagContent(campaignId, faction, bio), [faction.name],
        undefined, createEntityRef('faction', faction.id));
    if (written) factionRepository.clearFactionDirtyFlag(faction.id);
    return written;
}

/**
 * The faction's card, written from what is already stored.
 *
 * No model is asked anything, which is what makes it usable on a rename and on a hand-written
 * edit: the name or the words change, and the words are already there. Same shape as
 * `rebuildAtlasCard` and `rebuildNpcCard`, which the rename cascade already uses.
 */
export async function rebuildFactionCard(campaignId: number, factionId: number): Promise<boolean> {
    const faction = factionRepository.getFactionById(factionId);
    if (!faction?.description) return false;
    return ingestFaction(campaignId, faction, faction.description);
}

/**
 * Batch sync of every dirty faction.
 */
export async function syncAllDirtyFactions(campaignId: number): Promise<number> {
    const dirtyFactions = factionRepository.getDirtyFactions(campaignId);

    if (dirtyFactions.length === 0) {
        log.info(`Campaign ${campaignId}: no faction is waiting.`);
        return 0;
    }

    log.info(`Campaign ${campaignId}: ${dirtyFactions.length} factions to sync`, {
        entities: dirtyFactions.map((faction: any) => faction.name).join(', '),
    });

    return syncDirtyInBatches(dirtyFactions, 'FACTION',
        (faction: any) => ({
            entity: faction,
            name: faction.name,
            context: {
                name: faction.name,
                campaignId,
                currentDesc: faction.description || '',
                manualDescription: manualBioOverride(faction) ?? undefined,
            },
            history: formatHistoryEvents(factionRepository.getFactionHistory(faction.id) as any)
        }),
        async (faction: any, newDesc: string) => {
            factionRepository.updateFaction(faction.id, { description: newDesc }, false);
            await ingestFaction(campaignId, faction, newDesc);
        }
    );
}
