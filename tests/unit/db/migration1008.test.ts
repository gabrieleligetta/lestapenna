/**
 * Migration 1008: an artifact and its inventory twin are paired by key, so the pair survives
 * a name that drifts on either side — production had «Cavallo d'Argento» and its twin
 * «Equus Argenteus», and the next mention would have opened a second inventory row.
 */
jest.mock('../../../src/bard', () => ({
    ...jest.requireActual('../../../src/bard/helpers'),
}));

import Database from 'better-sqlite3';
import { inventoryArtifactTwin } from '../../../src/db/migrations/1008_inventory_artifact_twin';
import { IngestionService } from '../../../src/publisher/services/IngestionService';
import { initDatabase, createCampaign, deleteCampaign, artifactRepository, inventoryRepository } from '../../../src/db';
import { db } from '../../../src/db/client';

describe('migration 1008 on the legacy shape', () => {
    const legacy = new Database(':memory:');
    beforeAll(() => {
        legacy.exec(`
            CREATE TABLE artifacts (id INTEGER PRIMARY KEY, campaign_id INTEGER, name TEXT);
            CREATE TABLE inventory (id INTEGER PRIMARY KEY, campaign_id INTEGER, item_name TEXT);
            INSERT INTO artifacts VALUES (1, 2, 'Regina Scarlatta'), (2, 2, 'Cavallo d''Argento');
            INSERT INTO inventory VALUES (10, 2, 'regina scarlatta'), (11, 2, 'Equus Argenteus'), (12, 3, 'Regina Scarlatta');
        `);
        legacy.pragma('foreign_keys = OFF');
        legacy.transaction(() => inventoryArtifactTwin.up(legacy))();
        legacy.pragma('foreign_keys = ON');
    });

    it('pairs by exact name within the campaign, and leaves a drifted pair for a person', () => {
        expect(legacy.prepare('SELECT id, artifact_id FROM inventory ORDER BY id').all()).toEqual([
            { id: 10, artifact_id: 1 }, { id: 11, artifact_id: null }, { id: 12, artifact_id: null },
        ]);
    });

    it('keeps the pair when either side is renamed, and pairs a row written later', () => {
        legacy.prepare("UPDATE inventory SET item_name = 'Regina d''Argento' WHERE id = 10").run();
        legacy.prepare("INSERT INTO artifacts VALUES (3, 2, 'Torre')").run();
        legacy.prepare("INSERT INTO inventory (id, campaign_id, item_name) VALUES (13, 2, 'torre')").run();
        expect(legacy.prepare('SELECT id, artifact_id FROM inventory WHERE id IN (10, 13) ORDER BY id').all())
            .toEqual([{ id: 10, artifact_id: 1 }, { id: 13, artifact_id: 3 }]);
    });
});

describe('an artifact whose inventory twin is spelled otherwise', () => {
    let campaignId: number;

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Twin', 'test-guild-artifact-twin');
    });
    afterAll(() => { try { deleteCampaign(campaignId); } catch { /* */ } });

    it('does not open a second inventory row once the two are paired', async () => {
        artifactRepository.upsertArtifact(campaignId, "Cavallo d'Argento", 'FUNCTIONAL', 's1', { owner_type: 'PC', owner_name: 'Sephirot' });
        const twinId = inventoryRepository.addLoot(campaignId, "Cavallo d'Argento", 1, 's1');
        inventoryRepository.updateInventoryFields(twinId, { item_name: 'Equus Argenteus' }, false);
        const artifact = artifactRepository.findArtifactByName(campaignId, "Cavallo d'Argento")!;

        await (new IngestionService() as any).processArtifacts(campaignId, 's2', [
            { id: artifact.short_id, name: "Cavallo d'Argento", owner_type: 'PC', owner_name: 'Sephirot' },
        ], 1000);

        expect(db.prepare('SELECT item_name, artifact_id FROM inventory WHERE campaign_id = ?').all(campaignId))
            .toEqual([{ item_name: 'Equus Argenteus', artifact_id: artifact.id }]);
    });
});
