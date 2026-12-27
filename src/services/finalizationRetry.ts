import { DelayedError, type Job } from 'bullmq';
import { ProviderCallError } from '../bard/ai/providerErrors';
import { isCredentialFailure } from './resourceProtection';
import { backoffDelayMs, readBackoffConfig, type BackoffConfig } from '../utils/retry';

const DEFAULTS: BackoffConfig = {
    baseDelayMs: 30_000,
    maxDelayMs: 15 * 60_000,
    jitterRatio: 0.25,
};

export interface FinalizationRetryPlan {
    retryCount: number;
    delayMs: number;
    retryAt: number;
    provider: string;
    model: string;
    kind: string;
    quotaWindow?: 'day';
}

type DelayableJob = Pick<Job, 'data' | 'updateData' | 'moveToDelayed'>;

export interface RetryableFinalizationFailure extends Error {
    finalizationRetry: { provider: string; model: string; kind: string };
}

function operationalRetry(error: unknown): error is RetryableFinalizationFailure {
    const value = error as Partial<RetryableFinalizationFailure> | null;
    return Boolean(value?.finalizationRetry?.provider && value.finalizationRetry.model && value.finalizationRetry.kind);
}

function retryConfig(): BackoffConfig {
    return readBackoffConfig({
        base: process.env.FINALIZATION_RETRY_BASE_MS,
        max: process.env.FINALIZATION_RETRY_MAX_MS,
        jitter: process.env.FINALIZATION_RETRY_JITTER,
    }, DEFAULTS);
}

export function isIndefinitelyRetryableFinalizationError(
    error: unknown,
): error is ProviderCallError | RetryableFinalizationFailure {
    return operationalRetry(error)
        || (error instanceof ProviderCallError && (error.classification.retryable || isCredentialFailure(error)));
}

export function finalizationRetryDelayMs(
    retryCount: number,
    random: () => number = Math.random,
    config: BackoffConfig = retryConfig(),
    retryAfterMs?: number,
    quotaWindow?: 'day',
): number {
    if (quotaWindow === 'day' && retryAfterMs !== undefined) return Math.max(1_000, retryAfterMs);
    return backoffDelayMs(retryCount, config, random, retryAfterMs);
}

/**
 * Parks a finalization job without consuming attemptsMade. Its cursor and the
 * last safe provider diagnosis live in Redis, so a gateway deploy does not
 * turn an hours-long Gemini outage into a terminal session failure.
 */
export async function delayCloudFinalizationRetry(
    job: DelayableJob,
    token: string | undefined,
    error: ProviderCallError | RetryableFinalizationFailure,
    onScheduled: (plan: FinalizationRetryPlan) => void | Promise<void>,
    now: () => number = Date.now,
    random: () => number = Math.random,
): Promise<never> {
    const previous = Number(job.data?.transientFinalizationRetryCount ?? 0);
    const retryCount = (Number.isFinite(previous) && previous >= 0 ? previous : 0) + 1;
    const declaredByProvider = error instanceof ProviderCallError ? error.classification.retryAfterMs : undefined;
    const delayMs = finalizationRetryDelayMs(retryCount, random, retryConfig(), declaredByProvider,
        error instanceof ProviderCallError ? error.classification.quotaWindow : undefined);
    const retryAt = now() + delayMs;
    const diagnosis = operationalRetry(error) ? error.finalizationRetry : {
        provider: error.classification.provider,
        model: error.model,
        kind: error.classification.kind,
    };
    const plan: FinalizationRetryPlan = {
        retryCount,
        delayMs,
        retryAt,
        provider: diagnosis.provider,
        model: diagnosis.model,
        kind: diagnosis.kind,
        quotaWindow: error instanceof ProviderCallError ? error.classification.quotaWindow : undefined,
    };

    await job.updateData({
        ...job.data,
        transientFinalizationRetryCount: retryCount,
        lastTransientFinalizationError: {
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
