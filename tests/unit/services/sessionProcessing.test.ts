const sessionProcessingAdd = jest.fn().mockResolvedValue({ id: 'session-job' });
const finalizationAdd = jest.fn().mockResolvedValue({ id: 'final-job' });
const audioAdd = jest.fn().mockResolvedValue({ id: 'audio-job' });
const audioGetJob = jest.fn().mockResolvedValue(undefined);
const sessionProcessingGetJob = jest.fn().mockResolvedValue(undefined);
const finalizationGetJob = jest.fn().mockResolvedValue(undefined);
const correctionAdd = jest.fn().mockResolvedValue({ id: 'correction-job' });
const correctionGetJob = jest.fn().mockResolvedValue(undefined);

jest.mock('../../../src/services/queue', () => ({
    sessionProcessingQueue: {
        add: (...args: unknown[]) => sessionProcessingAdd(...args),
        getJob: (...args: unknown[]) => sessionProcessingGetJob(...args),
    },
    sessionFinalizationQueue: {
        add: (...args: unknown[]) => finalizationAdd(...args),
        getJob: (...args: unknown[]) => finalizationGetJob(...args),
    },
    audioQueue: {
        add: (...args: unknown[]) => audioAdd(...args),
        getJob: (...args: unknown[]) => audioGetJob(...args),
    },
    correctionQueue: {
        add: (...args: unknown[]) => correctionAdd(...args),
        getJob: (...args: unknown[]) => correctionGetJob(...args),
    },
}));

const getSessionRecordings = jest.fn();
// Null by default: these sessions have never been mixed, so the master-already-
// archived shortcut must not fire and the mix still runs.
const getMasterStartsAt = jest.fn().mockReturnValue(null);
const getRecording = jest.fn();
jest.mock('../../../src/db', () => ({
    getSessionRecordings: (...args: unknown[]) => getSessionRecordings(...args),
    getRecording: (...args: unknown[]) => getRecording(...args),
    getSessionCampaignId: () => 7,
    sessionRepository: { getMasterStartsAt: (...args: unknown[]) => getMasterStartsAt(...args) },
}));

const mixSessionAudio = jest.fn().mockResolvedValue('/tmp/master.mp3');
jest.mock('../../../src/services/sessionMixer', () => ({
    mixSessionAudio: (...args: unknown[]) => mixSessionAudio(...args),
}));

const startSession = jest.fn();
const snapshotSession = jest.fn().mockReturnValue({
    sessionId: 'session-1', startTime: 1, totalFiles: 1,
    totalAudioDurationSec: 60, transcriptionTimeMs: 10,
    summarizationTimeMs: 0, totalTokensUsed: 0, errors: [],
    resourceUsage: { cpuSamples: [], ramSamplesMB: [] },
});
const discardSession = jest.fn();
jest.mock('../../../src/monitor', () => ({
    monitor: {
        startSession: (...args: unknown[]) => startSession(...args),
        setRuntimePhase: jest.fn(),
        snapshotSession: (...args: unknown[]) => snapshotSession(...args),
        discardSession: (...args: unknown[]) => discardSession(...args),
        endSession: jest.fn(),
    },
}));

const markFailed = jest.fn();
jest.mock('../../../src/services/SessionPhaseManager', () => ({
    sessionPhaseManager: {
        markFailed: (...args: unknown[]) => markFailed(...args),
        enterMixing: jest.fn(),
        enterTranscribing: jest.fn(),
    },
}));

// Real `runWithSessionScope` re-enters the ambient AI scope by reading the
// session's guild from the DB. This mock skips the DB lookup but still has to
// enter the *real* AsyncLocalStorage store: `resolveTranscription` (called
// from `runSessionProcessing` since the cloud-concurrency change) needs
// `requireAiScope()` to find something, exactly as it always has for scriba.
jest.mock('../../../src/bard/ai/scope', () => ({
    runWithSessionScope: (sessionId: string, work: () => unknown) => {
        const { runWithAiScope } = require('../../../src/bard/ai/ambientScope');
        return runWithAiScope({ guildId: 'guild-1', sessionId }, work);
    },
}));

