import { addLoot, createCampaign, deleteCampaign } from '../../../src/db';
import { inventoryRepository } from '../../../src/db/repositories/InventoryRepository';

/**
 * The session filter behind the inventory page.
 *
 * The filter and the count are two separate SQL statements, and a filtered list
 * paired with an unfiltered total is the exact defect report #9 was about: a
 * control that appears to do something and does not.
 */
describe('inventory session filter', () => {
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Test Inventory Session Filter Campaign', 'test');
        addLoot(campaignId, 'Corda di canapa', 1, 'session-a', undefined, true);
        addLoot(campaignId, 'Lanterna cieca', 1, 'session-a', undefined, true);
        addLoot(campaignId, 'Pugnale spuntato', 1, 'session-b', undefined, true);
    });

    afterAll(() => {
        deleteCampaign(campaignId);
    });

    it('returns only the items picked up in the requested session', () => {
        const rows = inventoryRepository.getInventoryWithArtifactInfo(campaignId, 25, 0, undefined, 'session-a');

        expect(rows.map(row => row.item_name).sort()).toEqual(['Corda di canapa', 'Lanterna cieca']);
    });

    it('counts the same rows it lists, so the pager cannot disagree with the page', () => {
        expect(inventoryRepository.countInventory(campaignId, undefined, 'session-a')).toBe(2);
        expect(inventoryRepository.countInventory(campaignId, undefined, 'session-b')).toBe(1);
    });

    it('combines the session with the category rather than replacing it', () => {
        const rows = inventoryRepository.getInventoryWithArtifactInfo(campaignId, 25, 0, 'WEAPON', 'session-a');

        expect(rows).toEqual([]);
        expect(inventoryRepository.countInventory(campaignId, 'WEAPON', 'session-a')).toBe(0);
        expect(inventoryRepository.countInventory(campaignId, 'WEAPON', 'session-b')).toBe(1);
    });

    it('lists the whole campaign when no session is asked for', () => {
        expect(inventoryRepository.countInventory(campaignId)).toBe(3);
    });
});
