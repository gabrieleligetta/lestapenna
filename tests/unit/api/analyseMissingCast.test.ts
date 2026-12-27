/**
 * A second attempt must not buy what the first one already bought.
 *
 * The scene that made this necessary died on a five-minute transport timeout
 * *after* paying for two appearance analyses (see
 * `docs/HANDOFF-SCENE-TIMEOUT-RETRY.md`). Letting it retry is worth nothing if
 * the retry starts by buying those two again — and it would have, because the
 * request it re-reads still says they are missing. The truth is the dossier, and
 * the dossier is in the database.
 */
import { createCampaign, deleteCampaign } from '../../../src/db';
import { entityProfileRepository } from '../../../src/db/repositories/EntityProfileRepository';
import { npcRepository } from '../../../src/db/repositories/NpcRepository';
import { db } from '../../../src/db/client';
import { ImageGenerationService } from '../../../src/api/campaigns/imageGeneration.service';
import type { AiJobRow } from '../../../src/db/repositories/AiJobRepository';
import type { CastMember } from '../../../src/bard/promptCast';
import { seedNpc } from '../../fixtures/entities';

describe('analyseMissingCast', () => {
    let campaignId: number;
    let npcShortId: string;
    let analyseInto: jest.Mock;
    let images: ImageGenerationService;

    const job = { id: 'job-1' } as AiJobRow;

    const member = (): CastMember => ({
        kind: 'npc',
        key: npcShortId,
        name: 'Il Retore delle Spore',
        display: 'Il_Retore_delle_Spore',
        dossier: null,
        pictures: [],
        // Frozen when the job was enqueued, and still true on the second attempt:
        // this flag is exactly what must not be believed.
        needsAppearance: true
    });

    beforeAll(() => {
        campaignId = createCampaign('analyse-guild', 'Analyse Missing Cast');
        seedNpc(campaignId, 'Il Retore delle Spore', 'Coperto di funghi grigi.');
        npcShortId = (db.prepare('SELECT short_id FROM npc_dossier WHERE campaign_id = ?')
            .get(campaignId) as { short_id: string }).short_id;
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* already gone */ }
    });

    beforeEach(() => {
        // Stands in for the analysis, and does what the real one does: it writes
        // the dossier. That write is the whole point — it is what the next
        // attempt is supposed to find.
        analyseInto = jest.fn(async () => {
            entityProfileRepository.upsert({
                campaign_id: campaignId,
                entity_type: 'npc',
                entity_key: npcShortId,
                appearance: { build: 'gonfio di spore' },
                personality: null,
                evidence: [],
                confidence: 'HIGH',
                provider: 'gemini',
                model: 'gemini-3.1-pro-preview',
                isManual: false
            });
        });
        images = new ImageGenerationService(
            {} as never,
            {} as never,
            {} as never,
            { analyseInto } as never,
        );
    });

    it('buys the analysis once, however many times the job runs', async () => {
        const first = await images.analyseMissingCast(job, campaignId, [member()]);
        // The same frozen request the runner would hand a second attempt.
        const second = await images.analyseMissingCast(job, campaignId, [member()]);

        expect(analyseInto).toHaveBeenCalledTimes(1);
        expect(first[0].dossier).toContain('gonfio di spore');
        // And the second attempt is not poorer for not having paid: it reads the
        // dossier the first one wrote.
        expect(second[0].dossier).toBe(first[0].dossier);
        expect(second[0].needsAppearance).toBe(false);
    });
});
