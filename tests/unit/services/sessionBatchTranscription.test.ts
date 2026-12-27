/**
 * The batch engine's own state machine: submit once, park, poll, and either
 * consume a finished job or fail its recordings — never resubmitting while
 * one is already outstanding, even across a simulated Redis loss.
 */

const updateRecordingStatus = jest.fn();
const getSessionCampaignId = jest.fn().mockReturnValue(1);
const getBatchTranscriptionJob = jest.fn().mockReturnValue(null);
const setBatchTranscriptionJob = jest.fn();
const getBatchSubmitIntent = jest.fn().mockReturnValue(null);
const setBatchSubmitIntent = jest.fn();
jest.mock('../../../src/db', () => ({
    getBatchSubmitIntent: (...args: unknown[]) => getBatchSubmitIntent(...args),
    setBatchSubmitIntent: (...args: unknown[]) => setBatchSubmitIntent(...args),
    updateRecordingStatus: (...args: unknown[]) => updateRecordingStatus(...args),
    getSessionCampaignId: (...args: unknown[]) => getSessionCampaignId(...args),
    getBatchTranscriptionJob: (...args: unknown[]) => getBatchTranscriptionJob(...args),
    setBatchTranscriptionJob: (...args: unknown[]) => setBatchTranscriptionJob(...args),
}));

// The probe is written where the audio still exists; this test has no database,
// and what it checks is which fragments reach the batch, not what was measured.
const saveAudioProbe = jest.fn();
jest.mock('../../../src/db/repositories/RecordingRepository', () => ({
    recordingRepository: { saveAudioProbe: (...args: unknown[]) => saveAudioProbe(...args) },
    // The real one: the marker's spelling is shared with the boot reset, which
    // decides what to leave alone by matching it.
    batchSubmittedNote: (jobName: string) => `batch:submitted:${jobName}`,
}));

const finalizeTranscription = jest.fn().mockResolvedValue({ status: 'transcribed' });
jest.mock('../../../src/workers/shared', () => ({
    finalizeTranscription: (...args: unknown[]) => finalizeTranscription(...args),
}));

const submitBatch = jest.fn();
const pollBatch = jest.fn();
const parseBatchResults = jest.fn();
const cleanupBatch = jest.fn().mockResolvedValue(undefined);
const findBatchByDisplayName = jest.fn().mockResolvedValue(null);
const transcribeWithGemini = jest.fn();
const flagCredential = jest.fn();
jest.mock('../../../src/bard/ai/credentials', () => ({
    flagCredential: (...args: unknown[]) => flagCredential(...args),
}));
// Real string values, not the SDK's own enum object: this test never imports
// @google/genai, so the branch logic is verified against the same literals
// sessionBatchTranscription.ts itself compares against.
const JobState = {
    JOB_STATE_PENDING: 'JOB_STATE_PENDING',
    JOB_STATE_RUNNING: 'JOB_STATE_RUNNING',
    JOB_STATE_SUCCEEDED: 'JOB_STATE_SUCCEEDED',
    JOB_STATE_FAILED: 'JOB_STATE_FAILED',
    JOB_STATE_CANCELLED: 'JOB_STATE_CANCELLED',
    JOB_STATE_EXPIRED: 'JOB_STATE_EXPIRED',
};
jest.mock('../../../src/bard/geminiNativeBatchTranscribe', () => ({
    submitBatch: (...args: unknown[]) => submitBatch(...args),
    pollBatch: (...args: unknown[]) => pollBatch(...args),
    parseBatchResults: (...args: unknown[]) => parseBatchResults(...args),
    cleanupBatch: (...args: unknown[]) => cleanupBatch(...args),
    findBatchByDisplayName: (...args: unknown[]) => findBatchByDisplayName(...args),
    JobState,
}));

jest.mock('../../../src/bard/geminiNativeTranscribe', () => ({
    transcribeWithGemini: (...args: unknown[]) => transcribeWithGemini(...args),
}));

const resolveRemoteMachine = jest.fn().mockReturnValue(null);
jest.mock('../../../src/bard/ai/transcription', () => ({
    resolveRemoteMachine: (...args: unknown[]) => resolveRemoteMachine(...args),
}));

const transcribeWithRemoteWhisper = jest.fn();
jest.mock('../../../src/bard/remoteWhisperTranscribe', () => ({
    transcribeWithRemoteWhisper: (...args: unknown[]) => transcribeWithRemoteWhisper(...args),
}));