// `resolveTranscription` has its own resolution tests; this file only cares
// that its `engine` decides the slot budget. Unconfigured (the default here)
// means slotLimit 1 — the single-file-at-a-time behaviour every case below
// already assumes, unrelated to what they're actually testing.
const resolveTranscription = jest.fn().mockReturnValue({ engine: null, reason: 'NOT_CONFIGURED' });
jest.mock('../../../src/bard/ai/transcription', () => ({
    resolveTranscription: (...args: unknown[]) => resolveTranscription(...args),
}));
jest.mock('../../../src/bard/ai/gpuLease', () => ({
    acquireGpuLease: jest.fn().mockResolvedValue(undefined),
    releaseGpuLease: jest.fn().mockResolvedValue(undefined),
}));

// The batch engine's own submit/poll/consume state machine has its own
// dedicated test file (sessionBatchTranscription.test.ts) — this file only
// cares that runSessionProcessing delegates to it, and how it reacts once
// that call returns.
const runBatchTranscription = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../src/services/sessionBatchTranscription', () => ({
    runBatchTranscription: (...args: unknown[]) => runBatchTranscription(...args),
}));

const enqueueArchiveUpload = jest.fn().mockResolvedValue({ status: 'queued' });
const archiveObjectStatus = jest.fn().mockReturnValue('completed');
const sessionNextArchiveAttemptAt = jest.fn().mockReturnValue(null);
jest.mock('../../../src/services/archiveUploadOutbox', () => ({
    enqueueArchiveUpload: (...args: unknown[]) => enqueueArchiveUpload(...args),
    archiveObjectStatus: (...args: unknown[]) => archiveObjectStatus(...args),
    sessionNextArchiveAttemptAt: (...args: unknown[]) => sessionNextArchiveAttemptAt(...args),
}));
jest.mock('../../../src/services/backup', () => ({
    archiveRecordingKey: (name: string, sessionId: string, guildId: string) =>
        `recordings/${guildId}/${sessionId}/${name}`,
    sessionMasterExists: jest.fn().mockResolvedValue(true),
}));

import {
    enqueueSessionProcessing,
    sessionProcessingProcessor,
} from '../../../src/services/sessionProcessing';
import { initDatabase } from '../../../src/db/schema';
import { db } from '../../../src/db/client';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';
import { resourceProtection, OBJECT_STORAGE_RESOURCE } from '../../../src/services/resourceProtection';
import * as transcriptionShared from '../../../src/workers/shared';

