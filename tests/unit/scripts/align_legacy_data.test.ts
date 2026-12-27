import { db } from '../../../src/db/client';
import { createCampaign, deleteCampaign } from '../../../src/db';
import { npcRepository } from '../../../src/db/repositories/NpcRepository';
import { computeAlignmentFromHistory } from '../../../src/db/repositories/shared';
import { applyAlignment, planAlignment } from '../../../src/scripts/align-legacy-data';

describe('align-legacy-data', () => {
    let campaignId: number;
    beforeAll(() => { campaignId = createCampaign('Legacy', 'test-guild-legacy'); });
    afterAll(() => { deleteCampaign(campaignId); });

    it('brings a stale score in line without asking for a new card, and has nothing left to do', () => {
        const npc = npcRepository.createNpc(campaignId, 'Antoine', { description: '' });
        npcRepository.addNpcEvent(npc.id, null, 'buono', 'EVENT', true, 1, 5, 0);
        npcRepository.addNpcEvent(npc.id, null, 'neutro', 'EVENT', true, 2, 0, 0);
        const right = computeAlignmentFromHistory('npcs', npc.id);
        db.prepare('UPDATE npc_dossier SET moral_score = 27, alignment_moral = NULL, rag_sync_needed = 0 WHERE id = ?').run(npc.id);

        const steps = planAlignment().filter((step) => step.what.includes('«Antoine»'));
        expect(steps).toHaveLength(1);
        applyAlignment(steps);

        expect(npcRepository.getNpc(npc.id)).toMatchObject({ moral_score: right.moralScore, alignment_moral: right.moralLabel, rag_sync_needed: 0 });
        expect(planAlignment().filter((step) => step.what.includes('«Antoine»'))).toEqual([]);
    });
});