const archiveRef = {
    key: 'batch-results/guild-1/session-1/batches_abc.json.gz',
    sha256: 'a'.repeat(64),
    sizeBytes: 123,
    savedAt: 123,
};
const saveBatchResultArchive = jest.fn().mockResolvedValue(archiveRef);
const loadBatchResultArchive = jest.fn();
const deleteBatchResultArchive = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../src/services/batchResultArchive', () => ({
    saveBatchResultArchive: (...args: unknown[]) => saveBatchResultArchive(...args),
    loadBatchResultArchive: (...args: unknown[]) => loadBatchResultArchive(...args),
    deleteBatchResultArchive: (...args: unknown[]) => deleteBatchResultArchive(...args),
}));

const logAIRequestWithCost = jest.fn();
jest.mock('../../../src/monitor', () => ({
    monitor: { logAIRequestWithCost: (...args: unknown[]) => logAIRequestWithCost(...args) },
}));

jest.mock('../../../src/i18n', () => ({
    aiLanguageName: () => 'Italian',
    getCampaignLocale: () => 'it',
    whisperLanguage: () => 'it',
}));

// Only the ffmpeg call is faked; the threshold that reads its numbers is the real one.
const probeAudioLevels = jest.fn().mockResolvedValue(null);
jest.mock('../../../src/services/audioConvert', () => ({
    ...jest.requireActual('../../../src/services/audioConvert'),
    probeAudioLevels: (...args: unknown[]) => probeAudioLevels(...args),
    probeVoiceNet: async () => null,
}));

import { runBatchTranscription, batchVerbosity, BATCH_VERBOSITY_ALARM } from '../../../src/services/sessionBatchTranscription';

const batch = {
    provider: 'gemini' as const,
    model: 'gemini-3.7-flash',
    creds: { scope: { guildId: 'guild-1', campaignId: 1 } } as any,
};
const dailyQuota = new Error(JSON.stringify({ error: {
    code: 429, message: 'You exceeded your current quota',
    details: [
        { violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] },
        { retryDelay: '59s' },
    ],
} }));

function recording(filename: string, status: string, errorLog: string | null = null) {
    return {
        session_id: 'session-1', filename, filepath: `/tmp/${filename}`,
        user_id: 'user-1', status, error_log: errorLog,
    } as any;
}

beforeEach(() => {
    jest.clearAllMocks();
    getBatchTranscriptionJob.mockReturnValue(null);
    getBatchSubmitIntent.mockReturnValue(null);
    findBatchByDisplayName.mockResolvedValue(null);
    probeAudioLevels.mockResolvedValue(null);
    transcribeWithGemini.mockReset();
    resolveRemoteMachine.mockReturnValue(null);
    transcribeWithRemoteWhisper.mockReset();
    saveBatchResultArchive.mockClear().mockResolvedValue(archiveRef);
    loadBatchResultArchive.mockReset();
    deleteBatchResultArchive.mockClear().mockResolvedValue(undefined);
});

