import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const resolveTranscription = jest.fn();
const resolveRemoteMachine = jest.fn();
jest.mock('../../../src/bard/ai/transcription', () => ({
    ...jest.requireActual('../../../src/bard/ai/transcription'),
    resolveTranscription: (...args: unknown[]) => resolveTranscription(...args),
    resolveRemoteMachine: (...args: unknown[]) => resolveRemoteMachine(...args),
}));
const transcribeWithGemini = jest.fn();
jest.mock('../../../src/bard/geminiNativeTranscribe', () => ({
    transcribeWithGemini: (...args: unknown[]) => transcribeWithGemini(...args),
}));
const transcribeWithRemoteWhisper = jest.fn();
jest.mock('../../../src/bard/remoteWhisperTranscribe', () => ({
    transcribeWithRemoteWhisper: (...args: unknown[]) => transcribeWithRemoteWhisper(...args),
}));
const ensureTableMachineAwake = jest.fn();
jest.mock('../../../src/services/wake/machine', () => ({
    ensureTableMachineAwake: (...args: unknown[]) => ensureTableMachineAwake(...args),
}));
jest.mock('../../../src/services/audioConvert', () => ({
    ...jest.requireActual('../../../src/services/audioConvert'),
    withCleanedAudio: (file: string, work: (file: string) => unknown) => work(file),
}));
jest.mock('../../../src/bard/ai/scope', () => ({
    runWithSessionScope: (sessionId: string, work: () => unknown) => {
        const { runWithAiScope } = require('../../../src/bard/ai/ambientScope');
        return runWithAiScope({ guildId: 'guild-1', sessionId }, work);
    },
}));
const finalizeTranscription = jest.fn();
jest.mock('../../../src/workers/shared', () => ({
    ...jest.requireActual('../../../src/workers/shared'),
    finalizeTranscription: (...args: unknown[]) => finalizeTranscription(...args),
}));
jest.mock('../../../src/monitor', () => ({
    monitor: { logAIRequestWithCost: jest.fn() },
}));

import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { wipeDatabase } from '../../../src/db/maintenance';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';
import { ResourceDependencyBlockedError } from '../../../src/services/resourceProtection';
import { scribaProcessor } from '../../../src/workers/scriba';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-recovery-'));
const audioPath = path.join(directory, 'speaker.ogg');
const words = [{ start: 0, end: 1, text: 'Ciao' }];
const batch = { engine: 'batch', batch: { model: 'gemini-test', creds: { scope: { guildId: 'guild-1' } } } };
const remote = { url: 'https://companion.test' };

function job() {
    return { data: {
        sessionId: 'session-1', fileName: 'speaker.ogg', filePath: audioPath,
        userId: 'speaker', transcriptRecovery: true,
    }, attemptsMade: 0, opts: { attempts: 1 }, timestamp: Date.now(),
    updateData: jest.fn(), moveToDelayed: jest.fn().mockResolvedValue(undefined) } as any;
}

