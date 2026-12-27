/**
 * Carrying pictures across a merge.
 *
 * entity_media addresses an entity by id and has no foreign key to follow it, so
 * before this existed a merge deleted the absorbed row and left its picture
 * pointing at an id nothing answers to: gone from the app, still paid for in the
 * bucket. Exactly one row per entity may be the main one, which is the invariant
 * the transfer has to respect on the way over.
 */
import { createCampaign, deleteCampaign } from '../../../src/db';
import { entityMediaRepository } from '../../../src/db/repositories/EntityMediaRepository';

describe('entity media transfer', () => {
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Test Media Transfer', 'test-guild');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* already gone */ }
    });

    const picture = (id: string, key: string) => ({
        id,
        campaign_id: campaignId,
        entity_type: 'npc' as const,
        entity_key: key,
        display_object_key: `media/${id}/display.webp`,
        thumbnail_object_key: `media/${id}/thumbnail.webp`,
        width: 800,
        height: 1000,
        size_bytes: 1234,
        focal_x: 50,
        focal_y: 50,
        alt_text: null,
        source: 'upload' as const,
        generation_mode: null,
        generation_prompt: null,
        generation_user_prompt: null,
        uploaded_by: 'someone',
    });

    const mains = (key: string) =>
        entityMediaRepository.listForEntity(campaignId, 'npc', key).filter(row => row.is_primary === 1);

    test('the survivor keeps its own main picture and gains the rest', () => {
        entityMediaRepository.add(picture('survivor-main', '10'));
        entityMediaRepository.add(picture('drop-main', '11'));
        entityMediaRepository.add(picture('drop-second', '11'));

        expect(entityMediaRepository.transferTo(campaignId, 'npc', '11', '10')).toEqual({ moved: 2 });

        const after = entityMediaRepository.listForEntity(campaignId, 'npc', '10');
        expect(after.map(row => row.id).sort()).toEqual(['drop-main', 'drop-second', 'survivor-main']);
        expect(mains('10').map(row => row.id)).toEqual(['survivor-main']);
        expect(entityMediaRepository.listForEntity(campaignId, 'npc', '11')).toEqual([]);
    });

    test('an absorbed picture stays the main one when the survivor has none', () => {
        entityMediaRepository.add(picture('only', '21'));

        expect(entityMediaRepository.transferTo(campaignId, 'npc', '21', '20')).toEqual({ moved: 1 });

        // With pictures but no main one an entity renders as though it had none.
        expect(mains('20').map(row => row.id)).toEqual(['only']);
    });

    test('does nothing for an entity without pictures, or onto itself', () => {
        expect(entityMediaRepository.transferTo(campaignId, 'npc', '999', '10')).toEqual({ moved: 0 });
        expect(entityMediaRepository.transferTo(campaignId, 'npc', '10', '10')).toEqual({ moved: 0 });
        expect(mains('10').map(row => row.id)).toEqual(['survivor-main']);
    });
});