describe('submitting', () => {
    it('keeps a rate-limited batch submission queued until the daily reset', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-09-23T06:30:00Z'));
        try {
            submitBatch.mockRejectedValue(dailyQuota);
            const data: any = { sessionId: 'session-1', guildId: 'guild-1' };
            const j = { data, updateData: jest.fn(async (next: any) => Object.assign(data, next)),
                moveToDelayed: jest.fn().mockResolvedValue(undefined) };

            await expect(runBatchTranscription(j as any, 'token', 'session-1', batch,
                [recording('a.flac', 'SECURED')])).rejects.toThrow('bullmq:movedToDelayed');

            expect(j.moveToDelayed).toHaveBeenCalledWith(Date.parse('2026-09-23T07:00:05Z'), 'token');
            expect(setBatchTranscriptionJob).not.toHaveBeenCalled();
            expect(setBatchSubmitIntent).toHaveBeenCalledWith('session-1', expect.objectContaining({
                keys: ['a.flac'],
            }));
            expect(updateRecordingStatus).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });

    it('reports a zero batch quota as unavailable instead of waiting for a reset', async () => {
        submitBatch.mockRejectedValue(new Error(JSON.stringify({ error: {
            code: 429, message: 'Quota exceeded for quota metric: batch, limit: 0',
            details: [{ violations: [{ quotaId: 'BatchRequestsPerDay-FreeTier', quotaValue: '0' }] }],
        } })));
        const data: any = { sessionId: 'session-1', guildId: 'guild-1' };
        const j = { data, updateData: jest.fn(), moveToDelayed: jest.fn() };

        await expect(runBatchTranscription(j as any, 'token', 'session-1', batch,
            [recording('a.flac', 'SECURED')]))
            .rejects.toThrow('GEMINI_BATCH_UNAVAILABLE');

        expect(j.moveToDelayed).not.toHaveBeenCalled();
        expect(updateRecordingStatus).not.toHaveBeenCalled();
        expect(flagCredential).not.toHaveBeenCalled();
    });

    it('submits every PENDING/SECURED file, marks them QUEUED, and parks', async () => {
        submitBatch.mockResolvedValue({
            batchJobName: 'batches/abc', keys: ['a.flac'], uploadedFileNames: ['files/a'], failedKeys: [],
        });
        const data: any = { sessionId: 'session-1', guildId: 'guild-1' };
        const j = {
            data,
            updateData: jest.fn(async (next: any) => { Object.assign(data, next); }),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        };

        await expect(
            runBatchTranscription(j as any, 'token', 'session-1', batch, [recording('a.flac', 'SECURED')]),
        ).rejects.toThrow('bullmq:movedToDelayed');

        expect(submitBatch).toHaveBeenCalledWith(
            batch.creds, [{ key: 'a.flac', filePath: '/tmp/a.flac' }], 'gemini-3.7-flash', 'Italian', 'session-1', expect.stringMatching(/^lestapenna-session-1-/),
        );
        expect(updateRecordingStatus).toHaveBeenCalledWith('a.flac', 'QUEUED', null, 'batch:submitted:batches/abc');
        expect(setBatchTranscriptionJob).toHaveBeenCalledWith('session-1', expect.objectContaining({
            provider: 'gemini', jobName: 'batches/abc', model: 'gemini-3.7-flash', fileCount: 1,
        }));
        expect(data.batchJobName).toBe('batches/abc');
        expect(j.moveToDelayed).toHaveBeenCalled();
    });

    it('keeps a failed upload in the batch cohort for a later point retry', async () => {
        submitBatch.mockResolvedValue({
            batchJobName: 'batches/abc', keys: ['a.flac'], uploadedFileNames: ['files/a'], failedKeys: ['b.flac'],
        });
        const j = { data: { sessionId: 'session-1' }, updateData: jest.fn(), moveToDelayed: jest.fn().mockResolvedValue(undefined) };

        await expect(runBatchTranscription(
            j as any, 'token', 'session-1', batch,
            [recording('a.flac', 'SECURED'), recording('b.flac', 'SECURED')],
        )).rejects.toThrow('bullmq:movedToDelayed');

        expect(updateRecordingStatus).toHaveBeenCalledWith(
            'b.flac', 'QUEUED', null, 'batch:submitted:batches/abc',
        );
        expect(setBatchTranscriptionJob).toHaveBeenCalledWith('session-1', expect.objectContaining({
            keys: ['a.flac'], failedUploadKeys: ['b.flac'], uploadedFileNames: ['files/a'],
        }));
    });

    it('never submits a fragment with nothing audible in it', async () => {
        // This path talks to Gemini without going through scriba, so it carries its own copy of the
        // gate — otherwise silent audio would reach a model through the back door and come back
        // with an invented sentence.
        probeAudioLevels.mockImplementation(async (filePath: string) =>
            filePath === '/tmp/silent.flac'
                ? { durationSec: 3.4, speechSec: 0, maxDb: -57.4 }
                : { durationSec: 12, speechSec: 6, maxDb: -4 },
        );
        submitBatch.mockResolvedValue({
            batchJobName: 'batches/abc', keys: ['a.flac'], uploadedFileNames: ['files/a'], failedKeys: [],
        });
        const j = { data: { sessionId: 'session-1' }, updateData: jest.fn(), moveToDelayed: jest.fn().mockResolvedValue(undefined) };

        await expect(runBatchTranscription(
            j as any, 'token', 'session-1', batch,
            [recording('silent.flac', 'SECURED'), recording('a.flac', 'SECURED')],
        )).rejects.toThrow('bullmq:movedToDelayed');

        expect(submitBatch).toHaveBeenCalledWith(
            batch.creds, [{ key: 'a.flac', filePath: '/tmp/a.flac' }], 'gemini-3.7-flash', 'Italian', 'session-1', expect.stringMatching(/^lestapenna-session-1-/),
        );
        expect(updateRecordingStatus).toHaveBeenCalledWith('silent.flac', 'SKIPPED', null, 'Audio senza parlato udibile');
    });

    it('does nothing this tick when nothing is left to submit (e.g. already TRANSCRIBED)', async () => {
        const j = { data: { sessionId: 'session-1' }, updateData: jest.fn(), moveToDelayed: jest.fn() };

        await expect(
            runBatchTranscription(j as any, 'token', 'session-1', batch, [recording('a.flac', 'TRANSCRIBED')]),
        ).resolves.toBeUndefined();

        expect(submitBatch).not.toHaveBeenCalled();
        expect(j.moveToDelayed).not.toHaveBeenCalled();
    });

    it('resumes polling from the SQLite mirror instead of resubmitting after a Redis loss', async () => {
        getBatchTranscriptionJob.mockReturnValue({
            provider: 'gemini', jobName: 'batches/mirrored', submittedAt: 111, model: 'gemini-3.7-flash', fileCount: 1,
        });
        const data: any = { sessionId: 'session-1' };
        const j = {
            data,
            updateData: jest.fn(async (next: any) => { Object.assign(data, next); }),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        };

        await expect(
            runBatchTranscription(j as any, 'token', 'session-1', batch, [recording('a.flac', 'QUEUED', 'batch:submitted:batches/mirrored')]),
        ).rejects.toThrow('bullmq:movedToDelayed');

        expect(submitBatch).not.toHaveBeenCalled();
        expect(data.batchJobName).toBe('batches/mirrored');
    });

    it('keeps an accepted batch intact when polling hits the daily cap', async () => {
        pollBatch.mockRejectedValue(dailyQuota);
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => Object.assign(data, next)),
            moveToDelayed: jest.fn().mockResolvedValue(undefined) };

        await expect(runBatchTranscription(j as any, 'token', 'session-1', batch,
            [recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc')]))
            .rejects.toThrow('bullmq:movedToDelayed');

        expect(submitBatch).not.toHaveBeenCalled();
        expect(data.batchJobName).toBe('batches/abc');
        expect(j.moveToDelayed).toHaveBeenCalled();
        expect(updateRecordingStatus).not.toHaveBeenCalled();
    });
});

describe('polling an outstanding batch', () => {
    it('parks again while the job is still pending/running', async () => {
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_RUNNING });
        const j = {
            data: { sessionId: 'session-1', batchJobName: 'batches/abc' },
            updateData: jest.fn(),
            moveToDelayed: jest.fn().mockResolvedValue(undefined),
        };

        await expect(runBatchTranscription(
            j as any, 'token', 'session-1', batch, [recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc')],
        )).rejects.toThrow('bullmq:movedToDelayed');

        expect(setBatchTranscriptionJob).not.toHaveBeenCalled();
    });

    it('archives first, point-retries failed entries, finalizes all files, and cleans up', async () => {
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_SUCCEEDED, dest: {} });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: true, result: { segments: [{ start: 0, end: 1, text: 'hi' }], usage: { input: 10, output: 5 } } }],
            ['b.flac', { ok: false, error: 'boom' }],
        ]));
        transcribeWithGemini.mockResolvedValue({
            segments: [{ start: 0, end: 2, text: 'recovered' }],
            usage: { input: 7, output: 3 },
        });
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc', batchUploadedFiles: ['files/a', 'files/b'] };
        const j = { data, updateData: jest.fn(async (next: any) => { Object.assign(data, next); }), moveToDelayed: jest.fn() };

        await runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc'),
            recording('b.flac', 'QUEUED', 'batch:submitted:batches/abc'),
        ]);

        expect(finalizeTranscription).toHaveBeenCalledWith({
            sessionId: 'session-1', fileName: 'a.flac', campaignId: 1, userId: 'user-1',
            segments: [{ start: 0, end: 1, text: 'hi' }],
        });
        expect(finalizeTranscription).toHaveBeenCalledWith({
            sessionId: 'session-1', fileName: 'b.flac', campaignId: 1, userId: 'user-1',
            segments: [{ start: 0, end: 2, text: 'recovered' }],
        });
        expect(updateRecordingStatus).not.toHaveBeenCalledWith(
            'b.flac', 'ERROR', expect.anything(), expect.anything(),
        );
        expect(saveBatchResultArchive).toHaveBeenCalledTimes(2);
        expect(saveBatchResultArchive.mock.invocationCallOrder[0])
            .toBeLessThan(parseBatchResults.mock.invocationCallOrder[0]);
        expect(logAIRequestWithCost).toHaveBeenCalledWith(
            expect.any(String), 'gemini', 'gemini-3.7-flash', 10, 5, 0, 0, false, 0.5,
        );
        expect(logAIRequestWithCost).toHaveBeenCalledWith(
            expect.any(String), 'gemini', 'gemini-3.7-flash', 7, 3, 0, 0, false,
        );
        expect(cleanupBatch).toHaveBeenCalledWith(batch.creds, {
            batchJobName: 'batches/abc', uploadedFileNames: ['files/a', 'files/b'],
        });
        expect(setBatchTranscriptionJob).toHaveBeenCalledWith('session-1', null);
        expect(deleteBatchResultArchive).toHaveBeenCalledWith(archiveRef, 'session-1');
        expect(data.batchJobName).toBeUndefined();
        expect(j.moveToDelayed).not.toHaveBeenCalled();
    });

    it('marks every outstanding recording ERROR when the batch expires', async () => {
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_EXPIRED });
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => { Object.assign(data, next); }), moveToDelayed: jest.fn() };

        await expect(runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc'),
        ])).rejects.toThrow('JOB_STATE_EXPIRED');

        expect(updateRecordingStatus).toHaveBeenCalledWith(
            'a.flac', 'ERROR', null, expect.stringContaining('JOB_STATE_EXPIRED'),
        );
        expect(setBatchTranscriptionJob).toHaveBeenCalledWith('session-1', null);
        expect(cleanupBatch).toHaveBeenCalled();
        expect(finalizeTranscription).not.toHaveBeenCalled();
    });

    /**
     * What a redeploy leaves behind, and what it must not cost.
     *
     * Boot recovery pulls an in-flight fragment back to PENDING and clears the
     * note that said which batch it belonged to. Matching on that note alone,
     * the pass saw nothing outstanding: it finalized no file, deleted the
     * archive it had just read, and left the next pass to submit the whole
     * session to Gemini again — paying a second time for transcriptions the
     * table already owned. The batch's own key list survives the restart, so
     * that is what decides.
     */
    /**
     * Google has charged for the batch either way. Remembering «already logged»
     * after a call that recorded nothing — which is what the monitor does with
     * no session open — hides that charge from the table's ledger forever,
     * because no later pass would try again.
     */
    it('does not remember logging a cost the monitor refused to take', async () => {
        logAIRequestWithCost.mockReturnValue(false);
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_SUCCEEDED, dest: {} });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: true, result: { segments: [{ start: 0, end: 1, text: 'hi' }], usage: { input: 10, output: 5 } } }],
        ]));
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => { Object.assign(data, next); }), moveToDelayed: jest.fn() };

        await runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc'),
        ]);

        const marked = setBatchTranscriptionJob.mock.calls
            .map(call => call[1])
            .filter(value => value && (value as any).batchUsageLogged);
        expect(marked).toEqual([]);
    });

    it('consumes a paid batch whose fragments lost their marker in a restart', async () => {
        getBatchTranscriptionJob.mockReturnValue({
            provider: 'gemini', jobName: 'batches/abc', submittedAt: 111,
            model: 'gemini-3.7-flash', fileCount: 1, keys: ['a.flac'],
        });
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_SUCCEEDED, dest: {} });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: true, result: { segments: [{ start: 0, end: 1, text: 'hi' }], usage: { input: 10, output: 5 } } }],
        ]));
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => { Object.assign(data, next); }), moveToDelayed: jest.fn() };

        // SECURED with no note: exactly what the recovery leaves.
        await runBatchTranscription(j as any, 'token', 'session-1', batch, [recording('a.flac', 'SECURED')]);

        expect(submitBatch).not.toHaveBeenCalled();
        expect(finalizeTranscription).toHaveBeenCalledWith(expect.objectContaining({
            fileName: 'a.flac', segments: [{ start: 0, end: 1, text: 'hi' }],
        }));
    });

    it('marks the unrecovered fragment ERROR and finalizes the rest of the batch', async () => {
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_SUCCEEDED, dest: {} });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: true, result: { segments: [{ start: 0, end: 1, text: 'hi' }], usage: { input: 10, output: 5 } } }],
            ['b.flac', { ok: false, error: 'Risposta Gemini senza contenuto testuale' }],
        ]));
        transcribeWithGemini.mockRejectedValue(new Error('missing text'));
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc', batchUploadedFiles: ['files/a', 'files/b'] };
        const j = { data, updateData: jest.fn(async (next: any) => { Object.assign(data, next); }), moveToDelayed: jest.fn() };

        await runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc'),
            recording('b.flac', 'QUEUED', 'batch:submitted:batches/abc'),
        ]);

        expect(updateRecordingStatus).toHaveBeenCalledWith(
            'b.flac', 'ERROR', null, expect.stringContaining('GEMINI_BATCH_UNRECOVERED_RESULT'),
        );
        expect(finalizeTranscription).toHaveBeenCalledWith({
            sessionId: 'session-1', fileName: 'a.flac', campaignId: 1, userId: 'user-1',
            segments: [{ start: 0, end: 1, text: 'hi' }],
        });
        expect(finalizeTranscription).toHaveBeenCalledTimes(1);
        expect(cleanupBatch).toHaveBeenCalled();
        expect(setBatchTranscriptionJob).toHaveBeenCalledWith('session-1', null);
    });

    it('parks pointwise recovery on a daily quota instead of exhausting retries or abandoning audio', async () => {
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_SUCCEEDED, dest: {} });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: false, error: 'Risposta Gemini senza contenuto testuale' }],
        ]));
        transcribeWithGemini.mockRejectedValue(dailyQuota);
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => Object.assign(data, next)),
            moveToDelayed: jest.fn().mockResolvedValue(undefined) };

        await expect(runBatchTranscription(j as any, 'token', 'session-1', batch,
            [recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc')]))
            .rejects.toThrow('bullmq:movedToDelayed');

        expect(transcribeWithGemini).toHaveBeenCalledTimes(1);
        expect(transcribeWithRemoteWhisper).not.toHaveBeenCalled();
        expect(updateRecordingStatus).not.toHaveBeenCalledWith('a.flac', 'ERROR', expect.anything(), expect.anything());
        expect(cleanupBatch).not.toHaveBeenCalled();
        expect(setBatchTranscriptionJob).not.toHaveBeenCalledWith('session-1', null);
    });

    it('keeps the archive and blocks the session when every point retry fails', async () => {
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_SUCCEEDED, dest: {} });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: false, error: 'Risposta Gemini senza contenuto testuale' }],
        ]));
        transcribeWithGemini.mockRejectedValue(new Error('missing text'));
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc', batchUploadedFiles: ['files/a'] };
        const j = { data, updateData: jest.fn(async (next: any) => { Object.assign(data, next); }), moveToDelayed: jest.fn() };

        await expect(runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc'),
        ])).rejects.toThrow('GEMINI_BATCH_POINT_RETRY_FAILED');

        expect(transcribeWithGemini).toHaveBeenCalledTimes(3);
        // Blocked for a replay after a fix: that replay must be free to retry it.
        expect(saveBatchResultArchive.mock.calls[saveBatchResultArchive.mock.calls.length - 1][2].retryFailures).toBeUndefined();
        expect(updateRecordingStatus).not.toHaveBeenCalled();
        expect(cleanupBatch).not.toHaveBeenCalled();
        expect(setBatchTranscriptionJob).not.toHaveBeenCalledWith('session-1', null);
        expect(finalizeTranscription).not.toHaveBeenCalled();
    });

    it('fails a large voiced batch when every valid transcript is empty', async () => {
        const files = Array.from({ length: 10 }, (_, i) => recording(
            `${i}.flac`, 'QUEUED', 'batch:submitted:batches/abc',
        ));
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_SUCCEEDED, dest: {} });
        parseBatchResults.mockReturnValue(new Map(files.map(file => [
            file.filename,
            { ok: true, result: { segments: [], usage: { input: 10, output: 1 } } },
        ])));
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => { Object.assign(data, next); }), moveToDelayed: jest.fn() };

        await expect(runBatchTranscription(j as any, 'token', 'session-1', batch, files))
            .rejects.toThrow('tutte le 10 trascrizioni sono vuote');

        expect(updateRecordingStatus).not.toHaveBeenCalled();
        expect(logAIRequestWithCost).toHaveBeenCalledWith(
            expect.any(String), 'gemini', 'gemini-3.7-flash', 100, 10, 0, 0, false, 0.5,
        );
        expect(finalizeTranscription).not.toHaveBeenCalled();
        expect(cleanupBatch).not.toHaveBeenCalled();
        expect(deleteBatchResultArchive).not.toHaveBeenCalled();
    });

    it('uses the already-online remote PC only after all Gemini point retries fail', async () => {
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_SUCCEEDED, dest: {} });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: false, error: 'missing text' }],
        ]));
        transcribeWithGemini.mockRejectedValue(new Error('missing text'));
        resolveRemoteMachine.mockReturnValue({ url: 'https://pc.test' });
        transcribeWithRemoteWhisper.mockResolvedValue({
            segments: [{ start: 0, end: 1, text: 'dal pc' }],
            usage: { input: 0, output: 0 },
        });
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => Object.assign(data, next)), moveToDelayed: jest.fn() };

        await runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc'),
        ]);

        expect(transcribeWithGemini).toHaveBeenCalledTimes(3);
        expect(transcribeWithRemoteWhisper).toHaveBeenCalledTimes(1);
        expect(finalizeTranscription).toHaveBeenCalledWith(expect.objectContaining({
            fileName: 'a.flac', segments: [{ start: 0, end: 1, text: 'dal pc' }],
        }));
        expect(saveBatchResultArchive).toHaveBeenCalledTimes(2);
    });

    it('replays persisted retry output without polling or paying for it again', async () => {
        const archivedJob = { state: JobState.JOB_STATE_SUCCEEDED, dest: {} } as any;
        getBatchTranscriptionJob.mockReturnValue({
            provider: 'gemini', jobName: 'batches/abc', submittedAt: 1,
            model: 'gemini-3.7-flash', fileCount: 1, keys: ['a.flac'],
            failedUploadKeys: [], uploadedFileNames: ['files/a'], resultArchive: archiveRef,
            batchUsageLogged: true,
        });
        loadBatchResultArchive.mockResolvedValue({
            schemaVersion: 1,
            batchJobName: 'batches/abc',
            capturedAt: 1,
            batchJob: archivedJob,
            retryResults: {
                'a.flac': {
                    source: 'remote',
                    result: { segments: [{ start: 0, end: 1, text: 'salvato' }], usage: { input: 0, output: 0 } },
                },
            },
        });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: false, error: 'missing text' }],
        ]));
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => Object.assign(data, next)), moveToDelayed: jest.fn() };

        await runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc'),
        ]);

        expect(pollBatch).not.toHaveBeenCalled();
        expect(transcribeWithGemini).not.toHaveBeenCalled();
        expect(transcribeWithRemoteWhisper).not.toHaveBeenCalled();
        expect(finalizeTranscription).toHaveBeenCalledWith(expect.objectContaining({
            fileName: 'a.flac', segments: [{ start: 0, end: 1, text: 'salvato' }],
        }));
    });

    it('does not pay again for a point retry that already failed before a restart', async () => {
        getBatchTranscriptionJob.mockReturnValue({
            provider: 'gemini', jobName: 'batches/abc', submittedAt: 1,
            model: 'gemini-3.7-flash', fileCount: 2, keys: ['a.flac', 'b.flac'],
            failedUploadKeys: [], uploadedFileNames: [], resultArchive: archiveRef,
            batchUsageLogged: true,
        });
        loadBatchResultArchive.mockResolvedValue({
            schemaVersion: 1, batchJobName: 'batches/abc', capturedAt: 1,
            batchJob: { state: JobState.JOB_STATE_SUCCEEDED, dest: {} },
            retryResults: {},
            retryFailures: { 'b.flac': 'missing text' },
        });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: true, result: { segments: [{ start: 0, end: 1, text: 'hi' }], usage: { input: 1, output: 1 } } }],
            ['b.flac', { ok: false, error: 'missing text' }],
        ]));
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => Object.assign(data, next)), moveToDelayed: jest.fn() };

        await runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc'),
            recording('b.flac', 'QUEUED', 'batch:submitted:batches/abc'),
        ]);

        expect(transcribeWithGemini).not.toHaveBeenCalled();
        expect(transcribeWithRemoteWhisper).not.toHaveBeenCalled();
        expect(updateRecordingStatus).toHaveBeenCalledWith(
            'b.flac', 'ERROR', null, expect.stringContaining('GEMINI_BATCH_UNRECOVERED_RESULT'),
        );
    });

    it('point-retries a fragment whose upload failed, not only the ones Google answered', async () => {
        getBatchTranscriptionJob.mockReturnValue({
            provider: 'gemini', jobName: 'batches/abc', submittedAt: 1,
            model: 'gemini-3.7-flash', fileCount: 1, keys: ['a.flac'], failedUploadKeys: ['b.flac'],
        });
        pollBatch.mockResolvedValue({ state: JobState.JOB_STATE_SUCCEEDED, dest: {} });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: true, result: { segments: [{ start: 0, end: 1, text: 'hi' }], usage: { input: 1, output: 1 } } }],
        ]));
        transcribeWithGemini.mockResolvedValue({ segments: [{ start: 0, end: 1, text: 'retry' }], usage: { input: 1, output: 1 } });
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => Object.assign(data, next)), moveToDelayed: jest.fn() };

        await runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc'),
            recording('b.flac', 'QUEUED', 'batch:submitted:batches/abc'),
        ]);

        expect(transcribeWithGemini).toHaveBeenCalledTimes(1);
        expect(finalizeTranscription).toHaveBeenCalledWith(expect.objectContaining({
            fileName: 'b.flac', segments: [{ start: 0, end: 1, text: 'retry' }],
        }));
    });

    it('rebuilds an adopted batch\'s cohort from the keys its responses carry', async () => {
        getBatchTranscriptionJob.mockReturnValue({
            provider: 'gemini', jobName: 'batches/abc', submittedAt: 1, model: 'gemini-3.7-flash',
            fileCount: 2, keys: ['a.flac', 'b.flac'], failedUploadKeys: [], uploadedFileNames: [],
            keysFromResponses: true,
        });
        // b.flac never made it into the batch: only a.flac answered.
        pollBatch.mockResolvedValue({
            state: JobState.JOB_STATE_SUCCEEDED,
            dest: { inlinedResponses: [{ metadata: { key: 'a.flac' }, response: {} }] },
        });
        parseBatchResults.mockReturnValue(new Map([
            ['a.flac', { ok: true, result: { segments: [{ start: 0, end: 1, text: 'hi' }], usage: { input: 1, output: 1 } } }],
        ]));
        transcribeWithGemini.mockResolvedValue({ segments: [{ start: 0, end: 1, text: 'retry' }], usage: { input: 1, output: 1 } });
        const data: any = { sessionId: 'session-1', batchJobName: 'batches/abc' };
        const j = { data, updateData: jest.fn(async (next: any) => Object.assign(data, next)), moveToDelayed: jest.fn() };

        await runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'QUEUED', 'batch:submitted:batches/abc'),
            recording('b.flac', 'QUEUED', 'batch:submitted:batches/abc'),
        ]);

        expect(parseBatchResults).toHaveBeenCalledWith(expect.anything(), ['a.flac'], 'session-1');
        expect(transcribeWithGemini).toHaveBeenCalledTimes(1);
        expect(finalizeTranscription).toHaveBeenCalledTimes(2);
    });
});

