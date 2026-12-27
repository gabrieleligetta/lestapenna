import { addLoot, createCampaign, deleteCampaign, removeLoot } from '../../../src/db';
import { inventoryRepository } from '../../../src/db/repositories/InventoryRepository';
import { EntityNameConflictError } from '../../../src/db/repositories/shared';
import { db } from '../../../src/db/client';

/**
 * Consumption keeps the record.
 *
 * removeLoot used to DELETE the row once the quantity reached zero, so a potion
 * the party drank took its history, its short_id and its detail page with it.
 * The party used the item; it did not stop having existed.
 */
describe('inventory consumption', () => {
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Test Inventory Consumption Campaign', 'test');
        addLoot(campaignId, 'Pozione di Cura Leggera', 3, 'session-a', undefined, true);
        addLoot(campaignId, 'Corda di canapa', 1, 'session-a', undefined, true);
    });

    afterAll(() => {
        deleteCampaign(campaignId);
    });

    it('decrements without hiding an item that is still there', () => {
        const potion = inventoryRepository.findInventoryItemByName(campaignId, 'Pozione di Cura Leggera')!;
        expect(removeLoot(campaignId, 'Pozione di Cura Leggera', 1)).toBe(potion.id);

        const rows = inventoryRepository.getInventoryWithArtifactInfo(campaignId, 25, 0);
        expect(rows.find(row => row.item_name === 'Pozione di Cura Leggera')?.quantity).toBe(2);
    });

    it('keeps the row at zero instead of deleting it', () => {
        removeLoot(campaignId, 'Pozione di Cura Leggera', 99);

        const item = inventoryRepository.findInventoryItemByName(campaignId, 'Pozione di Cura Leggera');
        expect(item).toBeTruthy();
        expect(item!.quantity).toBe(0);
    });

    it('hides what is used up unless it is asked for', () => {
        const visible = inventoryRepository.getInventoryWithArtifactInfo(campaignId, 25, 0);
        expect(visible.map(row => row.item_name)).toEqual(['Corda di canapa']);
        expect(inventoryRepository.countInventory(campaignId)).toBe(1);

        const all = inventoryRepository.getInventoryWithArtifactInfo(campaignId, 25, 0, undefined, undefined, true);
        expect(all.map(row => row.item_name)).toEqual(['Corda di canapa', 'Pozione di Cura Leggera']);
        expect(inventoryRepository.countInventory(campaignId, undefined, undefined, true)).toBe(2);
    });

    it('reports nothing to spend for an item the party never had', () => {
        expect(removeLoot(campaignId, 'Spada fiammeggiante', 1)).toBeNull();
    });
});

describe('inventory history keys', () => {
    let campaignId: number;
    beforeAll(() => { campaignId = createCampaign('Inventory keys', 'test-guild-inventory-keys'); });
    afterAll(() => { deleteCampaign(campaignId); });

    it('files a loose spend under the item it actually spent', () => {
        const potion = inventoryRepository.addLoot(campaignId, 'Pozione di Guarigione', 2, 's1');
        const spent = removeLoot(campaignId, 'pozione', 1);
        expect(spent).toBe(potion);
        inventoryRepository.addInventoryEvent(campaignId, spent ?? 'pozione', 's1', 'Bevuta', 'USE');

        const history = inventoryRepository.getInventoryHistory(potion);
        expect(history.map((h: any) => [h.item_name, h.description])).toEqual([['Pozione di Guarigione', 'Bevuta']]);
    });

    it('still records an item the party never declared, with no key', () => {
        inventoryRepository.addInventoryEvent(campaignId, 'Pergamena misteriosa', 's1', 'Usata', 'USE');
        const row = db.prepare('SELECT entity_id FROM inventory_history WHERE campaign_id = ? AND item_name = ?')
            .get(campaignId, 'Pergamena misteriosa') as { entity_id: number | null };
        expect(row.entity_id).toBeNull();
    });

    it('refuses a rename onto a name another item has', () => {
        const rope = inventoryRepository.addLoot(campaignId, 'Corda', 1, 's1');
        inventoryRepository.addLoot(campaignId, 'Lanterna', 1, 's1');
        expect(() => inventoryRepository.updateInventoryFields(rope, { item_name: 'lanterna' })).toThrow(EntityNameConflictError);
        expect(inventoryRepository.getInventoryItem(rope)!.item_name).toBe('Corda');
    });
});
