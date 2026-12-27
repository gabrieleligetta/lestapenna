import { AudioLevels, hasNoVoice, isBelowSpeechFloor, isImpossiblyDense } from '../../../src/services/audioConvert';

/**
 * Thresholds for what may reach a transcription engine, checked against real production numbers.
 *
 * Every value below was measured on fragments of session ac0b7ff3 with a single ffmpeg pass
 * (volumedetect + silencedetect); the "invented" rows are lines no one at the table ever said.
 */
const levels = (durationSec: number, speechSec: number, maxDb: number): AudioLevels => ({
    durationSec,
    speechSec,
    maxDb,
});

describe('Audio content gate', () => {
    afterEach(() => {
        delete process.env.TRANSCRIBE_MIN_PEAK_DB;
        delete process.env.TRANSCRIBE_MAX_CHARS_PER_SEC;
    });

    describe('silence floor', () => {
        it('rejects the fragments that held nothing audible', () => {
            // "Buonasera", "D'accordo? Questo...", "Questa pianta ha perso molte foglie...",
            // "Ma le abitudini alimentari...": all invented over inaudible audio.
            expect(isBelowSpeechFloor(levels(3.4, 0.1, -57.4))).toBe(true);
            expect(isBelowSpeechFloor(levels(5.3, 0.0, -47.8))).toBe(true);
            expect(isBelowSpeechFloor(levels(32.0, 0.0, -53.9))).toBe(true);
            expect(isBelowSpeechFloor(levels(0.2, 0.0, -91))).toBe(true);
        });

        it('keeps real speech, including the quietest authentic fragment measured', () => {
            expect(isBelowSpeechFloor(levels(0.4, 0.4, -18.7))).toBe(false);
            expect(isBelowSpeechFloor(levels(114.5, 67.8, -3.7))).toBe(false);
            // Kanuii's always-open microphone: three minutes, loud throughout, real speech inside.
            expect(isBelowSpeechFloor(levels(180.0, 41.5, -2))).toBe(false);
        });

        it('transcribes when the probe itself failed', () => {
            expect(isBelowSpeechFloor(null)).toBe(false);
        });

        it('honours the env override', () => {
            process.env.TRANSCRIBE_MIN_PEAK_DB = '-60';
            expect(isBelowSpeechFloor(levels(3.4, 0.1, -57.4))).toBe(false);
        });
    });

    describe('no human voice', () => {
        it('rejects sound with no voice in it, however loud and however long the text', () => {
            // Measured: six of ten hand-flagged inventions came from fragments with exactly zero
            // voiced frames — including 405 characters of a cooking show and 363 of corporate prose.
            expect(hasNoVoice({ voicedSec: 0 })).toBe(true);
        });

        it('keeps every authentic fragment, down to a 0.16-second "Ok."', () => {
            // The counter-test: these are the measurements of short lines the user confirmed real.
            expect(hasNoVoice({ voicedSec: 0.16 })).toBe(false); // "Ok."
            expect(hasNoVoice({ voicedSec: 0.22 })).toBe(false); // "Aha."
            expect(hasNoVoice({ voicedSec: 0.51 })).toBe(false); // "Filosofia."
            // Even a single voiced frame is a voice, and the density rule judges the rest: nothing
            // real in the sample fell below this line, so the rule stays where it cannot cut speech.
            expect(hasNoVoice({ voicedSec: 0.03 })).toBe(false);
        });

        it('transcribes when the probe itself failed', () => {
            expect(hasNoVoice(null)).toBe(false);
        });

        it('keeps a fragment the voice network heard someone in, even with zero voiced frames', () => {
            // Session 29: zero voiced frames, network up to 0.97 — real lines, thrown away.
            expect(hasNoVoice({ voicedSec: 0 }, 0.97)).toBe(false);
            expect(hasNoVoice({ voicedSec: 0 }, 0.5)).toBe(false);
            // Both agree there is nobody: still skipped. No network score: the old rule.
            expect(hasNoVoice({ voicedSec: 0 }, 0.3)).toBe(true);
            expect(hasNoVoice({ voicedSec: 0 }, null)).toBe(true);
        });
    });

    describe('impossible density', () => {
        it('rejects more text than the audible seconds could carry', () => {
            // 63 characters over 0.7s of audio inside a ten-second fragment: plausible against the
            // file (5.9 c/s), impossible against the audio (85.7 c/s). This is why the denominator
            // is speech, not duration.
            expect(isImpossiblyDense('Il ponte non regge tutti insieme. Passiamo uno alla volta, piano.', levels(10.7, 0.7, -2))).toBe(true);
            expect(isImpossiblyDense("Senti, ma cosa c'è?", levels(0.4, 0.4, -6.3))).toBe(true);
            expect(isImpossiblyDense('x'.repeat(197), levels(0.4, 0.4, -6.2))).toBe(true);
            expect(isImpossiblyDense('x'.repeat(185), levels(18.5, 5.4, -2))).toBe(true);
        });

        it('keeps authentic speech, including the densest one measured', () => {
            // 324 characters over 16.6s = 19.5 c/s, the fastest real talker in the sample.
            expect(isImpossiblyDense('x'.repeat(324), levels(47.7, 16.6, -9.5))).toBe(false);
            expect(isImpossiblyDense('x'.repeat(1077), levels(114.5, 67.8, -3.7))).toBe(false);
            expect(isImpossiblyDense('Ok.', levels(0.8, 0.4, -7.9))).toBe(false);
        });

        it('does not judge what it cannot measure', () => {
            expect(isImpossiblyDense('x'.repeat(500), null)).toBe(false);
            expect(isImpossiblyDense('   ', levels(0.4, 0.4, -6))).toBe(false);
            expect(isImpossiblyDense('anything', levels(0, 0, -6))).toBe(false);
        });

        it('falls back to the whole duration when nothing was flagged as speech', () => {
            // silencedetect only reports stretches of at least 0.4s, so a very short fragment can
            // come back with speechSec 0 while still holding audible sound.
            expect(isImpossiblyDense('x'.repeat(138), levels(0.5, 0, -16.4))).toBe(true);
        });

        it('honours the env override', () => {
            process.env.TRANSCRIBE_MAX_CHARS_PER_SEC = '200';
            expect(isImpossiblyDense("Senti, ma cosa c'è?", levels(0.4, 0.4, -6.3))).toBe(false);
        });
    });
});
