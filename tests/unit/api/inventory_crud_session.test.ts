import { addLoot, createCampaign, createSession, deleteCampaign } from '../../../src/db';
import { inventoryRepository } from '../../../src/db/repositories/InventoryRepository';
import { ENTITY_CRUD_SPECS } from '../../../src/api/campaigns/crud/entity-crud.registry';

/**
 * An item created by hand had no way to say which session it came from, so the
 * session filter never found it; and the list search box was ignored outright.
 */
describe('inventory: hand-made items, their session and the list search', () => {
    const spec = ENTITY_CRUD_SPECS.inventory;
    let campaignId: number;
    let otherCampaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Test Inventory Crud Session Campaign', 'test');
        otherCampaignId = createCampaign('Test Inventory Crud Session Other', 'test');
        createSession('crud-session-a', 'test', campaignId);
        createSession('crud-session-foreign', 'test', otherCampaignId);
        addLoot(campaignId, 'Mappa del porto', 1, undefined, 'Disegnata su pelle di foca', true);
    });

    afterAll(() => {
        deleteCampaign(campaignId);
        deleteCampaign(otherCampaignId);
    });

    it('creates an item in a session, then moves it out of it', () => {
        const created = spec.create(campaignId, { item_name: 'Chiave d’ottone', session_id: 'crud-session-a' });
        expect(created.session_id).toBe('crud-session-a');
        expect(inventoryRepository.countInventory(campaignId, undefined, 'crud-session-a')).toBe(1);

        const cleared = spec.update(campaignId, created, { session_id: null });
        expect(cleared.session_id).toBeNull();
    });

    it('refuses a session of another campaign', () => {
        expect(() => spec.create(campaignId, { item_name: 'Anello rubato', session_id: 'crud-session-foreign' }))
            .toThrow('session_id');
    });

    it('saves a category change made from the editor', () => {
        const row = spec.find(campaignId, String(inventoryRepository.findInventoryItemByName(campaignId, 'Mappa del porto')!.short_id))!;
        const updated = spec.update(campaignId, row, { category: 'QUEST_ITEM' });
        expect(updated.category).toBe('QUEST_ITEM');
    });

    it('searches name and description, and counts what it lists', () => {
        const byDescription = inventoryRepository.getInventoryWithArtifactInfo(campaignId, 25, 0, undefined, undefined, false, 'foca');
        expect(byDescription.map((row) => row.item_name)).toEqual(['Mappa del porto']);
        expect(inventoryRepository.countInventory(campaignId, undefined, undefined, false, 'CHIAVE')).toBe(1);
        expect(inventoryRepository.countInventory(campaignId, undefined, undefined, false, '100%')).toBe(0);
    });
});
