/**
 * Bard Sync - Inventory: sync towards the RAG.
 * NO AI here, as a cost choice: ordinary items use the manual/current
 * description; items that turn out to be Artifacts are merely linked
 * to their card (artifact.ts handles the bio). Single card builder.
 */

import { clearInventoryDirtyFlag, getDirtyInventoryItems } from '../../db';
import { inventoryRepository } from '../../db/repositories/InventoryRepository';
import { ingestEntitySnapshot } from '../rag';
import { manualBioOverride, RAG_PRIORITY_FOOTER } from './entitySync';
import { officialArtifactHeader, officialItemHeader } from '../rag/cardHeaders';
import { logger } from '../../utils/logger';

const log = logger('Sync/Inventory');
import { createEntityRef } from '../../db/utils';

function buildInventoryRagContent(item: any, description: string | undefined, isArtifact: boolean): string {
    let ragContent = `${officialItemHeader(item.item_name)}\n`;
    ragContent += `QUANTITY: ${item.quantity}\n`;

    if (isArtifact) {
        ragContent += `IDENTIFICATION: This item is a known Artifact.\n`;
        ragContent += `REFERENCE: See ${officialArtifactHeader(item.item_name)} for its full history and powers.\n`;
    } else {
        ragContent += `DESCRIPTION: ${description || item.description || 'Standard inventory item.'}\n`;
    }

    if (item.notes) ragContent += `NOTES: ${item.notes}\n`;
    return ragContent + RAG_PRIORITY_FOOTER;
}

/** Writes the card and lowers the flag, and lowers it only if the card was written. */
async function finalizeInventorySync(campaignId: number, item: any, newDesc: string | undefined, isArtifact: boolean): Promise<boolean> {
    if (!isArtifact && newDesc) {
        inventoryRepository.updateInventoryDescription(item.id, newDesc);
    }

    const written = await ingestEntitySnapshot(
        campaignId,
        'INVENTORY_UPDATE',
        buildInventoryRagContent(item, newDesc, isArtifact),
        [],
        undefined,
        item?.id ? createEntityRef('item', item.id) : undefined,
    );

    if (written) clearInventoryDirtyFlag(item.id);
    console.log(`[Sync] ✅ Inventario ${item.item_name} sincronizzato.`);
    return written;
}

/**
 * The item's card, written from what is already stored.
 *
 * No model is asked anything, which is what makes it usable on a rename and on a hand-written
 * edit: the name or the words change, and the words are already there. Same shape as
 * `rebuildAtlasCard` and `rebuildNpcCard`, which the rename cascade already uses.
 *
 * An item that mirrors an artifact carries the artifact's record by reference rather than a
 * description of its own, exactly as the sync does. The pair is `artifact_id`, kept by the
 * triggers of migration 1008.
 */
export async function rebuildInventoryCard(campaignId: number, itemId: number): Promise<boolean> {
    const item = inventoryRepository.getInventoryItem(itemId);
    if (!item) return false;
    const isArtifact = Boolean(item.artifact_id);
    return finalizeInventorySync(campaignId, item, item.description ?? undefined, isArtifact);
}

/**
 * Batch sync of every dirty item.
 *
 * No model is ever asked anything here — an item's card is its quantity and the words already
 * stored — so the DM's text does not need protecting from a regeneration. It still goes
 * through `manualBioOverride`, because the question «did a human write this» has one answer in
 * this codebase and reading it two ways is how the empty-string disagreement started.
 */
export async function syncAllDirtyInventory(campaignId: number): Promise<number> {
    const dirty = getDirtyInventoryItems(campaignId);
    if (dirty.length === 0) {
        log.info(`Campaign ${campaignId}: no inventory item is waiting.`);
        return 0;
    }

    log.info(`Campaign ${campaignId}: ${dirty.length} inventory items to sync`, {
        entities: dirty.map((item: any) => item.item_name).join(', '),
    });

    for (const item of dirty) {
        const isArtifact = Boolean(item.artifact_id);
        const finalDesc = isArtifact
            ? undefined
            : manualBioOverride(item) ?? item.description ?? "Oggetto standard dell'inventario.";

        await finalizeInventorySync(campaignId, item, finalDesc, isArtifact);
    }

    return dirty.length;
}
