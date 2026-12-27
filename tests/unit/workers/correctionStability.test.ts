const correctTranscription = jest.fn();
jest.mock('../../../src/bard', () => ({
    correctTranscription: (...args: unknown[]) => correctTranscription(...args),
}));
jest.mock('../../../src/bard/ai/scope', () => ({
    runWithSessionScope: (_sessionId: string, work: () => unknown) => work(),
}));
jest.mock('../../../src/workers/shared', () => ({
    ...jest.requireActual('../../../src/workers/shared'),
    resolveRecordingContext: () => ({ finalMacro: null, finalMicro: null, frozenCharName: null }),
}));
jest.mock('../../../src/monitor', () => ({
    monitor: { logJobProcessed: jest.fn(), logJobFailed: jest.fn() },
}));
jest.mock('../../../src/services/SessionPhaseManager', () => ({
    sessionPhaseManager: { getPhase: () => ({ phase: 'CORRECTING' }), setPhase: jest.fn() },
}));

import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { wipeDatabase } from '../../../src/db/maintenance';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';
import { correctionProcessor } from '../../../src/workers/correction';

function job() {
    return {
        data: {
            sessionId: 'session-1', fileName: 'speaker.ogg', campaignId: null, userId: 'speaker',
            segments: [{ start: 0, end: 1, text: 'Ciao' }],
        },
        opts: { attempts: 3 }, attemptsMade: 0, timestamp: Date.now(),
    } as any;
}

beforeEach(() => {
    initDatabase();
    wipeDatabase();
    jest.clearAllMocks();
    db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, transcription_text)
        VALUES ('session-1', 'speaker.ogg', '/tmp/speaker.ogg', 'speaker', 1, 'TRANSCRIBED', ?)`)
        .run('[{"start":0,"end":1,"text":"Ciao"}]');
});

it('keeps the paid transcript recoverable while a correction retry is pending', async () => {
    correctTranscription.mockRejectedValue(new Error('temporary correction failure'));

    await expect(correctionProcessor(job())).rejects.toThrow('temporary correction failure');

    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({
        status: 'TRANSCRIBED', transcription_text: '[{"start":0,"end":1,"text":"Ciao"}]',
    });
});

it('does not overwrite a manual edit made while correction is running', async () => {
    let finish!: (value: unknown) => void;
    correctTranscription.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const running = correctionProcessor(job());
    await Promise.resolve();
    recordingRepository.saveManualTranscription('speaker.ogg', 'Le parole vere.');
    finish({ segments: [{ start: 0, end: 1, text: 'Testo AI' }] });

    await expect(running).resolves.toEqual({ status: 'already_done' });
    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({
        status: 'PROCESSED', transcription_text: 'Le parole vere.', is_manual: 1,
    });
});

it('skips the paid correction if the fragment was already completed manually', async () => {
    recordingRepository.saveManualTranscription('speaker.ogg', 'Le parole vere.');

    await expect(correctionProcessor(job())).resolves.toEqual({ status: 'already_done' });
    expect(correctTranscription).not.toHaveBeenCalled();
});

it('marks a fragment silent when cleaning removes every segment', async () => {
    correctTranscription.mockResolvedValue({ segments: [] });

    await expect(correctionProcessor(job())).resolves.toEqual({ status: 'skipped' });
    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({ status: 'SKIPPED' });
});

it('rejects malformed correction output without replacing the saved transcript', async () => {
    correctTranscription.mockResolvedValue({ segments: [{ start: 2, end: 1, text: 'bad' }] });

    await expect(correctionProcessor(job())).rejects.toThrow('CORRECTION_OUTPUT_INVALID');
    expect(recordingRepository.getRecording('speaker.ogg')).toMatchObject({
        status: 'TRANSCRIBED', transcription_text: '[{"start":0,"end":1,"text":"Ciao"}]',
    });
});
