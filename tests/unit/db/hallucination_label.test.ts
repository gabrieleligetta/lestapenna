import { config } from '../../../src/config';
import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';

const label = (filename: string) => db.prepare('SELECT * FROM hallucination_label WHERE filename = ?').get(filename) as any;

describe("the reader's verdict on a fragment is kept as a label", () => {
    beforeAll(() => {
        initDatabase();
        db.prepare("INSERT INTO sessions (session_id, guild_id) VALUES ('sess-1', 'study')").run();
    });

    beforeEach(() => {
        config.discord.studyGuildIds = ['study'];
        db.prepare('DELETE FROM recordings').run();
        db.prepare('DELETE FROM recording_tombstone').run();
        db.prepare('DELETE FROM hallucination_label').run();
        recordingRepository.addRecording('sess-1', 'frag.ogg', '/tmp/frag.ogg', 'u1', 1000);
        db.prepare('UPDATE recordings SET transcription_text = ?, audio_probe = ? WHERE filename = ?')
            .run('[{"start":0,"end":1,"text":"Ciao, sono Aldric."}]', '{"durationSec":2,"speechSec":0.41}', 'frag.ogg');
        recordingRepository.markHallucinationSuspect('frag.ogg', 'impossible_density');
    });

    it('a deleted suspect is a hallucination, with its words, sound and the rule that doubted it', () => {
        recordingRepository.deleteRecording('frag.ogg');

        expect(label('frag.ogg')).toMatchObject({
            session_id: 'sess-1', flagged_reason: 'impossible_density', verdict: 1,
            transcription_text: '[{"start":0,"end":1,"text":"Ciao, sono Aldric."}]',
            audio_probe: '{"durationSec":2,"speechSec":0.41}',
        });
    });

    it('a cleared mark is a real line, and the row no longer looks doubted', () => {
        recordingRepository.clearHallucinationMark('frag.ogg');

        expect(label('frag.ogg')).toMatchObject({ flagged_reason: 'impossible_density', verdict: 0 });
        expect(recordingRepository.getRecording('frag.ogg')?.hallucination_reason).toBeNull();
    });

    it('cleared then deleted: the last verdict wins and the rule it answered stays', () => {
        recordingRepository.clearHallucinationMark('frag.ogg');
        recordingRepository.deleteRecording('frag.ogg');

        expect(label('frag.ogg')).toMatchObject({ flagged_reason: 'impossible_density', verdict: 1 });
    });

    it('a line nobody doubted can be declared real, and the transcript says so', () => {
        recordingRepository.markHallucinationSuspect('frag.ogg', null);
        db.prepare("UPDATE recordings SET status = 'PROCESSED' WHERE filename = ?").run('frag.ogg');
        expect(recordingRepository.getSessionTranscript('sess-1')[0].verified).toBe(false);

        recordingRepository.clearHallucinationMark('frag.ogg');

        expect(label('frag.ogg')).toMatchObject({ flagged_reason: null, verdict: 0 });
        expect(recordingRepository.getSessionTranscript('sess-1')[0].verified).toBe(true);
    });

    it('a correction keeps the engine\'s words as «corrected», and clearing the badge after does not undo it', () => {
        db.prepare("UPDATE recordings SET status = 'PROCESSED' WHERE filename = ?").run('frag.ogg');
        expect(recordingRepository.saveManualTranscription('frag.ogg', 'Tre.')).toBe(true);
        recordingRepository.clearHallucinationMark('frag.ogg');

        expect(label('frag.ogg')).toMatchObject({
            flagged_reason: 'impossible_density', verdict: 2,
            transcription_text: '[{"start":0,"end":1,"text":"Ciao, sono Aldric."}]',
        });
        expect(recordingRepository.getRecording('frag.ogg')?.transcription_text).toBe('Tre.');
    });

    it('writing words for a hole is not a verdict on anything', () => {
        db.prepare("UPDATE recordings SET status = 'ERROR', transcription_text = NULL WHERE filename = ?").run('frag.ogg');
        recordingRepository.saveManualTranscription('frag.ogg', 'Tre.');
        expect(label('frag.ogg')).toBeUndefined();
    });

    it('the suspect bin leaves the grey zone alone: it is there to be listened to', () => {
        recordingRepository.addRecording('sess-1', 'grey.ogg', '/tmp/grey.ogg', 'u1', 2000);
        recordingRepository.markHallucinationSuspect('grey.ogg', 'uncertain_density');
        recordingRepository.addRecording('sess-1', 'sample.ogg', '/tmp/sample.ogg', 'u1', 3000);
        recordingRepository.markHallucinationSuspect('sample.ogg', 'random_sample');
        // Misheard is not invented: the words are to be corrected, the line kept (30-11-2026).
        recordingRepository.addRecording('sess-1', 'misheard.ogg', '/tmp/misheard.ogg', 'u1', 4000);
        recordingRepository.markHallucinationSuspect('misheard.ogg', 'words_disputed');
        recordingRepository.addRecording('sess-1', 'silent.ogg', '/tmp/silent.ogg', 'u1', 5000);
        recordingRepository.markHallucinationSuspect('silent.ogg', 'no_voice_heard');

        expect(recordingRepository.getSuspectRecordings('sess-1').map(r => r.filename)).toEqual(['frag.ogg', 'silent.ogg']);
    });

    describe('a fragment a rule discarded after the engine wrote words', () => {
        const engine = '[{"start":0,"end":1,"text":"Grazie per la visione."}]';
        beforeEach(() => {
            recordingRepository.markHallucinationSuspect('frag.ogg', 'skipped_sample');
            db.prepare("UPDATE recordings SET status = 'SKIPPED', error_log = 'Tutte allucinazioni', transcription_text = NULL, raw_transcription_text = ? WHERE filename = ?")
                .run(engine, 'frag.ogg');
        });

        it('is listed for the reader, with the engine words', () => {
            const listed = recordingRepository.getSessionLostFragments('sess-1');
            expect(listed).toEqual([expect.objectContaining({ filename: 'frag.ogg', status: 'SKIPPED', raw_transcription_text: engine })]);
        });

        it('binned: a hallucination, labelled with the engine words, its status and why it was discarded', () => {
            recordingRepository.deleteRecording('frag.ogg');
            expect(label('frag.ogg')).toMatchObject({
                verdict: 1, flagged_reason: 'skipped_sample', raw_text: engine, status: 'SKIPPED', skip_reason: 'Tutte allucinazioni',
            });
        });

        it('heard as real: restored into the transcript, and the rule\'s mistake is on record', () => {
            expect(recordingRepository.restoreSkipped('frag.ogg', 'Kanuii')).toBe(true);
            const row = recordingRepository.getRecording('frag.ogg')!;
            expect(row).toMatchObject({ status: 'PROCESSED', transcription_text: engine, hallucination_reason: null, character_name_snapshot: 'Kanuii' });
            expect(label('frag.ogg')).toMatchObject({ verdict: 0, status: 'SKIPPED', skip_reason: 'Tutte allucinazioni' });
        });

        it('cannot be restored without words to restore', () => {
            db.prepare('UPDATE recordings SET raw_transcription_text = NULL WHERE filename = ?').run('frag.ogg');
            expect(recordingRepository.restoreSkipped('frag.ogg', null)).toBe(false);
            expect(recordingRepository.getSessionLostFragments('sess-1')).toEqual([]);
        });

        it('written over: a corrected verdict that keeps the engine words', () => {
            recordingRepository.saveManualTranscription('frag.ogg', 'Grazie a voi.');
            expect(label('frag.ogg')).toMatchObject({ verdict: 2, raw_text: engine, status: 'SKIPPED' });
        });
    });

    it('a «real» given by mistake is withdrawn: the doubt comes back and the label goes', () => {
        recordingRepository.clearHallucinationMark('frag.ogg');
        expect(recordingRepository.undoVerdict('frag.ogg')).toBe(true);
        expect(recordingRepository.getRecording('frag.ogg')?.hallucination_reason).toBe('impossible_density');
        expect(label('frag.ogg')).toBeUndefined();
        expect(recordingRepository.undoVerdict('frag.ogg')).toBe(false);
    });

    it('undoing the restore of a discarded fragment discards it again', () => {
        db.prepare("UPDATE recordings SET status = 'SKIPPED', error_log = 'Tutte allucinazioni', raw_transcription_text = ? WHERE filename = ?")
            .run('[{"start":0,"end":1,"text":"Ciao."}]', 'frag.ogg');
        recordingRepository.restoreSkipped('frag.ogg', null);
        recordingRepository.undoVerdict('frag.ogg');
        expect(recordingRepository.getRecording('frag.ogg')).toMatchObject({ status: 'SKIPPED', error_log: 'Tutte allucinazioni', transcription_text: null });
    });

    it('outside the study a verdict works the same but keeps no words', () => {
        config.discord.studyGuildIds = [];
        recordingRepository.clearHallucinationMark('frag.ogg');
        expect(label('frag.ogg')).toMatchObject({ verdict: 0, transcription_text: null, raw_text: null });
        expect(recordingRepository.undoVerdict('frag.ogg')).toBe(true);
        recordingRepository.clearHallucinationMark('frag.ogg');
        recordingRepository.deleteRecording('frag.ogg');
        expect(label('frag.ogg')).toBeUndefined();
    });

    it('the pipeline raising a mark is not a verdict', () => {
        expect(label('frag.ogg')).toBeUndefined();
    });
});
