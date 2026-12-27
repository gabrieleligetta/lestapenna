/**
 * Bard Sync - Bestiary: sync towards the RAG with bio regeneration.
 * Single card builder + shared batch loop (see entitySync.ts).
 */

import { getMonster, clearBestiaryDirtyFlag, getDirtyBestiaryEntries } from '../../db';
import { bestiaryRepository } from '../../db/repositories/BestiaryRepository';
import { ingestEntitySnapshot } from '../rag';
import { syncDirtyInBatches, formatHistoryEvents, manualBioOverride, RAG_PRIORITY_FOOTER } from './entitySync';
import { officialBestiaryHeader } from '../rag/cardHeaders';
import { createEntityRef } from '../../db/utils';
import { logger } from '../../utils/logger';
import { parseStoredJsonArray } from '../../utils/storedJson';

const log = logger('Sync/Bestiary');

/** Appends a "LABEL: a, b" line when the monster's JSON-array field is not empty. */
function appendJsonArrayLine(label: string, json: string | null | undefined): string {
    const values = parseStoredJsonArray<string>(json, `bestiary.${label.toLowerCase()}`);
    return values.length > 0 ? `${label}: ${values.join(', ')}\n` : '';
}

function buildBestiaryRagContent(monster: any, bio: string): string {
    let ragContent = `${officialBestiaryHeader(monster.name)}\n`;
    if (bio) ragContent += `ECOLOGICAL DOSSIER: ${bio}\n`;
    if (monster.status) ragContent += `STATUS: ${monster.status}\n`;
    ragContent += appendJsonArrayLine('ABILITIES', monster.abilities);
    ragContent += appendJsonArrayLine('WEAKNESSES', monster.weaknesses);
    ragContent += appendJsonArrayLine('RESISTANCES', monster.resistances);
    return ragContent + RAG_PRIORITY_FOOTER;
}

/** Writes the card and lowers the flag, and lowers it only if the card was written. */
async function ingestMonster(campaignId: number, monster: any, bio: string): Promise<boolean> {
    const written = await ingestEntitySnapshot(campaignId, 'BESTIARY_UPDATE', buildBestiaryRagContent(monster, bio), [monster.name],
        undefined, createEntityRef('monster', monster.id));
    if (written) clearBestiaryDirtyFlag(monster.id);
    return written;
}

/**
 * The monster's card, written from what is already stored.
 *
 * No model is asked anything, which is what makes it usable on a rename and on a hand-written
 * edit: the name or the words change, and the words are already there. Same shape as
 * `rebuildAtlasCard` and `rebuildNpcCard`, which the rename cascade already uses.
 */
export async function rebuildBestiaryCard(campaignId: number, monsterId: number): Promise<boolean> {
    const monster = getMonster(monsterId);
    if (!monster) return false;
    return ingestMonster(campaignId, monster, monster.description ?? '');
}

/**
 * Batch sync of every dirty monster.
 */
export async function syncAllDirtyBestiary(campaignId: number): Promise<number> {
    const dirty = getDirtyBestiaryEntries(campaignId);
    if (dirty.length === 0) {
        log.info(`Campaign ${campaignId}: no bestiary entry is waiting.`);
        return 0;
    }

    log.info(`Campaign ${campaignId}: ${dirty.length} bestiary entries to sync`, {
        entities: dirty.map((m: any) => m.name).join(', '),
    });

    return syncDirtyInBatches(dirty, 'MONSTER',
        (m: any) => {
            const historyEvents = formatHistoryEvents(bestiaryRepository.getBestiaryHistory(m.id) as any);

            // With no history, the known extended details act as minimal context for the bio
            const extInfo = [];
            if (m.abilities) extInfo.push(`Abilità: ${m.abilities}`);
            if (m.weaknesses) extInfo.push(`Debolezze: ${m.weaknesses}`);

            return {
                entity: m,
                name: m.name,
                context: {
                    name: m.name,
                    role: m.status || 'Sconosciuto',
                    campaignId,
                    currentDesc: m.description || '',
                    manualDescription: manualBioOverride(m) ?? undefined,
                },
                history: historyEvents || (extInfo.length > 0 ? `Known details: ${extInfo.join('; ')}` : 'No events.')
            };
        },
        async (m: any, newDesc: string) => {
            bestiaryRepository.updateBestiaryDescription(m.id, newDesc);
            await ingestMonster(campaignId, m, newDesc);
        }
    );
}
