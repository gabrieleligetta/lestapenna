/**
 * How long a picture handed to one generation stays available.
 *
 * The rule this pins down: a one-time reference belongs to the *portrait*, not
 * to a single provider call. «Generate again» after looking at a preview is the
 * ordinary next click, and it used to fail on the estimate — before any
 * confirmation, with «Selected reference scratch:… is unavailable» — because the
 * upload had been marked spent the moment the first job took it. It now lives
 * until the person keeps or discards the picture, and not one attempt longer.
 */

import { createCampaign, deleteCampaign } from '../../../src/db';
import { scratchReferenceRepository } from '../../../src/db/repositories/ScratchReferenceRepository';
import { aiJobRepository } from '../../../src/db/repositories/AiJobRepository';
import { ReferenceImagesService } from '../../../src/api/campaigns/referenceImages.service';
import type { ReferenceManifestEntry } from '../../../src/bard/imageReferences';

describe('the life of a one-time reference', () => {
    const service = new ReferenceImagesService();
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Scratch lifecycle', `scratch-life-${process.pid}`);
    });

    afterAll(() => {
        deleteCampaign(campaignId);
    });

    function hold() {
        return scratchReferenceRepository.add({
            campaign_id: campaignId,
            object_key: `references/${campaignId}/scratch/${Math.random()}.webp`,
            mime_type: 'image/webp',
            width: 8,
            height: 8,
            size_bytes: 16,
            label: 'the face they uploaded',
            roles_json: '["subject_identity","face"]',
            instruction: null,
            uploaded_by: 'u1',
            expires_at: Date.now() + 60_000,
        });
    }

    function job(targetKey: string) {
        return aiJobRepository.enqueue({
            campaignId,
            kind: 'image',
            targetType: 'npc',
            targetKey,
            targetLabel: null,
            requestedBy: 'u1',
            params: {},
        });
    }

    function manifestOf(id: string): ReferenceManifestEntry[] {
        return service.snapshotChosen(campaignId, [{ id: `scratch:${id}` }]);
    }

    it('can be quoted and queued again once a job already holds it', () => {
        const reference = hold();
        const first = job(`again-${Date.now()}`);
        const manifest = manifestOf(reference.id);
        service.attachScratch(campaignId, first.id, manifest);

        // This is the click that used to 400: the estimate for the second
        // attempt resolves the very same id.
        expect(() => manifestOf(reference.id)).not.toThrow();
        expect(manifestOf(reference.id)[0]).toMatchObject({
            id: `scratch:${reference.id}`,
            scope: 'scratch',
            label: 'the face they uploaded',
        });

        const second = job(`again-2-${Date.now()}`);
        service.attachScratch(campaignId, second.id, manifest);
        expect(scratchReferenceRepository.getById(campaignId, reference.id)?.job_id).toBe(second.id);
    });

    it('refuses one that has expired instead of sending a picture nobody chose', () => {
        const reference = hold();
        scratchReferenceRepository.refreshExpiry(campaignId, [reference.id], Date.now() - 1);
        expect(() => manifestOf(reference.id)).toThrow(/unavailable/);
    });

    it('is deleted by the decision that ends the portrait', async () => {
        const reference = hold();
        const decided = job(`decided-${Date.now()}`);
        const manifest = manifestOf(reference.id);
        service.attachScratch(campaignId, decided.id, manifest);

        await service.releaseScratch(campaignId, manifest, decided.id);
        expect(scratchReferenceRepository.getById(campaignId, reference.id)).toBeNull();
    });

    it('is not deleted by an earlier job whose picture is decided after a retry', async () => {
        const reference = hold();
        const first = job(`kept-${Date.now()}`);
        const manifest = manifestOf(reference.id);
        service.attachScratch(campaignId, first.id, manifest);
        const second = job(`retry-${Date.now()}`);
        service.attachScratch(campaignId, second.id, manifest);

        // Discarding the first preview must not pull the bytes out from under
        // the attempt now in flight.
        await service.releaseScratch(campaignId, manifest, first.id);
        expect(scratchReferenceRepository.getById(campaignId, reference.id)).not.toBeNull();

        await service.releaseScratch(campaignId, manifest, second.id);
        expect(scratchReferenceRepository.getById(campaignId, reference.id)).toBeNull();
    });

    it('survives a failed generation on a short lease, for the retry that follows', () => {
        const reference = hold();
        const failed = job(`failed-${Date.now()}`);
        const manifest = manifestOf(reference.id);
        service.attachScratch(campaignId, failed.id, manifest);

        service.holdScratchAfterFailure(campaignId, manifest);

        const row = scratchReferenceRepository.getById(campaignId, reference.id);
        expect(row).not.toBeNull();
        expect(row!.expires_at).toBeLessThanOrEqual(Date.now() + 30 * 60 * 1000);
        expect(() => manifestOf(reference.id)).not.toThrow();
    });
});
