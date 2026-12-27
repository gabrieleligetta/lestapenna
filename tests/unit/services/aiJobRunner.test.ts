/**
 * The runner, and the two promises it keeps.
 *
 * Everything here is about somebody else's money: the work must run exactly
 * once, and what a crash left behind must never be run again — because a job
 * that was interrupted cannot be told apart from one the provider already served
 * and billed.
 */
import { createCampaign, deleteCampaign } from '../../../src/db';
import { aiJobRepository, type AiJobRow } from '../../../src/db/repositories/AiJobRepository';
import { AiJobRunner } from '../../../src/services/aiJobs/runner';
import { AiJobFailure, type AiJobHandler } from '../../../src/services/aiJobs/types';
import { currentAiScope } from '../../../src/bard/ai/ambientScope';

describe('ai job runner', () => {
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('runner-guild', 'Test AI Job Runner');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* already gone */ }
    });

    /** A runner wired to one handler, standing in for every kind. */
    function runnerWith(handler: AiJobHandler): AiJobRunner {
        return new AiJobRunner({
            'image': handler,
            'scene': handler,
            'appearance': handler,
            'quest-audit': handler,
            'faction-rebuild': handler,
            'character-bio': handler,
            'ask': handler,
            'embedding-reindex': handler,
            'rag-sweep': handler,
        });
    }

    const enqueue = (targetKey: string) => aiJobRepository.enqueue({
        campaignId,
        kind: 'image',
        targetType: 'npc',
        targetKey,
        requestedBy: 'someone',
        params: { rawType: 'npc', entityId: targetKey },
    });

    it('runs a job once and records what it produced', async () => {
        const run = jest.fn<Promise<never>, [AiJobRow]>().mockResolvedValue({
            status: 'awaiting_review',
            originalKey: 'ai-jobs/g/1/x/original.webp',
            displayKey: 'ai-jobs/g/1/x/display.webp',
            summary: { width: 768 },
        } as never);
        const job = enqueue('once');

        await runnerWith({ run }).waitForIdle();

        expect(run).toHaveBeenCalledTimes(1);
        const finished = aiJobRepository.getById(job.id)!;
        expect(finished.status).toBe('awaiting_review');
        expect(finished.result_display_key).toBe('ai-jobs/g/1/x/display.webp');
        // Something to accept means something to lose: it gets a deadline.
        expect(finished.expires_at).toBeGreaterThan(Date.now());
    });

    it('runs the work inside the campaign\'s own AI scope', async () => {
        // Without this the pipeline would resolve no scope and throw — which is
        // the correct failure, because there is no "us" that can pay for a table.
        let seen: unknown;
        const run = jest.fn(async () => {
            seen = currentAiScope();
            return { status: 'succeeded' } as never;
        });
        enqueue('scoped');

        await runnerWith({ run }).waitForIdle();

        expect(seen).toEqual({ guildId: 'runner-guild', campaignId });
    });

    it('classifies a failure so the answer says what to do about it', async () => {
        const overloaded: any = new Error(JSON.stringify({ error: { code: 503 } }));
        overloaded.status = 503;
        const run = jest.fn()
            .mockRejectedValueOnce(new AiJobFailure('refused', 'blocked by the safety filter'))
            .mockRejectedValueOnce(overloaded);

        const refused = enqueue('refused');
        const unreachable = enqueue('unreachable');
        await runnerWith({ run }).waitForIdle();

        expect(aiJobRepository.getById(refused.id)).toMatchObject({
            status: 'failed', error_kind: 'refused',
        });
        expect(aiJobRepository.getById(unreachable.id)).toMatchObject({
            status: 'failed', error_kind: 'provider',
        });
    });

    it('does not retry a failure, because a paid call is not free to repeat', async () => {
        const run = jest.fn().mockRejectedValue(new Error('the provider hung up'));
        enqueue('noretry');

        const runner = runnerWith({ run });
        await runner.waitForIdle();
        // A second pass finds nothing: a failed job is finished, not pending.
        await runner.waitForIdle();

        expect(run).toHaveBeenCalledTimes(1);
    });

    /*
     * The one retry there is, and the three conditions that gate it.
     *
     * A provider that answered nothing charged nothing, so a question can go
     * back in the queue and be asked again. Everything else stays as it was:
     * repeating a call that *did* answer would be a second charge on somebody's
     * own account, and no flag on a handler may buy its way past that.
     */
    it('parks a job whose provider was not there, instead of failing it', async () => {
        const unreachable = Object.assign(new Error('fetch failed'), { status: 503 });
        const run = jest.fn().mockRejectedValue(unreachable);
        const job = enqueue('parked');

        await runnerWith({ run, retryOnTransient: true }).waitForIdle();

        const parked = aiJobRepository.getById(job.id)!;
        expect(parked.status).toBe('queued');
        expect(parked.attempts).toBe(1);
        // Not immediately: the wait is what keeps a dead provider from being
        // hammered by everything that was queued for it.
        expect(parked.next_attempt_at).toBeGreaterThan(Date.now());
        expect(run).toHaveBeenCalledTimes(1);
    });

    /*
     * Somebody is watching this one.
     *
     * A parked session can afford a quarter-hour ceiling; a card with a spinner
     * on it cannot, because a provider that recovers in a minute would still
     * leave the person staring for fourteen more. One attempt a minute, the
     * cadence a transcription fragment already waits at. The wait is also what
     * the jitter is measured against: subtracted, so the ceiling is the worst
     * case and not a midpoint.
     */
    it('never parks a job for longer than the ceiling, however many attempts it has', async () => {
        const unreachable = Object.assign(new Error('fetch failed'), { status: 503 });
        const run = jest.fn().mockRejectedValue(unreachable);
        const job = enqueue('ceiling');
        // Twenty attempts in: doubling from five seconds would be weeks.
        aiJobRepository.requeue(job.id, 20, Date.now() - 1_000, 'still down');

        await runnerWith({ run, retryOnTransient: true }).waitForIdle();

        const parked = aiJobRepository.getById(job.id)!;
        const wait = parked.next_attempt_at! - Date.now();
        expect(wait).toBeGreaterThan(0);
        expect(wait).toBeLessThanOrEqual(60_000);
    });

    it('fails the same error for a kind that has not declared itself safe to re-run', async () => {
        const run = jest.fn().mockRejectedValue(Object.assign(new Error('fetch failed'), { status: 503 }));
        const job = enqueue('notoptedin');

        await runnerWith({ run }).waitForIdle();

        expect(aiJobRepository.getById(job.id)!.status).toBe('failed');
    });

    it('never parks a job the provider was already paid for, whatever flag it carries', async () => {
        const job = enqueue('paid');
        const run = jest.fn(async () => {
            // The order the real handlers use: the money is recorded the moment
            // the call returns, before anything is done with what it returned.
            aiJobRepository.recordSpend(job.id, {
                usageRunId: 'ASK:paid', provider: 'openai', model: 'gpt', pricingAvailable: true,
            });
            throw Object.assign(new Error('fetch failed'), { status: 503 });
        });

        await runnerWith({ run: run as never, retryOnTransient: true }).waitForIdle();

        expect(aiJobRepository.getById(job.id)!.status).toBe('failed');
        expect(run).toHaveBeenCalledTimes(1);
    });

    /*
     * The one way past that refusal, and what it costs to claim it.
     *
     * A job that spends in stages — a scene buys an appearance analysis, then
     * the reading of the records, then the picture — cannot be told apart from a
     * paid one by `usage_run_id`, which only ever says «something». So it may be
     * retried on one condition: that its handler resumes instead of restarting.
     * The flag is that claim, and the handler earns it in its own code; what
     * this test pins is that the claim must be *made*, because the case above
     * shows the default is still to refuse.
     */
    it('parks a paid job whose handler resumes rather than restarts', async () => {
        const job = enqueue('resumable');
        const run = jest.fn(async () => {
            aiJobRepository.recordSpend(job.id, {
                usageRunId: 'AIJOB:resumable', provider: 'openai', model: 'gpt', pricingAvailable: true,
            });
            throw Object.assign(new Error('fetch failed'), { status: 503 });
        });

        await runnerWith({
            run: run as never,
            retryOnTransient: true,
            rerunsWithoutRepaying: true,
        }).waitForIdle();

        const parked = aiJobRepository.getById(job.id)!;
        expect(parked.status).toBe('queued');
        expect(parked.attempts).toBe(1);
    });

    it('closes what a restart interrupted, and never runs it again', async () => {
        const run = jest.fn().mockResolvedValue({ status: 'succeeded' } as never);
        const abandoned = enqueue('abandoned');
        // The state a killed process leaves behind.
        aiJobRepository.claim(abandoned.id);

        const runner = runnerWith({ run });
        runner.start();
        try {
            await runner.waitForIdle();
        } finally {
            runner.stop();
        }

        expect(aiJobRepository.getById(abandoned.id)).toMatchObject({
            status: 'failed', error_kind: 'interrupted',
        });
        // The point of the whole design: it is not picked up and paid for twice.
        expect(run).not.toHaveBeenCalled();
    });

    it('cannot record work for a campaign that does not exist', async () => {
        // The foreign key is what guarantees the runner always has a guild to
        // resolve — and therefore somebody whose account is being spent. There
        // is no fallback scope on purpose: if we do not know which table it is,
        // we do not call.
        expect(() => aiJobRepository.enqueue({
            campaignId: 999_999,
            kind: 'image',
            targetType: 'npc',
            targetKey: 'orphan',
            requestedBy: 'someone',
            params: {},
        })).toThrow(/FOREIGN KEY/i);
    });
});
