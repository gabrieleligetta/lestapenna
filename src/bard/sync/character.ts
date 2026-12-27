/**
 * Bard Sync - Character synchronization functions
 */

import {
    db, // Assuming db is exported from somewhere, otherwise access via queries
    getCharacterHistory,
    getCampaignById,
    getDirtyCharacters,
    getNewCharacterHistory
} from '../../db';

import { ingestEntitySnapshot } from '../rag';
import { generateBio, type BioGenerationCost } from '../bio';
import { officialCharacterHeader } from '../rag/cardHeaders';
import { createEntityRef } from '../../db/utils';
import { knowledgeRepository } from '../../db/repositories/KnowledgeRepository';

/**
 * Regenerates a player character's description based on NEW events.
 */
export async function regenerateCharacterDescription(
    charName: string,
    currentDesc: string,
    newEvents: Array<{ description: string, event_type: string }>,
    foundationDescription?: string,
    throwOnError: boolean = false,
    onActualCost?: (cost: BioGenerationCost) => void,
): Promise<string> {

    // Use unified service
    return generateBio('CHARACTER', {
        name: charName,
        currentDesc: currentDesc,
        foundationDescription: foundationDescription,
        throwOnError,
        onActualCost,
    }, newEvents);
}

/**
 * Syncs a player character into the RAG (LAZY - only when needed).
 *
 * **Addressed by the character, not by its player.** It used to take a Discord
 * id and resolve it to whichever sheet that person is playing, which was the
 * same row for as long as a player could only have one. It is not any more, and
 * the round trip could only lose: a dead character marked dirty by a reprocessed
 * session came back through this as their *successor*, so the flag was cleared
 * on the wrong row — and with events to integrate, the heir's biography would
 * have been rewritten out of the dead one's history.
 */
export async function syncCharacterIfNeeded(
    campaignId: number,
    characterId: number,
    force: boolean = false
): Promise<string | null> {
    const char = db.prepare(`
        SELECT character_name, description, foundation_description, manual_description,
               rag_sync_needed, last_synced_history_id
        FROM characters
        WHERE id = ? AND campaign_id = ?
    `).get(characterId, campaignId) as {
        character_name: string,
        description: string | null,
        foundation_description: string | null,
        manual_description: string | null,
        rag_sync_needed: number,
        last_synced_history_id: number
    } | undefined;

    if (!char || !char.character_name) return null;

    if (char.manual_description !== null) {
        db.prepare('UPDATE characters SET rag_sync_needed = 0 WHERE id = ?').run(characterId);
        return char.description;
    }

    const campaign = getCampaignById(campaignId);
    if (!force && !campaign?.allow_auto_character_update) {
        console.log(`[Sync Character] Auto-update PG disabilitato per campagna ${campaignId}.`);
        return char.description;
    }

    const needsSync = char.rag_sync_needed === 1;
    if (!force && !needsSync) {
        console.log(`[Sync Character] ${char.character_name} già sincronizzato, skip.`);
        return char.description;
    }

    const lastSyncedId = char.last_synced_history_id || 0;
    const { events: newEvents, maxId } = getNewCharacterHistory(characterId, lastSyncedId);

    if (newEvents.length === 0) {
        console.log(`[Sync Character] ${char.character_name}: nessun nuovo evento da integrare (lastSync: ${lastSyncedId}).`);
        db.prepare('UPDATE characters SET rag_sync_needed = 0 WHERE id = ?').run(characterId);
        return char.description;
    }

    console.log(`[Sync Character] Avvio sync per ${char.character_name} (+${newEvents.length} nuovi eventi) [Debug ID range: ${lastSyncedId} → ${maxId}]...`);

    const newDesc = await regenerateCharacterDescription(
        char.character_name,
        char.description || '',
        newEvents,
        char.foundation_description || '',
        // A failed/truncated bio must leave this PG dirty. The batch caller catches the error and
        // continues with the other characters; only a real result may advance last_synced_history_id.
        true
    );

    // The biography has been regenerated and paid for: it is written down whatever happens
    // next, and `last_synced_history_id` advances with it so those events are not bought a
    // second time. Only the dirty flag waits for the memory to actually take the card.
    db.prepare(`
        UPDATE characters
        SET description = ?, last_synced_history_id = ?
        WHERE id = ?
    `).run(newDesc, maxId, characterId);

    let settled = true;
    if (newDesc.length > 100) {
        const ragContent = `${officialCharacterHeader(char.character_name)}
UPDATED DESCRIPTION: ${newDesc}

(This official PC record takes priority over earlier fragmentary information)`;

        settled = await ingestEntitySnapshot(
            campaignId,
            'CHARACTER_UPDATE',
            ragContent,
            [char.character_name],
            undefined,
            createEntityRef('pc', characterId),
        );
    } else {
        // By the card's ref, not `associated_npcs LIKE '%name%'`: a substring would take «Piero»'s
        // card along whenever a «Pier» withdrew his.
        knowledgeRepository.deleteEntityCards(campaignId, {
            snapshotSessionId: 'CHARACTER_UPDATE',
            entityRef: createEntityRef('pc', characterId),
        });
    }

    // A card taken, or a card deliberately withdrawn: either way the sheet has stopped
    // waiting. An embedding nobody could buy is neither, and the flag stays up for the sweep.
    if (settled) db.prepare('UPDATE characters SET rag_sync_needed = 0 WHERE id = ?').run(characterId);

    console.log(`[Sync Character] ${char.character_name} sincronizzato (lastSyncedHistoryId: ${maxId}).`);
    return newDesc;
}

