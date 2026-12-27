/**
 * The one question three files were each answering on their own.
 *
 * `scriba` asked «is it `.flac`» to decide whether the audio still needs a
 * temporary upload; the janitor asked it to date a session; `backup` asked it to
 * decide what retention may delete. All three meant «is this a raw segment we
 * recorded» — and all three would have answered NO to an `.ogg`, each failing
 * differently and none of them raising anything:
 *
 *   - the wrong object gets signed and sent to the table's PC;
 *   - a session's age never advances, so retention silently stops working;
 *   - raw stems are never deleted at all.
 *
 * Three silent failures from one duplicated predicate is the reason it is now
 * written once.
 */

import { isRawSegmentKey, MIN_USEFUL_SEGMENT_BYTES } from '../../../src/services/segmentSink';

describe('isRawSegmentKey', () => {
    it('recognises every format the capture has ever written', () => {
        expect(isRawSegmentKey('recordings/g/s/123-1700000000.flac')).toBe(true);
        expect(isRawSegmentKey('recordings/g/s/123-1700000000.ogg')).toBe(true);
        // Sessions recorded before the FLAC switch, and the legacy raw PCM.
        expect(isRawSegmentKey('recordings/g/s/123-1700000000.mp3')).toBe(true);
        expect(isRawSegmentKey('recordings/g/s/123-1700000000.pcm')).toBe(true);
    });

    it('never mistakes the whole-session mix for a stem', () => {
        // The file this retention pass exists to KEEP. A blind `.mp3` match deletes
        // exactly the artifact everything else is built to preserve.
        expect(isRawSegmentKey('recordings/g/session_abc_master.mp3')).toBe(false);
        expect(isRawSegmentKey('recordings/g/session_abc_full.mp3')).toBe(false);
    });

    it('ignores everything that is not audio we recorded', () => {
        expect(isRawSegmentKey('transcripts/g/s/transcript_raw.txt')).toBe(false);
        expect(isRawSegmentKey('reports/000123.json')).toBe(false);
        expect(isRawSegmentKey('recordings/g/s/')).toBe(false);
    });

    it('does not care how the key was capitalised', () => {
        expect(isRawSegmentKey('recordings/g/s/123.OGG')).toBe(true);
        expect(isRawSegmentKey('recordings/g/session_abc_MASTER.mp3')).toBe(false);
    });
});

describe('MIN_USEFUL_SEGMENT_BYTES', () => {
    it('is small enough that half a second of Opus is not thrown away', () => {
        // It used to be 5.000, chosen when every segment was FLAC. Opus is roughly
        // ten times denser, so those same bytes are half a second of real speech —
        // the gate would have started skipping people mid-sentence and calling it
        // «file too small».
        const halfASecondOfOpus = (64_000 / 8) * 0.5; // ~4.000 bytes at Discord's bitrate
        expect(MIN_USEFUL_SEGMENT_BYTES).toBeLessThan(halfASecondOfOpus);
    });

    it('is still large enough to reject a file with nothing in it', () => {
        // An Ogg Opus stream with only its two header pages is 128 bytes.
        expect(MIN_USEFUL_SEGMENT_BYTES).toBeGreaterThan(128);
    });
});