describe('a batch created just before a crash', () => {
    const intent = { displayName: 'lestapenna-session-1-5', keys: ['a.flac', 'b.flac'], model: 'gemini-3.7-flash', submittedAt: 5 };

    it('states its idempotency key before creating the batch, and drops it once the mirror holds it', async () => {
        const order: string[] = [];
        setBatchSubmitIntent.mockImplementation((_s: string, value: unknown) => order.push(value ? 'intent' : 'cleared'));
        submitBatch.mockImplementation(async () => {
            order.push('create');
            return { batchJobName: 'batches/abc', keys: ['a.flac'], uploadedFileNames: ['files/a'], failedKeys: [] };
        });
        const j = { data: { sessionId: 'session-1' }, updateData: jest.fn(), moveToDelayed: jest.fn().mockResolvedValue(undefined) };

        await expect(runBatchTranscription(j as any, 'token', 'session-1', batch, [recording('a.flac', 'SECURED')]))
            .rejects.toThrow('bullmq:movedToDelayed');

        expect(order).toEqual(['intent', 'create', 'cleared']);
        const displayName = setBatchSubmitIntent.mock.calls[0][1].displayName;
        expect(submitBatch.mock.calls[0][5]).toBe(displayName);
    });

    it('adopts the batch Google did create instead of buying the session again', async () => {
        getBatchSubmitIntent.mockReturnValue(intent);
        findBatchByDisplayName.mockResolvedValue('batches/zzz');
        const j = { data: { sessionId: 'session-1' }, updateData: jest.fn(), moveToDelayed: jest.fn().mockResolvedValue(undefined) };

        await expect(runBatchTranscription(j as any, 'token', 'session-1', batch, [
            recording('a.flac', 'SECURED'), recording('b.flac', 'SECURED'),
        ])).rejects.toThrow('bullmq:movedToDelayed');

        expect(submitBatch).not.toHaveBeenCalled();
        expect(setBatchTranscriptionJob).toHaveBeenCalledWith('session-1', expect.objectContaining({
            jobName: 'batches/zzz', keys: ['a.flac', 'b.flac'], keysFromResponses: true,
        }));
        expect(updateRecordingStatus).toHaveBeenCalledWith('b.flac', 'QUEUED', null, 'batch:submitted:batches/zzz');
        expect(setBatchSubmitIntent).toHaveBeenCalledWith('session-1', null);
    });

    it('submits normally when Google never created it', async () => {
        getBatchSubmitIntent.mockReturnValue(intent);
        submitBatch.mockResolvedValue({ batchJobName: 'batches/new', keys: ['a.flac'], uploadedFileNames: [], failedKeys: [] });
        const j = { data: { sessionId: 'session-1' }, updateData: jest.fn(), moveToDelayed: jest.fn().mockResolvedValue(undefined) };

        await expect(runBatchTranscription(j as any, 'token', 'session-1', batch, [recording('a.flac', 'SECURED')]))
            .rejects.toThrow('bullmq:movedToDelayed');

        expect(submitBatch).toHaveBeenCalledTimes(1);
    });
});

describe('batch verbosity', () => {
    it('separates the calm sessions from the ones that invented (ml-study, 17-10-2026)', () => {
        // Sessions 21 and 24 as logged in ai_usage_log: 547k→109k and 452k→356k tokens.
        expect(batchVerbosity(546_785, 109_127)!).toBeLessThan(BATCH_VERBOSITY_ALARM);
        expect(batchVerbosity(452_508, 356_355)!).toBeGreaterThan(BATCH_VERBOSITY_ALARM);
        expect(batchVerbosity(0, 10)).toBeNull();
    });
});
