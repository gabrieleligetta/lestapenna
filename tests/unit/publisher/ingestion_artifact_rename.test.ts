/**
 * Session 21 of campaign 2, replayed on a real DB: the staff found in session 20 as
 * "Bastone del Guaritore Impazzito" is identified as "Esculapio". The Analyst returned the
 * existing short id with the new name, and listed it under loot as "Bastone d'osso (Esculapio)".
 * Expected: one artifact, renamed, keeping its id; one inventory row.
 *
 * A rename is declared with `previous_name` (RENAME_RULE), like for every other family. An id
 * with a different name and no declaration is the same artifact under the name it is filed
 * under — never a second one.
 */
jest.mock('../../../src/bard', () => ({
    ...jest.requireActual('../../../src/bard/helpers'),
    deduplicateItemBatch: jest.fn().mockImplementation(async (items: any[]) => items),
    reconcileItemName: jest.fn().mockResolvedValue(null),
    ingestLootEvent: jest.fn(),
}));

import { IngestionService } from '../../../src/publisher/services/IngestionService';
import { initDatabase, createCampaign, deleteCampaign, artifactRepository } from '../../../src/db';
import { db } from '../../../src/db/client';
import { artifactId } from '../../fixtures/entities';

const empty = { keep: [], skip: [] };

describe('IngestionService - artifact identified under its real name', () => {
    let campaignId: number;

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Test Artifact Rename', 'test-guild-artifact-rename');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* */ }
    });

    it('renames the artifact matched by id and does not duplicate it in the inventory', async () => {
        artifactRepository.upsertArtifact(campaignId, 'Bastone del Guaritore Impazzito', 'FUNCTIONAL', 's20', { description: 'Spina dorsale e serpente.' });
        const before = artifactRepository.findArtifactByName(campaignId, 'Bastone del Guaritore Impazzito')!;
        artifactRepository.addArtifactEvent(artifactId(campaignId, before.name), 's20', 'Scoperto', 'DISCOVERY');

        const service = new IngestionService() as any;
        await service.processArtifacts(campaignId, 's21', [
            { id: before.short_id, name: 'Esculapio', previous_name: 'Bastone del Guaritore Impazzito', description: 'Noto anche come Bastone del Guaritore Impazzito.', owner_type: 'PC', owner_name: 'Tommy' },
        ], 1000);
        await service.processValidatedEvents(campaignId, 's21', {
            character_events: empty, npc_events: empty, world_events: empty, artifact_events: empty, loot_removed: empty,
            quests: empty,
            loot: { keep: [{ name: "Bastone d'osso (Esculapio)", quantity: 1, description: 'Trovato fra i resti.' }], skip: [] },
        }, 1000);

        const artifacts = db.prepare('SELECT id, name FROM artifacts WHERE campaign_id = ?').all(campaignId) as any[];
        expect(artifacts).toEqual([{ id: before.id, name: 'Esculapio' }]);

        const history = db.prepare('SELECT artifact_name, entity_id FROM artifact_history WHERE campaign_id = ?').all(campaignId) as any[];
        expect(history.every(h => h.artifact_name === 'Esculapio' && h.entity_id === before.id)).toBe(true);

        const inventory = db.prepare('SELECT item_name FROM inventory WHERE campaign_id = ?').all(campaignId) as any[];
        expect(inventory).toEqual([{ item_name: 'Esculapio' }]);
    });

    it('keeps the filed name when the id arrives with another name and no rename is declared', async () => {
        artifactRepository.upsertArtifact(campaignId, 'Regina Scarlatta', 'FUNCTIONAL', 's25', { description: 'Statuetta rossa.' });
        const queen = artifactRepository.findArtifactByName(campaignId, 'Regina Scarlatta')!;

        const service = new IngestionService() as any;
        await service.processArtifacts(campaignId, 's26', [
            { id: queen.short_id, name: "Regina d'Argento", description: 'Ora bianca.' },
        ], 2000);

        const rows = db.prepare(`SELECT id, name FROM artifacts WHERE campaign_id = ? AND name LIKE 'Regina%'`).all(campaignId) as any[];
        expect(rows).toEqual([{ id: queen.id, name: 'Regina Scarlatta' }]);
    });

    it('renames the twin inventory row with the artifact (session 26: Regina Scarlatta → d\'Argento)', async () => {
        const queen = artifactRepository.findArtifactByName(campaignId, 'Regina Scarlatta')!;
        db.prepare(`INSERT INTO inventory (campaign_id, item_name, quantity, short_id, last_updated) VALUES (?, 'Regina Scarlatta', 1, 'twin1', 0)`).run(campaignId);

        const service = new IngestionService() as any;
        await service.processArtifacts(campaignId, 's26', [
            { id: queen.short_id, name: "Regina d'Argento", previous_name: 'Regina Scarlatta', description: 'Ora bianca.' },
        ], 3000);

        const rows = db.prepare(`SELECT id, name FROM artifacts WHERE campaign_id = ? AND name LIKE 'Regina%'`).all(campaignId) as any[];
        expect(rows).toEqual([{ id: queen.id, name: "Regina d'Argento" }]);
        const twin = db.prepare(`SELECT item_name FROM inventory WHERE campaign_id = ? AND short_id = 'twin1'`).get(campaignId) as any;
        expect(twin.item_name).toBe("Regina d'Argento");
    });
});
