import { DelayedError } from 'bullmq';
import {
    delayCloudTranscriptionRetry,
    isIndefinitelyRetryableTranscriptionError,
    transcriptionRetryDelayMs,
} from '../../../src/workers/transcriptionRetry';
import { classifyProviderError, ProviderCallError } from '../../../src/bard/ai/providerErrors';

function providerError(status: number): ProviderCallError {
    const original = Object.assign(new Error('provider unavailable'), { status });
    return new ProviderCallError(classifyProviderError('gemini', original), 'gemini-3.7-flash', original);
}

describe('durable cloud transcription retry', () => {
    it('only retries provider failures classified as transient forever', () => {
        expect(isIndefinitelyRetryableTranscriptionError(providerError(503))).toBe(true);
        expect(isIndefinitelyRetryableTranscriptionError(providerError(429))).toBe(true);
        expect(isIndefinitelyRetryableTranscriptionError(providerError(400))).toBe(false);
        expect(isIndefinitelyRetryableTranscriptionError(new Error('ordinary worker failure'))).toBe(false);
    });

    it('uses capped exponential backoff with bounded jitter', () => {
        const config = { baseDelayMs: 30_000, maxDelayMs: 900_000, jitterRatio: 0.25 };
        expect(transcriptionRetryDelayMs(1, () => 0, config)).toBe(30_000);
        expect(transcriptionRetryDelayMs(2, () => 0, config)).toBe(60_000);
        expect(transcriptionRetryDelayMs(6, () => 0, config)).toBe(900_000);
        expect(transcriptionRetryDelayMs(20, () => 0, config)).toBe(900_000);
        expect(transcriptionRetryDelayMs(20, () => 1, config)).toBe(675_000);
    });

    it('uses the full daily reset delay instead of the one-minute retry ceiling', () => {
        const config = { baseDelayMs: 1_000, maxDelayMs: 60_000, jitterRatio: 0 };
        expect(transcriptionRetryDelayMs(1, () => 0, config, 18 * 3_600_000, 'day'))
            .toBe(18 * 3_600_000);
        expect(transcriptionRetryDelayMs(1, () => 0, config, 5_000)).toBe(5_500);
    });

    it('moves the same job to delayed without consuming a BullMQ failure attempt', async () => {
        const updateData = jest.fn().mockResolvedValue(undefined);
        const moveToDelayed = jest.fn().mockResolvedValue(undefined);
        const onScheduled = jest.fn();
        const job = {
            data: { sessionId: 'session-1', fileName: 'speaker.flac' },
            updateData,
            moveToDelayed,
        } as any;

        await expect(delayCloudTranscriptionRetry(
            job,
            'worker-lock-token',
            providerError(503),
            onScheduled,
            () => 1_000_000,
            () => 0,
        )).rejects.toBeInstanceOf(DelayedError);

        expect(updateData).toHaveBeenCalledWith(expect.objectContaining({
            transientTranscriptionRetryCount: 1,
            lastTransientTranscriptionError: expect.objectContaining({
                provider: 'gemini',
                model: 'gemini-3.7-flash',
                kind: 'UNREACHABLE',
                retryAt: 1_001_000,
            }),
        }));
        expect(onScheduled).toHaveBeenCalledWith(expect.objectContaining({
            retryCount: 1,
            delayMs: 1_000,
            retryAt: 1_001_000,
        }));
        expect(moveToDelayed).toHaveBeenCalledWith(1_001_000, 'worker-lock-token');
    });

    it('continues the persisted counter after a worker restart', async () => {
        const job = {
            data: { transientTranscriptionRetryCount: 8 },
            updateData: jest.fn().mockResolvedValue(undefined),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(delayCloudTranscriptionRetry(
            job,
            'token',
            providerError(429),
            () => undefined,
            () => 2_000_000,
            () => 0,
        )).rejects.toBeInstanceOf(DelayedError);

        expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({
            transientTranscriptionRetryCount: 9,
        }));
        expect(job.moveToDelayed).toHaveBeenCalledWith(2_060_000, 'token');
    });
});
