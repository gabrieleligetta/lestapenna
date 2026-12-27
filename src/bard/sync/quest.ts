/**
 * Bard Sync - Quest: sync towards the RAG with bio regeneration.
 * Single card builder + shared batch loop (see entitySync.ts).
 */

import { getQuest, clearQuestDirtyFlag, getDirtyQuests, getQuestHistory } from '../../db';
import { questRepository } from '../../db/repositories/QuestRepository';
import { ingestEntitySnapshot } from '../rag';
import { syncDirtyInBatches, formatHistoryEvents, manualBioOverride, RAG_PRIORITY_FOOTER } from './entitySync';
import { logger } from '../../utils/logger';

const log = logger('Sync/Quest');
import { officialQuestHeader } from '../rag/cardHeaders';
import { createEntityRef } from '../../db/utils';

function buildQuestRagContent(quest: any, bio: string): string {
    let ragContent = `${officialQuestHeader(quest.title)}\n`;
    ragContent += `TYPE: ${quest.type || 'MAJOR'}\n`;
    ragContent += `STATUS: ${quest.status}\n`;
    if (bio) ragContent += `FULL JOURNAL: ${bio}\n`;
    return ragContent + RAG_PRIORITY_FOOTER;
}

/** Writes the card and lowers the flag, and lowers it only if the card was written. */
async function ingestQuest(campaignId: number, quest: any, bio: string): Promise<boolean> {
    const written = await ingestEntitySnapshot(campaignId, 'QUEST_UPDATE', buildQuestRagContent(quest, bio), [],
        undefined, createEntityRef('quest', quest.id));
    if (written) clearQuestDirtyFlag(quest.id);
    return written;
}

/**
 * The quest's card, written from what is already stored.
 *
 * No model is asked anything, which is what makes it usable on a rename and on a hand-written
 * edit: the name or the words change, and the words are already there. Same shape as
 * `rebuildAtlasCard` and `rebuildNpcCard`, which the rename cascade already uses.
 */
export async function rebuildQuestCard(campaignId: number, questId: number): Promise<boolean> {
    const quest = getQuest(questId);
    if (!quest) return false;
    return ingestQuest(campaignId, quest, quest.description ?? '');
}

/**
 * Batch sync of every dirty quest.
 */
export async function syncAllDirtyQuests(campaignId: number): Promise<number> {
    const dirty = getDirtyQuests(campaignId);
    if (dirty.length === 0) {
        log.info(`Campaign ${campaignId}: no quest is waiting.`);
        return 0;
    }

    log.info(`Campaign ${campaignId}: ${dirty.length} quests to sync`, {
        entities: dirty.map((q: any) => q.title).join(', '),
    });

    return syncDirtyInBatches(dirty, 'QUEST',
        (q: any) => ({
            entity: q,
            name: q.title,
            context: {
                name: q.title,
                role: q.status,
                campaignId,
                currentDesc: q.description || '',
                manualDescription: manualBioOverride(q) ?? undefined,
            },
            history: formatHistoryEvents(getQuestHistory(q.id) as any)
        }),
        async (q: any, newBio: string) => {
            questRepository.updateQuestDescription(q.id, newBio);
            await ingestQuest(campaignId, q, newBio);
        }
    );
}
