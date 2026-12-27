/**
 * The ids the Analyst copies from the context reach the rows: an artifact's owner and place,
 * an NPC's last place. The id says which record; the name written is the record's own, and
 * the database resolves its key from it. A place id is taken only where it agrees with the
 * names beside it — the model has been seen reusing the id of a place that merely resembles.
 */
jest.mock('../../../src/bard', () => ({
    ...jest.requireActual('../../../src/bard/helpers'),
    reconcileLocationName: jest.fn().mockResolvedValue(null)
}));

import { IngestionService } from '../../../src/publisher/services/IngestionService';
import { normalizeNpcLocations } from '../../../src/bard/summary/analyst';
import { initDatabase, createCampaign, deleteCampaign, npcRepository, locationRepository } from '../../../src/db';
import { db } from '../../../src/db/client';
import { seedNpc, seedPlace } from '../../fixtures/entities';

describe('ingestion follows the ids the Analyst copied', () => {
    let campaignId: number;
    let marcell: { id: number; short_id: string };
    let bastiglia: { id: number; short_id: string };

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Ids', 'test-guild-ingestion-ids');
        seedNpc(campaignId, 'Marcell', 'Un cavaliere.', 'Knight', 'ALIVE', 's1');
        seedPlace(campaignId, 'Bellum', 'Bastiglia', 'Una fortezza.');
        marcell = db.prepare("SELECT id, short_id FROM npc_dossier WHERE campaign_id = ? AND name = 'Marcell'").get(campaignId) as any;
        bastiglia = db.prepare("SELECT id, short_id FROM location_atlas WHERE campaign_id = ? AND micro_location = 'Bastiglia'").get(campaignId) as any;
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* */ }
    });

    it('files an artifact under its owner and place by id, whatever the spelling beside them', async () => {
        await (new IngestionService() as any).processArtifacts(campaignId, 's2', [{
            name: 'Alfiere d\'Argento', owner_type: 'NPC', owner_id: marcell.short_id, owner_name: 'Marcel',
            location_id: bastiglia.short_id, location_macro: 'bellum', location_micro: 'BASTIGLIA'
        }], 1000);

        expect(db.prepare(`SELECT owner_name, owner_npc_id, location_macro, location_micro, location_id
            FROM artifacts WHERE campaign_id = ?`).get(campaignId)).toEqual({
            owner_name: 'Marcell', owner_npc_id: marcell.id,
            location_macro: 'Bellum', location_micro: 'Bastiglia', location_id: bastiglia.id
        });
    });

    it('ignores a place id that points somewhere other than the names beside it', async () => {
        await (new IngestionService() as any).processArtifacts(campaignId, 's2', [{
            name: 'Torre Scarlatta', owner_type: 'NONE', location_id: bastiglia.short_id,
            location_macro: 'Caelum', location_micro: 'Ateneo'
        }], 1000);

        expect(db.prepare(`SELECT location_macro, location_micro, location_id FROM artifacts
            WHERE campaign_id = ? AND name = 'Torre Scarlatta'`).get(campaignId))
            .toEqual({ location_macro: 'Caelum', location_micro: 'Ateneo', location_id: null });
    });

    it('carries the NPC id through the normalizer and places that NPC by it', async () => {
        const [entry] = normalizeNpcLocations([{ name: 'Marcel', npc_id: `#${marcell.short_id}`, location_id: bastiglia.short_id }]);
        expect(entry).toMatchObject({ npc_id: marcell.short_id });

        await (new IngestionService() as any).processNpcLastSeenLocations(campaignId, ['Marcell'], [entry], []);

        expect(db.prepare('SELECT last_seen_location, last_seen_location_id FROM npc_dossier WHERE id = ?').get(marcell.id))
            .toEqual({ last_seen_location: 'Bellum - Bastiglia', last_seen_location_id: bastiglia.id });
    });
});
