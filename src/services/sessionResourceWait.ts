import type { Job } from 'bullmq';
import { recordingRepository } from '../db/repositories/RecordingRepository';
import { sessionArchiveRateLimitWait } from './archiveUploadOutbox';
import { sessionFinalizationQueue, sessionProcessingQueue } from './queue';

export type SessionResourceWait = {
    resource: 'storage' | 'gemini';
    reason: 'daily_limit' | 'rate_limit';
    resumesAt: number;
};

async function delayedGeminiRetryAt(job: Job | undefined, field: string, now: number): Promise<number | null> {
    if (!job) return null;
    const retry = job.data?.[field] as {
        provider?: string; kind?: string; quotaWindow?: string; retryAt?: number;
    } | undefined;
    if (retry?.provider !== 'gemini' || retry.kind !== 'RATE_LIMITED'
        || retry.quotaWindow !== 'day' || !retry.retryAt || retry.retryAt <= now) return null;
    return await job.getState() === 'delayed' ? retry.retryAt : null;
}

/** Reads existing durable retry clocks. No provider request is made by this status check. */
export async function sessionResourceWait(sessionId: string, now = Date.now()): Promise<SessionResourceWait | null> {
    const waits: SessionResourceWait[] = [];
    const archive = sessionArchiveRateLimitWait(sessionId, now);
    if (archive) waits.push({
        resource: 'storage',
        reason: archive.reason === 'daily_cap' ? 'daily_limit' : 'rate_limit',
        resumesAt: archive.resumesAt,
    });
    const audioRetryAt = recordingRepository.nextDailyTranscriptionRetryAt(sessionId, now);
    if (audioRetryAt !== null) {
        waits.push({ resource: 'gemini', reason: 'daily_limit', resumesAt: audioRetryAt });
    }

    const jobs = await Promise.allSettled([
        sessionProcessingQueue.getJob(`session-${sessionId}`),
        sessionFinalizationQueue.getJob(`finalize-${sessionId}`),
    ]);
    for (let index = 0; index < jobs.length; index++) {
        const result = jobs[index];
        if (result.status !== 'fulfilled') continue;
        try {
            const retryAt = await delayedGeminiRetryAt(
                result.value,
                index === 0 ? 'lastTransientTranscriptionError' : 'lastTransientFinalizationError',
                now,
            );
            if (retryAt !== null) waits.push({ resource: 'gemini', reason: 'daily_limit', resumesAt: retryAt });
        } catch { /* Redis status is temporarily unavailable; SQLite waits still stand. */ }
    }
    return waits.sort((a, b) => a.resumesAt - b.resumesAt)[0] ?? null;
}
