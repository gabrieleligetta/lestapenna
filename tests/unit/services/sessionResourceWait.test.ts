const archiveWait = jest.fn();
const recordingWait = jest.fn();
const processingGetJob = jest.fn();
const finalizationGetJob = jest.fn();

jest.mock('../../../src/services/archiveUploadOutbox', () => ({
    sessionArchiveRateLimitWait: (...args: unknown[]) => archiveWait(...args),
}));
jest.mock('../../../src/db/repositories/RecordingRepository', () => ({
    recordingRepository: { nextDailyTranscriptionRetryAt: (...args: unknown[]) => recordingWait(...args) },
}));
jest.mock('../../../src/services/queue', () => ({
    sessionProcessingQueue: { getJob: (...args: unknown[]) => processingGetJob(...args) },
    sessionFinalizationQueue: { getJob: (...args: unknown[]) => finalizationGetJob(...args) },
}));

import { sessionResourceWait } from '../../../src/services/sessionResourceWait';

const NOW = 1_000_000;

function delayedGeminiJob(retryAt: number, field = 'lastTransientTranscriptionError') {
    return {
        data: { [field]: { provider: 'gemini', kind: 'RATE_LIMITED', quotaWindow: 'day', retryAt } },
        getState: jest.fn().mockResolvedValue('delayed'),
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    archiveWait.mockReturnValue(null);
    recordingWait.mockReturnValue(null);
    processingGetJob.mockResolvedValue(undefined);
    finalizationGetJob.mockResolvedValue(undefined);
});

describe('session resource wait shown in the UI', () => {
    it('uses the persisted storage retry clock', async () => {
        archiveWait.mockReturnValue({ reason: 'daily_cap', resumesAt: NOW + 60_000 });
        await expect(sessionResourceWait('session-1', NOW)).resolves.toEqual({
            resource: 'storage', reason: 'daily_limit', resumesAt: NOW + 60_000,
        });
    });

    it('reports the next Gemini audio retry after a worker restart', async () => {
        recordingWait.mockReturnValue(NOW + 86_400_000);
        await expect(sessionResourceWait('session-1', NOW)).resolves.toEqual({
            resource: 'gemini', reason: 'daily_limit', resumesAt: NOW + 86_400_000,
        });
    });

    it('reads a delayed Gemini finalization job and chooses the earliest retry', async () => {
        archiveWait.mockReturnValue({ reason: 'throttled', resumesAt: NOW + 120_000 });
        finalizationGetJob.mockResolvedValue(delayedGeminiJob(NOW + 30_000, 'lastTransientFinalizationError'));
        await expect(sessionResourceWait('session-1', NOW)).resolves.toEqual({
            resource: 'gemini', reason: 'daily_limit', resumesAt: NOW + 30_000,
        });
    });

    it('ignores expired or no longer delayed jobs', async () => {
        processingGetJob.mockResolvedValue(delayedGeminiJob(NOW - 1));
        finalizationGetJob.mockResolvedValue({
            ...delayedGeminiJob(NOW + 10_000, 'lastTransientFinalizationError'),
            getState: jest.fn().mockResolvedValue('completed'),
        });
        await expect(sessionResourceWait('session-1', NOW)).resolves.toBeNull();
    });
});