describe('durable session processing hand-off', () => {
    beforeEach(() => {
        initDatabase();
        jest.clearAllMocks();
        // clearAllMocks wipes the calls, not the implementations: without this a
        // test that says «this session has been mixed» leaks into the next one.
        getMasterStartsAt.mockReturnValue(null);
        sessionNextArchiveAttemptAt.mockReturnValue(null);
        enqueueArchiveUpload.mockResolvedValue({ status: 'queued' });
        sessionProcessingGetJob.mockResolvedValue(undefined);
        finalizationGetJob.mockResolvedValue(undefined);
        audioGetJob.mockResolvedValue(undefined);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        resourceProtection.resolveIncident('guild-1', OBJECT_STORAGE_RESOURCE);
        db.prepare("DELETE FROM recordings WHERE filename = 'corrupt.flac'").run();
    });

    it('parks a missing archive source on the owner deadline instead of polling every few seconds', async () => {
        getSessionRecordings.mockReturnValue([{
            session_id: 'session-1', filename: 'speaker.flac', filepath: '/tmp/missing.flac',
            user_id: 'user-1', status: 'PENDING',
        }]);
        resourceProtection.openIncident('guild-1', OBJECT_STORAGE_RESOURCE, 'SOURCE_MISSING');
        const data: any = { sessionId: 'session-1', guildId: 'guild-1' };
        const job = {
            data, updateData: jest.fn(async (next: any) => Object.assign(data, next)),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(sessionProcessingProcessor(job, 'token')).rejects.toThrow('bullmq:movedToDelayed');
        expect(data.blockedSince).toEqual(expect.any(Number));
        expect(job.moveToDelayed.mock.calls[0][0]).toBeGreaterThan(Date.now() + 4 * 60_000);
        expect(mixSessionAudio).not.toHaveBeenCalled();
    });

    it('waits for an archive rate-limit retry without starting the owner deadline', async () => {
        getSessionRecordings.mockReturnValue([{
            session_id: 'session-1', filename: 'speaker.flac', filepath: '/tmp/speaker.flac',
            user_id: 'user-1', status: 'PENDING',
        }]);
        enqueueArchiveUpload.mockResolvedValue({ status: 'retry_wait' });
        sessionNextArchiveAttemptAt.mockReturnValue(Date.now() + 6 * 3_600_000);
        const data: any = { sessionId: 'session-1', guildId: 'guild-1' };
        const job = {
            data, updateData: jest.fn(async (next: any) => Object.assign(data, next)),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(sessionProcessingProcessor(job, 'token')).rejects.toThrow('bullmq:movedToDelayed');
        expect(data.blockedSince).toBeUndefined();
        expect(job.moveToDelayed.mock.calls[0][0]).toBeGreaterThan(Date.now() + 4 * 60_000);
        expect(markFailed).not.toHaveBeenCalled();
        expect(mixSessionAudio).not.toHaveBeenCalled();
    });

    it('keeps the owner-deadline reason when a blocked archive has expired', async () => {
        getSessionRecordings.mockReturnValue([{
            session_id: 'session-1', filename: 'speaker.flac', filepath: '/tmp/missing.flac',
            user_id: 'user-1', status: 'PENDING',
        }]);
        resourceProtection.openIncident('guild-1', OBJECT_STORAGE_RESOURCE, 'SOURCE_MISSING');
        const job = {
            data: { sessionId: 'session-1', guildId: 'guild-1', blockedSince: Date.now() - 8 * 86_400_000 },
            updateData: jest.fn(), moveToDelayed: jest.fn(),
        } as any;

        await expect(sessionProcessingProcessor(job, 'token')).rejects.toThrow('SESSION_BLOCKED_GAVE_UP');
        expect(markFailed).toHaveBeenCalledTimes(1);
        expect(markFailed).toHaveBeenCalledWith('session-1', expect.stringContaining('BLOCKED_GAVE_UP'));
    });

    it('queues bounded audio recovery for a corrupt saved transcript', async () => {
        db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, transcription_text)
            VALUES ('session-1', 'corrupt.flac', '/tmp/corrupt.flac', 'user-1', 1, 'TRANSCRIBED', '{bad')`).run();
        const row = recordingRepository.getRecording('corrupt.flac')!;
        getSessionRecordings.mockReturnValue([row]);
        getRecording.mockImplementation(() => recordingRepository.getRecording('corrupt.flac'));
        const job = {
            data: { sessionId: 'session-1', guildId: 'guild-1', mixCompleted: true },
            updateData: jest.fn(), moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(sessionProcessingProcessor(job, 'token')).rejects.toThrow('bullmq:movedToDelayed');
        expect(audioAdd).toHaveBeenCalledWith('transcribe-job', expect.objectContaining({
            fileName: 'corrupt.flac', transcriptRecovery: true,
        }), expect.objectContaining({ jobId: 'corrupt.flac', attempts: 1 }));
        expect(recordingRepository.getRecording('corrupt.flac')?.transcript_recovery_state).toBe('needed');
    });

    it('rebuilds a corrupt hand-off from valid raw words without buying another transcription', async () => {
        db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status,
            transcription_text, raw_transcription_text)
            VALUES ('session-1', 'corrupt.flac', '/tmp/corrupt.flac', 'user-1', 1, 'TRANSCRIBED', '{bad', ?)`)
            .run('[{"start":0,"end":1,"text":"Ciao"}]');
        const row = recordingRepository.getRecording('corrupt.flac')!;
        getSessionRecordings.mockReturnValue([row]);
        getRecording.mockImplementation(() => recordingRepository.getRecording('corrupt.flac'));
        const finalize = jest.spyOn(transcriptionShared, 'finalizeTranscription').mockResolvedValue({ status: 'transcribed' });
        const job = {
            data: { sessionId: 'session-1', guildId: 'guild-1', mixCompleted: true },
            updateData: jest.fn(), moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(sessionProcessingProcessor(job, 'token')).rejects.toThrow('bullmq:movedToDelayed');
        expect(finalize).toHaveBeenCalledWith(expect.objectContaining({
            fileName: 'corrupt.flac', segments: [{ start: 0, end: 1, text: 'Ciao' }],
        }));
        expect(audioAdd).not.toHaveBeenCalled();
    });

    it('uses one deterministic no-auto-retry job per session', async () => {
        await enqueueSessionProcessing('session-1', 'guild-1', 'channel-1');
        expect(sessionProcessingAdd).toHaveBeenCalledWith(
            'process-session',
            { sessionId: 'session-1', guildId: 'guild-1', channelId: 'channel-1' },
            // No automatic retry, and a failure kept long enough to read after
            // the weekend rather than for the life of the instance.
            expect.objectContaining({
                jobId: 'session-session-1',
                attempts: 1,
                removeOnFail: { age: 30 * 24 * 3600 },
            }),
        );
    });

    it('replaces an inert terminal job during crash recovery', async () => {
        const remove = jest.fn().mockResolvedValue(undefined);
        sessionProcessingGetJob.mockResolvedValue({
            getState: jest.fn().mockResolvedValue('failed'),
            remove,
        });

        await enqueueSessionProcessing('session-1', 'guild-1');

        expect(remove).toHaveBeenCalled();
        expect(sessionProcessingAdd).toHaveBeenCalled();
    });

    it('does not duplicate a session orchestration that is already active', async () => {
        sessionProcessingGetJob.mockResolvedValue({
            getState: jest.fn().mockResolvedValue('active'),
            remove: jest.fn(),
        });

        await enqueueSessionProcessing('session-1', 'guild-1');

        expect(sessionProcessingAdd).not.toHaveBeenCalled();
    });

    it('waits without archiving or mixing while a capture is still open', async () => {
        getSessionRecordings.mockReturnValue([{
            session_id: 'session-1', filename: 'speaker.flac', filepath: '/tmp/speaker.flac',
            user_id: 'user-1', status: 'CAPTURING',
        }]);
        const job = {
            data: { sessionId: 'session-1', guildId: 'guild-1', channelId: 'channel-1' },
            updateData: jest.fn(),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(sessionProcessingProcessor(job, 'token')).rejects.toThrow('bullmq:movedToDelayed');

        expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
        expect(enqueueArchiveUpload).not.toHaveBeenCalled();
        expect(mixSessionAudio).not.toHaveBeenCalled();
        expect(audioAdd).not.toHaveBeenCalled();
        expect(finalizationAdd).not.toHaveBeenCalled();
    });

    /**
     * `mixCompleted` lives on the BullMQ job, so it only skipped a repeat inside
     * one job. A redeploy hands the session a fresh job, and the whole Tree Mix
     * ran again over hundreds of fragments for a master finished hours earlier.
     */
    it('does not build a master that is already in the archive', async () => {
        const secured = {
            session_id: 'session-1', filename: 'speaker.flac', filepath: '/tmp/speaker.flac',
            user_id: 'user-1', status: 'SECURED',
        };
        getSessionRecordings.mockReturnValue([secured]);
        // What a finished mix leaves behind: the object, and the master's own zero.
        getMasterStartsAt.mockReturnValue(1_789_672_972_948);

        const data: any = { sessionId: 'session-1', guildId: 'guild-1', channelId: 'channel-1' };
        const job = {
            data,
            updateData: jest.fn(async (next: any) => { Object.assign(data, next); }),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(sessionProcessingProcessor(job, 'lock-token')).rejects.toThrow('bullmq:movedToDelayed');

        expect(mixSessionAudio).not.toHaveBeenCalled();
        expect(data.mixCompleted).toBe(true);
    });

    it('mixes, enqueues one audio, parks durably, then hands terminal state to the gateway', async () => {
        const secured = {
            session_id: 'session-1', filename: 'speaker.flac', filepath: '/tmp/speaker.flac',
            user_id: 'user-1', status: 'SECURED',
        };
        getSessionRecordings
            .mockReturnValueOnce([secured])
            .mockReturnValueOnce([secured])
            .mockReturnValueOnce([secured])
            .mockReturnValue([{ ...secured, status: 'PROCESSED' }]);

        const data: any = { sessionId: 'session-1', guildId: 'guild-1', channelId: 'channel-1' };
        const job = {
            data,
            updateData: jest.fn(async (next) => { Object.assign(data, next); }),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(sessionProcessingProcessor(job, 'lock-token')).rejects.toThrow('bullmq:movedToDelayed');

        expect(mixSessionAudio).toHaveBeenCalledWith('session-1', true, { deferArchive: true });
        expect(enqueueArchiveUpload).toHaveBeenCalledWith(expect.objectContaining({
            guildId: 'guild-1', sessionId: 'session-1', localPath: '/tmp/master.mp3',
        }));
        expect(audioAdd).not.toHaveBeenCalled();

        await expect(sessionProcessingProcessor(job, 'archive-lock-token')).rejects.toThrow('bullmq:movedToDelayed');
        expect(audioAdd).toHaveBeenCalledWith(
            'transcribe-job',
            expect.objectContaining({ sessionId: 'session-1', fileName: 'speaker.flac' }),
            expect.objectContaining({ jobId: 'speaker.flac', attempts: 5 }),
        );
        expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'lock-token');
        expect(finalizationAdd).not.toHaveBeenCalled();

        await expect(sessionProcessingProcessor(job, 'next-lock-token')).resolves.toEqual({ queued: 1 });

        expect(mixSessionAudio).toHaveBeenCalledTimes(1);
        expect(finalizationAdd).toHaveBeenCalledWith(
            'finalize-session',
            expect.objectContaining({
                sessionId: 'session-1',
                guildId: 'guild-1',
                metrics: expect.objectContaining({ totalAudioDurationSec: 60 }),
            }),
            expect.objectContaining({ jobId: 'finalize-session-1', attempts: 1 }),
        );
        expect(discardSession).toHaveBeenCalledWith('session-1');
    });

    it('fans out up to the cloud engine\'s configured concurrency in one pass', async () => {
        resolveTranscription.mockReturnValueOnce({
            engine: 'cloud',
            cloud: { provider: 'gemini', model: 'gemini-3.7-flash', creds: {} as any, concurrency: 3 },
        });
        const secured = (n: number) => ({
            session_id: 'session-1', filename: `speaker-${n}.flac`, filepath: `/tmp/speaker-${n}.flac`,
            user_id: 'user-1', status: 'SECURED',
        });
        getSessionRecordings.mockReturnValue([secured(1), secured(2), secured(3), secured(4), secured(5)]);

        const data: any = { sessionId: 'session-1', guildId: 'guild-1', mixCompleted: true, queued: 0 };
        const job = {
            data,
            updateData: jest.fn(async (next) => { Object.assign(data, next); }),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(sessionProcessingProcessor(job, 'token')).rejects.toThrow('bullmq:movedToDelayed');

        // Three enqueued (the configured limit), the remaining two left for
        // the next poll once a slot frees up — never a fourth or fifth here.
        expect(audioAdd).toHaveBeenCalledTimes(3);
        for (const n of [1, 2, 3]) {
            expect(audioAdd).toHaveBeenCalledWith(
                'transcribe-job',
                expect.objectContaining({ fileName: `speaker-${n}.flac` }),
                expect.objectContaining({ jobId: `speaker-${n}.flac` }),
            );
        }
        expect(audioAdd).not.toHaveBeenCalledWith(
            'transcribe-job', expect.objectContaining({ fileName: 'speaker-4.flac' }), expect.anything(),
        );
    });

    it('delegates to the batch pipeline instead of the audio queue on the batch engine', async () => {
        const batchResolved = {
            engine: 'batch',
            batch: { provider: 'gemini', model: 'gemini-3.7-flash', creds: {} as any },
        };
        resolveTranscription.mockReturnValueOnce(batchResolved);
        const secured = {
            session_id: 'session-1', filename: 'speaker.flac', filepath: '/tmp/speaker.flac',
            user_id: 'user-1', status: 'SECURED',
        };
        getSessionRecordings.mockReturnValue([secured]);

        const data: any = { sessionId: 'session-1', guildId: 'guild-1', mixCompleted: true, queued: 0 };
        const job = {
            data,
            updateData: jest.fn(async (next) => { Object.assign(data, next); }),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(sessionProcessingProcessor(job, 'token')).rejects.toThrow('bullmq:movedToDelayed');

        expect(runBatchTranscription).toHaveBeenCalledWith(
            job, 'token', 'session-1', batchResolved.batch, [secured],
        );
        // The batch engine never touches the per-file audio queue: that queue
        // is the sync engines' mechanism, not this one's.
        expect(audioAdd).not.toHaveBeenCalled();
        expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
    });

    it('does not duplicate an audio job that is already delayed', async () => {
        const queued = {
            session_id: 'session-1', filename: 'speaker.flac', filepath: '/tmp/speaker.flac',
            user_id: 'user-1', status: 'QUEUED',
        };
        getSessionRecordings.mockReturnValue([queued]);
        audioGetJob.mockResolvedValue({
            getState: jest.fn().mockResolvedValue('delayed'),
            remove: jest.fn(),
        });
        const job = {
            data: { sessionId: 'session-1', guildId: 'guild-1', mixCompleted: true, queued: 1 },
            updateData: jest.fn(),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(sessionProcessingProcessor(job, 'token')).rejects.toThrow('bullmq:movedToDelayed');

        expect(audioAdd).not.toHaveBeenCalled();
        expect(job.moveToDelayed).toHaveBeenCalled();
        expect(markFailed).not.toHaveBeenCalled();
    });

    it('hands a session with holes to the finalization, which stops it and tells the table', async () => {
        // The stop itself lives in the orchestrator, on the gateway: this
        // worker has no Discord client, so stopping here left the table
        // waiting on something nobody had told it about.
        const failed = {
            session_id: 'session-1', filename: 'speaker.flac', filepath: '/tmp/speaker.flac',
            user_id: 'user-1', status: 'ERROR', error_log: 'provider failed',
        };
        getSessionRecordings.mockReturnValue([failed]);
        const job = {
            data: { sessionId: 'session-1', guildId: 'guild-1', mixCompleted: true },
            updateData: jest.fn(), moveToDelayed: jest.fn(),
        } as any;

        await sessionProcessingProcessor(job, 'token');

        expect(finalizationAdd).toHaveBeenCalled();
        expect(markFailed).not.toHaveBeenCalled();
    });

    describe('a correction job Redis lost', () => {
        const transcribed = {
            session_id: 'session-1', filename: 'speaker.flac', filepath: '/tmp/speaker.flac',
            user_id: 'user-1', status: 'TRANSCRIBED', transcription_text: '[{"text":"Ciao","start":0,"end":1}]',
        };
        const job = () => ({
            data: { sessionId: 'session-1', guildId: 'guild-1', mixCompleted: true },
            updateData: jest.fn(), moveToDelayed: jest.fn().mockResolvedValue(undefined),
        } as any);

        it('is put back, from the words already saved', async () => {
            getSessionRecordings.mockReturnValue([transcribed]);
            getRecording.mockReturnValue(transcribed);
            correctionGetJob.mockResolvedValue(undefined);

            await expect(sessionProcessingProcessor(job(), 'token')).rejects.toThrow();

            expect(correctionAdd).toHaveBeenCalledWith('correction-job', expect.objectContaining({
                fileName: 'speaker.flac', segments: [{ text: 'Ciao', start: 0, end: 1 }], campaignId: 7,
            }), expect.objectContaining({ jobId: 'correct-speaker.flac' }));
        });

        it('is not duplicated while it is still in the queue', async () => {
            getSessionRecordings.mockReturnValue([transcribed]);
            getRecording.mockReturnValue(transcribed);
            correctionGetJob.mockResolvedValue({ getState: jest.fn().mockResolvedValue('waiting'), remove: jest.fn() });

            await expect(sessionProcessingProcessor(job(), 'token')).rejects.toThrow();

            expect(correctionAdd).not.toHaveBeenCalled();
        });
    });
});