/**
 * The character's card, written from what is already stored.
 *
 * No model is asked anything: on a rename the biography does not change, and on a
 * hand-written edit the player has already written the words. It matters more here than
 * elsewhere because a PC's card is found by `associated_npcs LIKE '%name%'` — the one place
 * in the RAG still addressed purely by name — so a rename that does not rewrite it leaves a
 * card nothing can reach again.
 */
export async function rebuildCharacterCard(campaignId: number, characterId: number): Promise<boolean> {
    const char = db.prepare('SELECT id, character_name, description FROM characters WHERE id = ? AND campaign_id = ?')
        .get(characterId, campaignId) as { id: number; character_name: string; description?: string } | undefined;

    const description = char?.description ?? '';
    if (!char || description.length <= 100) return false;

    const written = await ingestEntitySnapshot(
        campaignId,
        'CHARACTER_UPDATE',
        `${officialCharacterHeader(char.character_name)}
UPDATED DESCRIPTION: ${description}

(This official PC record takes priority over earlier fragmentary information)`,
        [char.character_name],
        undefined,
        createEntityRef('pc', char.id),
    );
    // Lowered only against a card that exists: an embedding failure is swallowed downstream,
    // and clearing the flag on one would leave the sheet out of the memory with nothing left
    // to say so.
    if (written) db.prepare('UPDATE characters SET rag_sync_needed = 0 WHERE id = ?').run(char.id);
    return written;
}

/**
 * RESETS and regenerates a PC's biography from scratch.
 */
