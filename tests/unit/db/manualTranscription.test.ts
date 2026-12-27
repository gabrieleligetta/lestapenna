/**
 * The hole a reader is asked to close by hand, from the failure that opens it
 * to the promise that what they typed survives the next re-transcription.
 */

const getAudioProbe = jest.fn().mockReturnValue(null);
const markHallucinationSuspect = jest.fn();

import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { wipeDatabase } from '../../../src/db/maintenance';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';

function seed(filename: string, status: string, errorLog: string | null = null) {
    db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, error_log, character_name_snapshot)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('session-1', filename, `/tmp/${filename}`, 'user-1', 1_000, status, errorLog, 'Alia');
}

beforeEach(() => {
    initDatabase();
    wipeDatabase();
    jest.clearAllMocks();
    getAudioProbe.mockReturnValue(null);
});

describe('daily transcription wait', () => {
    it('survives a status read and disappears when processing resumes', () => {
        seed('waiting.ogg', 'QUEUED');
        seed('other.ogg', 'PROCESSED');
        const retryAt = Date.now() + 60_000;

        recordingRepository.setDailyTranscriptionRetryAt('waiting.ogg', retryAt);
        recordingRepository.setDailyTranscriptionRetryAt('other.ogg', retryAt + 10_000);
        expect(recordingRepository.nextDailyTranscriptionRetryAt('session-1')).toBe(retryAt);
        expect(recordingRepository.nextDailyTranscriptionRetryAt('session-1', retryAt)).toBeNull();

        recordingRepository.updateRecordingStatus('waiting.ogg', 'PROCESSING');
        expect(recordingRepository.nextDailyTranscriptionRetryAt('session-1')).toBeNull();
    });
});

describe('lost fragments', () => {
    it('offers the fragments no engine could read, with the reason and who was speaking', () => {
        seed('lost.ogg', 'ERROR', 'GEMINI_BATCH_UNRECOVERED_RESULT: lost.ogg');

        const lost = recordingRepository.getSessionLostFragments('session-1');

        expect(lost).toEqual([expect.objectContaining({
            filename: 'lost.ogg',
            character_name_snapshot: 'Alia',
            error_log: 'GEMINI_BATCH_UNRECOVERED_RESULT: lost.ogg',
        })]);
    });

    it('leaves out what the voice filter decided, which is a verdict and not a hole', () => {
        seed('silence.ogg', 'SKIPPED', 'Audio senza voce umana');
        seed('spoken.ogg', 'PROCESSED');

        expect(recordingRepository.getSessionLostFragments('session-1')).toEqual([]);
    });

    it('stamps who was speaking on a hole, and never over a name already there', () => {
        seed('nameless.ogg', 'ERROR', 'x');
        db.prepare("UPDATE recordings SET character_name_snapshot = NULL WHERE filename = 'nameless.ogg'").run();
        seed('named.ogg', 'ERROR', 'x');
        for (const file of ['nameless.ogg', 'named.ogg']) {
            recordingRepository.saveManualTranscription(file, 'Parole.', null, { name: 'Dungeon Master', characterId: null });
        }
        expect(recordingRepository.getRecording('nameless.ogg')!.character_name_snapshot).toBe('Dungeon Master');
        expect(recordingRepository.getRecording('named.ogg')!.character_name_snapshot).toBe('Alia');
    });

    it('closes the hole as a transcription like any other, and marks it manual', () => {
        seed('lost.ogg', 'ERROR', 'GEMINI_BATCH_UNRECOVERED_RESULT: lost.ogg');

        expect(recordingRepository.saveManualTranscription('lost.ogg', 'Aspetta. Senti anche tu?')).toBe(true);

        const row = recordingRepository.getRecording('lost.ogg')!;
        expect(row).toMatchObject({
            status: 'PROCESSED',
            transcription_text: 'Aspetta. Senti anche tu?',
            is_manual: 1,
            error_log: null,
        });
        // It is a transcript line now, so everything that reads the session reads it.
        expect(recordingRepository.getSessionTranscript('session-1')).toEqual([
            expect.objectContaining({ transcription_text: 'Aspetta. Senti anche tu?' }),
        ]);
        // And it is no longer a hole.
        expect(recordingRepository.getSessionLostFragments('session-1')).toEqual([]);
    });

    it('keeps a manual edit through late automatic status and raw-text writes', () => {
        seed('late.ogg', 'TRANSCRIBED');
        recordingRepository.saveManualTranscription('late.ogg', 'Le parole corrette.');

        recordingRepository.updateRecordingStatus('late.ogg', 'PROCESSED', '[{"text":"AI"}]');
        recordingRepository.updateRecordingStatus('late.ogg', 'ERROR', null, 'late failure');
        recordingRepository.saveRawTranscription('late.ogg', '[{"text":"AI"}]');

        expect(recordingRepository.getRecording('late.ogg')).toMatchObject({
            status: 'PROCESSED', transcription_text: 'Le parole corrette.',
            raw_transcription_text: null, error_log: null, is_manual: 1,
        });
    });
});

