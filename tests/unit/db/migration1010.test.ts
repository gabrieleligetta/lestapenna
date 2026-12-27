import { db } from '../../../src/db/client';
import { createCampaign, deleteCampaign } from '../../../src/db';
import { arriveAt } from '../../../src/services/atlasEntries';
import { locationRepository } from '../../../src/db/repositories/LocationRepository';
import { ENTITY_DELETE_SPECS } from '../../../src/services/entityDeletion';

/** 1010: a journey goes somewhere the atlas holds. */
describe('the travel log is tied to the atlas', () => {
    let campaignId: number;
    beforeAll(() => { campaignId = createCampaign('Travel log', 'test-guild-1010'); });
    afterAll(() => { deleteCampaign(campaignId); });

    const travels = () => db.prepare('SELECT macro_location macro, micro_location micro, location_id id, location FROM location_history WHERE campaign_id = ? ORDER BY id')
        .all(campaignId) as Array<{ macro: string; micro: string; id: number | null; location: string }>;

    it('refuses a row with no place', () => {
        expect(() => db.prepare(`INSERT INTO location_history (campaign_id, macro_location, micro_location) VALUES (?, 'A', 'B')`).run(campaignId))
            .toThrow(/needs its location_id/);
    });

    it('gives a newly declared place its atlas entry, and files the journey under it', () => {
        arriveAt(campaignId, 'Caelum', 'Porto', { reason: 'arrivo' });

        const place = locationRepository.findAtlasEntryByName(campaignId, 'Caelum', 'Porto')!;
        expect(travels()).toEqual([{ macro: 'Caelum', micro: 'Porto', id: place.id, location: 'Caelum | Porto' }]);
    });

    it('spells the journey as the atlas does', () => {
        arriveAt(campaignId, 'CAELUM', 'porto', { reason: 'ritorno' });
        expect(travels().pop()).toMatchObject({ macro: 'Caelum', micro: 'Porto' });
    });

    it('moves the party without a journey when half the place is missing', () => {
        const rows = travels().length;
        arriveAt(campaignId, 'Bellum', null, { reason: 'in marcia' });
        expect(travels()).toHaveLength(rows);
    });

    it('will not delete a place the party travelled to', () => {
        const place = locationRepository.findAtlasEntryByName(campaignId, 'Caelum', 'Porto')!;
        expect(ENTITY_DELETE_SPECS.locations.deleteBlockedReason!(place as never)).toMatch(/merge/);
    });
});
