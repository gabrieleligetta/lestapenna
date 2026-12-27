import { createCampaign, deleteCampaign } from '../../../src/db';
import { scratchReferenceRepository } from '../../../src/db/repositories/ScratchReferenceRepository';
import { aiJobRepository } from '../../../src/db/repositories/AiJobRepository';

describe('durable one-time image references', () => {
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Scratch references', `scratch-${process.pid}`);
    });

    afterAll(() => {
        deleteCampaign(campaignId);
    });

    function addReference(expiresAt = Date.now() + 60_000) {
        return scratchReferenceRepository.add({
            campaign_id: campaignId,
            object_key: `references/${campaignId}/scratch/${Math.random()}.webp`,
            mime_type: 'image/webp',
            width: 10,
            height: 10,
            size_bytes: 20,
            label: 'temporary face',
            roles_json: '["subject_identity","face"]',
            instruction: 'Keep the same face.',
            uploaded_by: 'u1',
            expires_at: expiresAt,
        });
    }

    function addJob(targetKey: string) {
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

    test('survives process memory and follows the picture to a second attempt', () => {
        const firstJob = addJob(`first-${Date.now()}`);
        const secondJob = addJob(`second-${Date.now()}`);
        const reference = addReference();

        expect(scratchReferenceRepository.getById(campaignId, reference.id)).toMatchObject({
            object_key: reference.object_key,
            job_id: null,
        });
        expect(scratchReferenceRepository.attachManyToJob(
            campaignId,
            [reference.id],
            firstJob.id,
            Date.now() + 120_000,
        )).toBe(true);

        // «Generate again» is a new job with the same uploaded picture: it takes
        // the reference over rather than finding it spent.
        expect(scratchReferenceRepository.attachManyToJob(
            campaignId,
            [reference.id],
            secondJob.id,
            Date.now() + 120_000,
        )).toBe(true);
        expect(scratchReferenceRepository.getById(campaignId, reference.id)?.job_id)
            .toBe(secondJob.id);

        expect(scratchReferenceRepository.remove(campaignId, reference.id)?.job_id).toBe(secondJob.id);
        expect(scratchReferenceRepository.getById(campaignId, reference.id)).toBeNull();
    });

    test('refuses an expired reference rather than reviving it', () => {
        const job = addJob(`expired-${Date.now()}`);
        const reference = addReference(Date.now() - 1);

        expect(scratchReferenceRepository.attachManyToJob(
            campaignId,
            [reference.id],
            job.id,
            Date.now() + 120_000,
        )).toBe(false);
        expect(scratchReferenceRepository.getById(campaignId, reference.id)?.job_id).toBeNull();
    });

    test('attaches all of them or none: one missing input must not strand the rest', () => {
        const job = addJob(`partial-${Date.now()}`);
        const usable = addReference();
        const expired = addReference(Date.now() - 1);

        expect(scratchReferenceRepository.attachManyToJob(
            campaignId,
            [usable.id, expired.id],
            job.id,
            Date.now() + 120_000,
        )).toBe(false);
        expect(scratchReferenceRepository.getById(campaignId, usable.id)?.job_id).toBeNull();
    });

    test('shortens the lease of references whose job ended without a decision', () => {
        const job = addJob(`failed-${Date.now()}`);
        const reference = addReference();
        scratchReferenceRepository.attachManyToJob(
            campaignId,
            [reference.id],
            job.id,
            Date.now() + 7 * 24 * 60 * 60 * 1000,
        );

        const shortened = Date.now() + 60_000;
        scratchReferenceRepository.refreshExpiry(campaignId, [reference.id], shortened);

        const row = scratchReferenceRepository.getById(campaignId, reference.id);
        // Still usable for the retry that follows a failure, but no longer
        // holding a lease as long as a job that will never be decided.
        expect(row?.expires_at).toBe(shortened);
        expect(row?.job_id).toBe(job.id);
    });

    test('lists what the janitor has to sweep', () => {
        const reference = addReference(Date.now() - 1);
        expect(scratchReferenceRepository.listExpired(Date.now()).map(row => row.id))
            .toContain(reference.id);
    });
});
