import { DelayedError, type Job } from 'bullmq';
import { ProviderCallError } from '../bard/ai/providerErrors';
import { isCredentialFailure } from '../services/resourceProtection';
import { backoffDelayMs, readBackoffConfig, type BackoffConfig } from '../utils/retry';

// Was 30s/15min: a QUEUED recording holds its concurrency slot for the whole wait
// (sessionProcessing.ts), so a long cap starves healthy files behind ones stuck on a
// transient network failure — measured live, 7 of 10 slots frozen mid-outage. Same
// doubling shape (six steps to the cap), rescaled into 1s-60s so a slot frees up in
// well under a minute even at the ceiling, while still backing off instead of
// hammering a struggling endpoint.
const DEFAULTS: BackoffConfig = {
    baseDelayMs: 1_000,
    maxDelayMs: 60_000,
    jitterRatio: 0.25,
};

export interface TranscriptionRetryPlan {
    retryCount: number;
    delayMs: number;
    retryAt: number;
    provider: string;
    model: string;
    kind: string;
    quotaWindow?: 'day';
}

type DelayableJob = Pick<Job, 'data' | 'updateData' | 'moveToDelayed'>;

function retryConfig(): BackoffConfig {
    return readBackoffConfig({
        base: process.env.TRANSCRIPTION_RETRY_BASE_MS,
        max: process.env.TRANSCRIPTION_RETRY_MAX_MS,
        jitter: process.env.TRANSCRIPTION_RETRY_JITTER,
    }, DEFAULTS);
}

/**
 * Transient failures retry; rejected credentials park until explicitly repaired.
 * The resource gate prevents further paid calls while that incident is open.
 * Malformed requests still follow the bounded failure path.
 */
export function isIndefinitelyRetryableTranscriptionError(
    error: unknown,
): error is ProviderCallError {
    return error instanceof ProviderCallError && (error.classification.retryable || isCredentialFailure(error));
}

export function transcriptionRetryDelayMs(
    retryCount: number,
    random: () => number = Math.random,
    config: BackoffConfig = retryConfig(),
    retryAfterMs?: number,
    quotaWindow?: 'day',
): number {
    // A daily cap cannot heal inside the short retry ceiling. Park the one job
    // until Google resets its project quota; shorter limits keep the local cap.
    if (quotaWindow === 'day' && retryAfterMs !== undefined) return Math.max(1_000, retryAfterMs);
    return backoffDelayMs(retryCount, config, random, retryAfterMs);
}

/**
 * Persistently delays a transient cloud transcription without consuming a
 * BullMQ attempt.
 *
 * `DelayedError` is BullMQ's documented control-flow signal: the job remains
 * in Redis's delayed set and can survive worker restarts or deployments. The
 * counter is stored in job data because `attemptsMade` deliberately does not
 * increase for this special transition.
 */
export async function delayCloudTranscriptionRetry(
    job: DelayableJob,
    token: string | undefined,
    error: ProviderCallError,
    onScheduled: (plan: TranscriptionRetryPlan) => void | Promise<void>,
    now: () => number = Date.now,
    random: () => number = Math.random,
): Promise<never> {
    const previous = Number(job.data?.transientTranscriptionRetryCount ?? 0);
    const retryCount = (Number.isFinite(previous) && previous >= 0 ? previous : 0) + 1;
    const delayMs = transcriptionRetryDelayMs(retryCount, random, retryConfig(),
        error.classification.retryAfterMs, error.classification.quotaWindow);
    const retryAt = now() + delayMs;
    const plan: TranscriptionRetryPlan = {
        retryCount,
        delayMs,
        retryAt,
        provider: error.classification.provider,
        model: error.model,
        kind: error.classification.kind,
        quotaWindow: error.classification.quotaWindow,
    };

    await job.updateData({
        ...job.data,
        transientTranscriptionRetryCount: retryCount,
        lastTransientTranscriptionError: {
            provider: plan.provider,
            model: plan.model,
            kind: plan.kind,
            retryAt,
            quotaWindow: plan.quotaWindow,
        },
    });
    await onScheduled(plan);
    await job.moveToDelayed(retryAt, token);
    throw new DelayedError();
}