beforeEach(() => {
    initDatabase();
    wipeDatabase();
    jest.clearAllMocks();
    fs.writeFileSync(audioPath, Buffer.alloc(4096, 1));
    db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status,
        transcription_text, transcript_recovery_state)
        VALUES ('session-1', 'speaker.ogg', ?, 'speaker', 1, 'TRANSCRIBED', '{broken', 'needed')`).run(audioPath);
    resolveTranscription.mockReturnValue(batch);
    resolveRemoteMachine.mockReturnValue(remote);
    finalizeTranscription.mockImplementation(async ({ fileName, segments }) => {
        recordingRepository.updateRecordingStatus(fileName, 'TRANSCRIBED', JSON.stringify(segments));
        return { status: 'transcribed' };
    });
});

afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

it('tries the selected batch engine pointwise twice, then uses the companion once', async () => {
    transcribeWithGemini.mockRejectedValue(new Error('bad provider output'));
    transcribeWithRemoteWhisper.mockResolvedValue({ segments: words, usage: { input: 0, output: 0 } });

    await expect(scribaProcessor(job())).resolves.toEqual({ status: 'retry_pending' });
    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({
        status: 'TRANSCRIBED', transcript_recovery_attempts: 1, transcript_recovery_state: 'needed',
    });
    await expect(scribaProcessor(job())).resolves.toEqual({ status: 'transcribed' });

    expect(transcribeWithGemini).toHaveBeenCalledTimes(2);
    expect(transcribeWithRemoteWhisper).toHaveBeenCalledTimes(1);
    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({
        transcript_recovery_attempts: 2, transcript_recovery_state: null,
        transcription_text: JSON.stringify(words),
    });
});

it('stops at a visible hole when neither primary retries nor the companion succeeds', async () => {
    transcribeWithGemini.mockRejectedValue(new Error('bad provider output'));
    transcribeWithRemoteWhisper.mockRejectedValue(new Error('offline and cannot wake'));

    await expect(scribaProcessor(job())).resolves.toEqual({ status: 'retry_pending' });
    await expect(scribaProcessor(job())).resolves.toEqual({ status: 'failed', reason: 'recovery_exhausted' });
    await expect(scribaProcessor(job())).resolves.toEqual({ status: 'already_done' });

    expect(transcribeWithGemini).toHaveBeenCalledTimes(2);
    expect(transcribeWithRemoteWhisper).toHaveBeenCalledTimes(1);
    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({
        status: 'ERROR', transcript_recovery_attempts: 2, transcript_recovery_state: 'exhausted',
    });
});

it('does not try a third time on the companion when it is already the primary engine', async () => {
    resolveTranscription.mockReturnValue({ engine: 'remote', remote });
    ensureTableMachineAwake.mockResolvedValue({
        awake: false, reason: 'MACHINE_OFFLINE_NO_WOL', detail: 'offline',
    });

    await expect(scribaProcessor(job())).resolves.toEqual({ status: 'retry_pending' });
    await expect(scribaProcessor(job())).resolves.toEqual({ status: 'failed', reason: 'recovery_exhausted' });

    expect(ensureTableMachineAwake).toHaveBeenCalledTimes(2);
    expect(transcribeWithRemoteWhisper).not.toHaveBeenCalled();
    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({
        status: 'ERROR', transcript_recovery_attempts: 2, transcript_recovery_state: 'exhausted',
    });
});

it('waits for a blocked primary resource without spending the recovery budget', async () => {
    resolveTranscription.mockImplementation(() => {
        throw new ResourceDependencyBlockedError('guild-1', 'gemini');
    });

    await expect(scribaProcessor(job())).resolves.toEqual({ status: 'retry_pending' });

    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({
        status: 'TRANSCRIBED', transcript_recovery_attempts: 0, transcript_recovery_state: 'needed',
    });
    expect(transcribeWithGemini).not.toHaveBeenCalled();
    expect(transcribeWithRemoteWhisper).not.toHaveBeenCalled();
});

it('delays a daily Gemini cap without spending either corrupt-text recovery attempt', async () => {
    transcribeWithGemini.mockRejectedValue(new Error(JSON.stringify({ error: {
        code: 429, message: 'You exceeded your current quota',
        details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] },
            { retryDelay: '59s' }],
    } })));
    const queued = job();

    await expect(scribaProcessor(queued, 'token')).rejects.toThrow('bullmq:movedToDelayed');

    expect(queued.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
    expect(queued.moveToDelayed.mock.calls[0][0]).toBeGreaterThan(Date.now() + 60 * 60_000);
    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({
        status: 'TRANSCRIBED', transcript_recovery_attempts: 0, transcript_recovery_state: 'needed',
    });
    expect(transcribeWithRemoteWhisper).not.toHaveBeenCalled();
});

it('keeps an ordinary cloud audio job queued until the daily Gemini reset', async () => {
    db.prepare(`UPDATE recordings SET status = 'SECURED', transcription_text = NULL,
        transcript_recovery_state = NULL WHERE filename = 'speaker.ogg'`).run();
    resolveTranscription.mockReturnValue({ engine: 'cloud', cloud: {
        provider: 'gemini', model: 'gemini-test', creds: { scope: { guildId: 'guild-1' } },
    } });
    transcribeWithGemini.mockRejectedValue(new Error(JSON.stringify({ error: {
        code: 429, message: 'You exceeded your current quota',
        details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] },
            { retryDelay: '59s' }],
    } })));
    const queued = job();
    queued.data.transcriptRecovery = false;

    await expect(scribaProcessor(queued, 'token')).rejects.toThrow('bullmq:movedToDelayed');

    expect(queued.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({ status: 'QUEUED' });
    expect(queued.moveToDelayed.mock.calls[0][0]).toBeGreaterThan(Date.now() + 60 * 60_000);
});

it('keeps the recovery budget when the worker restarts before the second attempt', async () => {
    recordingRepository.claimTranscriptRecoveryAttempt('speaker.ogg');
    recordingRepository.updateRecordingStatus('speaker.ogg', 'PROCESSING');
    recordingRepository.resetUnfinishedRecordings('session-1');
    transcribeWithGemini.mockResolvedValue({ segments: words, usage: { input: 1, output: 1 } });

    await expect(scribaProcessor(job())).resolves.toEqual({ status: 'transcribed' });

    expect(recordingRepository.getRecording('speaker.ogg')?.transcript_recovery_attempts).toBe(2);
    expect(transcribeWithGemini).toHaveBeenCalledTimes(1);
});

it('does not pay again after a person transcribes the fragment by hand', async () => {
    recordingRepository.saveManualTranscription('speaker.ogg', 'Le parole vere.');

    await expect(scribaProcessor(job())).resolves.toEqual({ status: 'already_done' });
    expect(transcribeWithGemini).not.toHaveBeenCalled();
    expect(transcribeWithRemoteWhisper).not.toHaveBeenCalled();
});
