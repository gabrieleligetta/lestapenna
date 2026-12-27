import { DelayedError } from 'bullmq';
import {
    delayCloudFinalizationRetry,
    finalizationRetryDelayMs,
    isIndefinitelyRetryableFinalizationError,
} from '../../../src/services/finalizationRetry';
import { classifyProviderError, ProviderCallError } from '../../../src/bard/ai/providerErrors';

function providerError(status: number): ProviderCallError {
    const original = Object.assign(new Error('provider unavailable'), { status });
    return new ProviderCallError(classifyProviderError('gemini', original), 'gemini-3.7-flash', original);
}

describe('durable cloud finalization retry', () => {
    it('only retries transient typed provider failures indefinitely', () => {
        expect(isIndefinitelyRetryableFinalizationError(providerError(503))).toBe(true);
        expect(isIndefinitelyRetryableFinalizationError(providerError(429))).toBe(true);
        expect(isIndefinitelyRetryableFinalizationError(providerError(400))).toBe(false);
        expect(isIndefinitelyRetryableFinalizationError(new Error('database failure'))).toBe(false);
    });

    it('uses capped exponential backoff with bounded jitter', () => {
        const config = { baseDelayMs: 30_000, maxDelayMs: 900_000, jitterRatio: 0.25 };
        expect(finalizationRetryDelayMs(1, () => 0, config)).toBe(30_000);
        expect(finalizationRetryDelayMs(2, () => 0, config)).toBe(60_000);
        expect(finalizationRetryDelayMs(6, () => 0, config)).toBe(900_000);
        expect(finalizationRetryDelayMs(20, () => 1, config)).toBe(675_000);
    });

    it('persists its counter and delays the same job without consuming an attempt', async () => {
        const job = {
            data: { sessionId: 'session-1', transientFinalizationRetryCount: 3 },
            updateData: jest.fn().mockResolvedValue(undefined),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;
        const onScheduled = jest.fn();

        await expect(delayCloudFinalizationRetry(
            job,
            'worker-token',
            providerError(503),
            onScheduled,
            () => 1_000_000,
            () => 0,
        )).rejects.toBeInstanceOf(DelayedError);

        expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({
            transientFinalizationRetryCount: 4,
            lastTransientFinalizationError: expect.objectContaining({
                provider: 'gemini',
                model: 'gemini-3.7-flash',
                kind: 'UNREACHABLE',
                retryAt: 1_240_000,
            }),
        }));
        expect(job.moveToDelayed).toHaveBeenCalledWith(1_240_000, 'worker-token');
        expect(onScheduled).toHaveBeenCalledWith(expect.objectContaining({
            retryCount: 4,
            delayMs: 240_000,
        }));
    });

    it('parks a daily Gemini limit until the Pacific reset', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-09-23T06:30:00Z'));
        try {
            const raw = new Error(JSON.stringify({ error: { code: 429,
                message: 'You exceeded your current quota',
                details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
                    { retryDelay: '59s' }],
            } }));
            const error = new ProviderCallError(classifyProviderError('gemini', raw), 'gemini-3.7-flash', raw);
            const job = { data: { sessionId: 'session-1' }, updateData: jest.fn(),
                moveToDelayed: jest.fn().mockResolvedValue(undefined) } as any;

            await expect(delayCloudFinalizationRetry(job, 'token', error, () => undefined))
                .rejects.toBeInstanceOf(DelayedError);

            expect(job.moveToDelayed).toHaveBeenCalledWith(Date.parse('2026-09-23T07:00:05Z'), 'token');
            expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({
                transientFinalizationRetryCount: 1,
                lastTransientFinalizationError: expect.objectContaining({ kind: 'RATE_LIMITED' }),
            }));
        } finally {
            jest.useRealTimers();
        }
    });
});
