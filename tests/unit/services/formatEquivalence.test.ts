/**
 * The same audio must get the same answer, whichever container it arrived in.
 *
 * The capture can now write FLAC or Ogg Opus, and the whole point of the switch is
 * that nothing downstream should care. But "should not care" is what every one of
 * the five silent breakers assumed too — a byte threshold tuned on FLAC, a
 * predicate matching one extension — and none of them raised anything. This is
 * the property those fixes were for, asserted directly rather than through them.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    hasNoVoice,
    isBelowSpeechFloor,
    probeAudioLevels,
    probeVoicing,
} from '../../../src/services/audioConvert';
import { MIN_USEFUL_SEGMENT_BYTES } from '../../../src/services/segmentSink';
import { runFfmpeg } from '../../../src/utils/ffmpeg';

const stamp = Date.now();
const flacPath = path.join(os.tmpdir(), `equiv-${stamp}.flac`);
const oggPath = path.join(os.tmpdir(), `equiv-${stamp}.ogg`);

beforeAll(async () => {
    // A tone at speaking pitch: loud enough to pass the level gate and periodic
    // enough to pass the voicing one, which is what a real utterance does.
    await runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=200:duration=3:sample_rate=48000',
        '-af', 'volume=0.5', '-c:a', 'flac', '-ar', '48000', '-ac', '1', flacPath, '-y',
    ], { label: 'equiv flac' });
    // The same samples, in the container the capture writes now.
    await runFfmpeg([
        '-i', flacPath, '-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg', oggPath, '-y',
    ], { label: 'equiv ogg' });
}, 30_000);

afterAll(() => {
    for (const file of [flacPath, oggPath]) {
        try { fs.unlinkSync(file); } catch { /* già sparito */ }
    }
});

describe('a segment reaching the gates', () => {
    it('is measured the same whether it is FLAC or Ogg Opus', async () => {
        const [flac, ogg] = await Promise.all([probeAudioLevels(flacPath), probeAudioLevels(oggPath)]);

        expect(flac).not.toBeNull();
        expect(ogg).not.toBeNull();
        expect(ogg!.durationSec).toBeCloseTo(flac!.durationSec, 1);
        expect(ogg!.speechSec).toBeCloseTo(flac!.speechSec, 1);
        // Opus is lossy, so the peak moves a little; a decibel of tolerance is the
        // difference between "the same audio" and "the same bytes".
        expect(Math.abs(ogg!.maxDb - flac!.maxDb)).toBeLessThan(1);
    }, 30_000);

    it('is judged the same by both gates', async () => {
        const [flacLevels, oggLevels] = await Promise.all([probeAudioLevels(flacPath), probeAudioLevels(oggPath)]);
        const [flacVoice, oggVoice] = await Promise.all([probeVoicing(flacPath), probeVoicing(oggPath)]);

        expect(isBelowSpeechFloor(oggLevels)).toBe(isBelowSpeechFloor(flacLevels));
        expect(hasNoVoice(oggVoice)).toBe(hasNoVoice(flacVoice));
        // And it is kept, not skipped: a test where both answers are "throw it away"
        // would pass while proving nothing.
        expect(isBelowSpeechFloor(oggLevels)).toBe(false);
        expect(hasNoVoice(oggVoice)).toBe(false);
    }, 30_000);

    it('survives the size gate in the format that compresses hardest', () => {
        // Three seconds of speech. Under the old 5.000-byte threshold the Opus
        // version of a much shorter utterance would have been thrown away as "too
        // small" while the FLAC one was transcribed.
        const oggBytes = fs.statSync(oggPath).size;
        const flacBytes = fs.statSync(flacPath).size;

        expect(oggBytes).toBeLessThan(flacBytes);
        expect(oggBytes).toBeGreaterThan(MIN_USEFUL_SEGMENT_BYTES);
    });
});