describe('correcting one phrase of a fragment', () => {
    const segments = JSON.stringify([
        { start: 0.5, end: 1.2, text: 'la porta si apre' },
        { start: 2.0, end: 3.4, text: 'brancola nel vuoto assoluto' },
        { start: 4.0, end: 4.6, text: 'e poi silenzio' },
    ]);

    function seedSpoken() {
        db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, transcription_text, hallucination_reason)
            VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?, ?)`)
            .run('session-1', 'spoken.ogg', '/tmp/spoken.ogg', 'user-1', 1_000, segments, 'densità impossibile');
    }

    it('rewrites only the phrase that starts there, and leaves the others alone', () => {
        seedSpoken();

        recordingRepository.saveManualTranscription('spoken.ogg', 'brancola nel buio', 2.0);

        const stored = JSON.parse(recordingRepository.getRecording('spoken.ogg')!.transcription_text!);
        expect(stored).toEqual([
            { start: 0.5, end: 1.2, text: 'la porta si apre' },
            { start: 2.0, end: 3.4, text: 'brancola nel buio' },
            { start: 4.0, end: 4.6, text: 'e poi silenzio' },
        ]);
    });

    it('keeps the doubt, because settling it is a separate decision', () => {
        seedSpoken();

        recordingRepository.saveManualTranscription('spoken.ogg', 'brancola nel buio', 2.0);

        expect(recordingRepository.getRecording('spoken.ogg')).toMatchObject({
            hallucination_reason: 'densità impossibile',
            is_manual: 1,
        });
    });

    it('replaces the whole fragment when no phrase is named, which is the hole case', () => {
        seedSpoken();

        recordingRepository.saveManualTranscription('spoken.ogg', 'tutto daccapo');

        expect(recordingRepository.getRecording('spoken.ogg')!.transcription_text).toBe('tutto daccapo');
    });

    it('refuses rather than flatten the fragment when the phrase is not there', () => {
        seedSpoken();

        expect(recordingRepository.saveManualTranscription('spoken.ogg', 'fuori tempo', 99)).toBe(false);

        const stored = JSON.parse(recordingRepository.getRecording('spoken.ogg')!.transcription_text!);
        expect(stored.map((s: any) => s.text)).toEqual([
            'la porta si apre', 'brancola nel vuoto assoluto', 'e poi silenzio',
        ]);
    });
});

describe('protection from a later re-transcription', () => {
    it('keeps what a person typed and throws the engine output away', async () => {
        jest.resetModules();
        jest.doMock('../../../src/db/repositories/RecordingRepository', () => ({
            recordingRepository: {
                getAudioProbe: (...args: unknown[]) => getAudioProbe(...args),
                markHallucinationSuspect: (...args: unknown[]) => markHallucinationSuspect(...args),
                getRecording: () => ({ is_manual: 1 }),
            },
        }));
        const updateRecordingStatus = jest.fn();
        jest.doMock('../../../src/db', () => ({
            updateRecordingStatus: (...args: unknown[]) => updateRecordingStatus(...args),
            saveRawTranscription: jest.fn(),
        }));
        jest.doMock('../../../src/services/queue', () => ({ correctionQueue: { add: jest.fn() } }));

        const { finalizeTranscription } = await import('../../../src/workers/shared');

        await expect(finalizeTranscription({
            sessionId: 'session-1',
            fileName: 'lost.ogg',
            campaignId: 1,
            userId: 'user-1',
            segments: [{ text: 'whatever the engine heard', start: 0, end: 1 }],
        } as never)).resolves.toEqual({ status: 'transcribed', reason: 'manual' });

        expect(updateRecordingStatus).not.toHaveBeenCalled();
    });
});