export async function resetAndRegenerateCharacterBio(
    campaignId: number,
    characterId: number,
    onActualCost?: (cost: BioGenerationCost) => void,
): Promise<string | null> {
    const char = db.prepare(`
        SELECT character_name, description, foundation_description, manual_description
        FROM characters
        WHERE id = ? AND campaign_id = ?
    `).get(characterId, campaignId) as {
        character_name: string;
        description: string | null;
        foundation_description: string | null;
        manual_description: string | null;
    } | undefined;

    if (!char || !char.character_name) return null;
    if (char.manual_description !== null) return char.description;

    const allEvents = getCharacterHistory(characterId);

    if (allEvents.length === 0) {
        console.log(`[Character Reset] ${char.character_name}: nessun evento in history, reset a vuoto.`);
        db.prepare(`
            UPDATE characters
            SET description = '', last_synced_history_id = 0, rag_sync_needed = 0
            WHERE id = ?
        `).run(characterId);
        return '';
    }

    const maxIdResult = db.prepare(`
        SELECT MAX(id) as maxId FROM character_history WHERE character_id = ?
    `).get(characterId) as { maxId: number } | undefined;
    const maxId = maxIdResult?.maxId || 0;

    console.log(`[Character Reset] Rigenerazione completa per ${char.character_name} (${allEvents.length} eventi totali)...`);

    const newDesc = await regenerateCharacterDescription(
        char.character_name,
        '',
        allEvents,
        char.foundation_description || '',
        true,
        onActualCost,
    );

    // Same as the incremental sync: the regenerated biography is kept regardless, and only
    // the dirty flag waits to hear whether the memory took the card.
    db.prepare(`
        UPDATE characters
        SET description = ?, last_synced_history_id = ?
        WHERE id = ?
    `).run(newDesc, maxId, characterId);

    let settled = true;
    if (newDesc.length > 100) {
        const ragContent = `${officialCharacterHeader(char.character_name)}
UPDATED DESCRIPTION: ${newDesc}

(This official PC record takes priority over earlier fragmentary information)`;

        settled = await ingestEntitySnapshot(
            campaignId,
            'CHARACTER_UPDATE',
            ragContent,
            [char.character_name],
            undefined,
            createEntityRef('pc', characterId),
        );
    } else {
        // By the card's ref, not `associated_npcs LIKE '%name%'`: a substring would take «Piero»'s
        // card along whenever a «Pier» withdrew his.
        knowledgeRepository.deleteEntityCards(campaignId, {
            snapshotSessionId: 'CHARACTER_UPDATE',
            entityRef: createEntityRef('pc', characterId),
        });
    }

    if (settled) db.prepare('UPDATE characters SET rag_sync_needed = 0 WHERE id = ?').run(characterId);

    console.log(`[Character Reset] ${char.character_name} rigenerato da zero (${allEvents.length} eventi → ${newDesc.length} chars).`);
    return newDesc;
}

/**
 * RESETS and regenerates the biographies of EVERY PC in the campaign.
 */
export async function resetAllCharacterBios(
    campaignId: number,
    onActualCost?: (cost: BioGenerationCost) => void,
): Promise<{ reset: number, names: string[] }> {
    // Every character, one row each — retired ones included. Keyed on the player
    // this regenerated whoever they are playing now once per character they have
    // ever had: the same biography rewritten twice, and the other one never.
    const allChars = db.prepare(`
        SELECT id, character_name
        FROM characters
        WHERE campaign_id = ? AND character_name IS NOT NULL
    `).all(campaignId) as { id: number, character_name: string }[];

    if (allChars.length === 0) {
        return { reset: 0, names: [] };
    }

    console.log(`[Character Reset] Reset batch di ${allChars.length} PG...`);
    const resetNames: string[] = [];

    for (const char of allChars) {
        try {
            const newDesc = await resetAndRegenerateCharacterBio(campaignId, char.id, onActualCost);
            if (newDesc !== null) {
                resetNames.push(char.character_name);
            }
        } catch (e) {
            console.error(`[Character Reset] Errore per ${char.character_name}:`, e);
        }
    }

    return { reset: resetNames.length, names: resetNames };
}

/**
 * Batch sync of every dirty character
 */
export async function syncAllDirtyCharacters(campaignId: number): Promise<{ synced: number, names: string[] }> {
    const campaign = getCampaignById(campaignId);
    if (!campaign?.allow_auto_character_update) {
        console.log('[Sync Character] Auto-update PG disabilitato per questa campagna.');
        return { synced: 0, names: [] };
    }

    const dirtyChars = getDirtyCharacters(campaignId);

    if (dirtyChars.length === 0) {
        console.log('[Sync Character] Nessun PG da sincronizzare.');
        return { synced: 0, names: [] };
    }

    console.log(`[Sync Character] Sincronizzazione batch di ${dirtyChars.length} PG...`);

    const syncedNames: string[] = [];

    for (const char of dirtyChars) {
        try {
            const newDesc = await syncCharacterIfNeeded(campaignId, char.id, true);
            if (newDesc) {
                syncedNames.push(char.character_name);
            }
        } catch (e) {
            console.error(`[Sync Character] Errore sync ${char.character_name}:`, e);
        }
    }

    return { synced: syncedNames.length, names: syncedNames };
}
