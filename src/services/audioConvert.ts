import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { runFfmpeg, runFfmpegBytes } from '../utils/ffmpeg';
import { RECORDING_AUDIO_FILTER } from './silenceInjector';
import { withAudioSlot } from './audioWorkSlot';

/** What one ffmpeg analysis pass can tell us about a fragment before anyone transcribes it. */
export interface AudioLevels {
    durationSec: number;
    /** Duration minus the stretches ffmpeg reported as silence. */
    speechSec: number;
    /** Peak level over the whole file, in dBFS. */
    maxDb: number;
}

/**
 * Below this peak there is nothing audible in the file at all.
 *
 * Measured on production fragments (session ac0b7ff3, 50+ files): every authentic transcription
 * came from audio peaking between -18.7 and -2 dB, while the fragments that produced only invented
 * sentences peaked at -47.8, -53.9, -57.4, -84.3 and -91 dB. Nothing was measured in between, so
 * the threshold sits in the empty band, well clear of real speech.
 */
const DEFAULT_MIN_PEAK_DB = -40;

/**
 * Above this many characters per second of speech, nobody could have said it.
 *
 * Same sample: real speech occupies a narrow band, 14.6 to 19.5 characters per second of audible
 * audio. Inventions sit at 34, 47, 85, 90, 145, 192, 469, 1375 — a model filling a void writes far
 * more text than the audio could ever carry.
 */
const DEFAULT_MAX_CHARS_PER_SEC = 25;

const envNumber = (name: string, fallback: number): number => {
    const parsed = parseFloat(process.env[name] || '');
    return Number.isFinite(parsed) ? parsed : fallback;
};

export const minPeakDb = (): number => envNumber('TRANSCRIBE_MIN_PEAK_DB', DEFAULT_MIN_PEAK_DB);
export const maxCharsPerSec = (): number => envNumber('TRANSCRIBE_MAX_CHARS_PER_SEC', DEFAULT_MAX_CHARS_PER_SEC);

/**
 * Measures a fragment's peak level and how much of it is not silence, in a single ffmpeg pass.
 *
 * Returns null when the measurement fails for any reason — and a null must always be read as
 * "transcribe it": a probe that breaks has to cost a wasted transcription, never a lost sentence.
 */
export async function probeAudioLevels(filePath: string): Promise<AudioLevels | null> {
    return withAudioSlot(async () => {
        try {
            const stderr = await runFfmpeg(
                ['-hide_banner', '-threads', '1', '-i', filePath, '-af', 'volumedetect,silencedetect=n=-30dB:d=0.4', '-f', 'null', '-'],
                { label: 'Audio probe', timeoutMs: 60_000 },
            );

            const peak = stderr.match(/max_volume: (-?[\d.]+) dB/);
            // The input header carries the real duration; the running `time=` is the fallback for a
            // stream that has no Duration line.
            const clock = stderr.match(/Duration: (\d+):(\d+):([\d.]+)/)
                ?? [...stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].pop();
            if (!peak || !clock) return null;

            const durationSec = Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
            const silenceSec = [...stderr.matchAll(/silence_duration: ([\d.]+)/g)]
                .reduce((sum, m) => sum + parseFloat(m[1]), 0);

            return {
                durationSec,
                speechSec: Math.max(0, durationSec - silenceSec),
                maxDb: parseFloat(peak[1]),
            };
        } catch {
            return null;
        }
    });
}

/** True when the fragment holds nothing audible, so no engine should ever be asked to hear words in it. */
export function isBelowSpeechFloor(levels: AudioLevels | null): boolean {
    return levels !== null && levels.maxDb < minPeakDb();
}

/**
 * True when the transcription is longer than the audio could physically carry.
 *
 * The denominator is the audible seconds, not the file's duration: a ten-second fragment holding
 * 0.7s of noise once produced a full 63-character sentence — plausible against the file (5.9 c/s),
 * impossible against the audio (85.7 c/s).
 */
export function isImpossiblyDense(text: string, levels: AudioLevels | null): boolean {
    if (!levels || !text.trim()) return false;
    const audible = levels.speechSec > 0 ? levels.speechSec : levels.durationSec;
    if (audible <= 0) return false;
    return text.trim().length / audible > maxCharsPerSec();
}

/**
 * Why a fragment's words are doubted, or null when nothing about the audio says so.
 *
 * Not a gate: nothing here deletes anything. The hard gates above already remove
 * what can be proven empty, and they are precise — on a measured session they took
 * 130 fragments out of 581 before any engine was paid, and touched nothing real.
 * What they cannot do is judge the audio underneath a fluent paragraph, and that
 * is the whole failure mode: handed near-silence, a model does not return nothing,
 * it returns a page about human resources or a tennis lesson. Only the person who
 * was in the room can tell that from a real line — so this hands them a shortlist.
 *
 * **Measured on one whole session (581 fragments, 451 kept), against seven lines a
 * human flagged by hand.** The three rules together mark 36 of the 430 that could
 * be measured — 8% — and contain every one of the five flagged ones; the other two
 * are files a bad transcode truncated, where the audible seconds are missing and
 * no denominator means anything. They overlap barely at all, because each sees a
 * different failure — which is why three cheap rules beat one clever one here.
 *
 * On real speech the density is tight: median 15 characters per audible second,
 * 90th percentile 23, 98th 87. **The threshold at 25 was then checked from both
 * sides by ear, on that session.** Above it, all 17 marks were inventions — the
 * monosyllables included, which is the part that has to be said out loud: «Oh.»,
 * «Per me è andata.» and «Bacio, a presto!» read like a table talking and were
 * not. A model filling a void does not only write paragraphs.
 *
 * Below it, the opposite. The 28 lines between 20 and 25 are the game itself —
 * «Tiro per colpire», «Mi serve una corda più lunga», «Ma non
 * abbiamo ancora esplorato il piano di sopra, ragazzi» — and only two are
 * invented. Lowering the threshold buys those two at the price of twenty-six
 * false alarms, so it stays where it is, and the two are the residual: a doubt
 * cheap enough to raise is still not free.
 *
 * The lesson for whoever tunes this next: read the fragments, do not read the
 * text. Judging these by style got the monosyllables wrong in both directions.
 *
 * Two honest limits. The sample is one evening and one table, measured on an Opus
 * re-encode rather than the original stems, so every threshold is an env knob — a
 * table whose microphones behave differently will want to turn them. And precision
 * is unknown: the 36 marks contain the 5, and how many of the others are also
 * invented is a question only listening answers — though reading them is
 * suggestive: a lip-balm advert, a tech-support call and a tennis serve at
 * 140 km/h are in there, and none of them happened at this table.
 */
export type HallucinationReason = 'no_audible_speech' | 'impossible_density' | 'unbroken_noise' | 'no_voice_heard' | 'uncertain_density';

/**
 * A line the rule did not doubt, picked at random to be listened to (17-10-2026).
 * The grey zone is chosen by the rule, so it cannot say how many hallucinations the
 * rule misses; only a random sample of the lines it passed can (the rule's recall).
 * One fragment in twenty, decided by the filename so a retry picks the same ones.
 */
export const RANDOM_SAMPLE = 'random_sample';
/**
 * The same one-in-twenty sample, drawn from fragments a rule threw away after the
 * engine wrote words («Tutte allucinazioni», impossible density, nothing left after
 * correction): they never reach the transcript, so only listening to a sample can
 * say whether the rules that discard are right.
 */
export const SKIPPED_SAMPLE = 'skipped_sample';
export const isRandomSample = (fileName: string): boolean =>
    createHash('sha1').update(fileName).digest()[0] < 13; // 13/256 ≈ 5%
/**
 * Every fragment under a few seconds the rules passed, raised to be listened to (18-10-2026).
 * In the random sample of sessions 19-24 a quarter of these were invented (7 of 28), against
 * one in twenty of the longer ones (5 of 98): short, ordinary lines («Sì, certo.») that neither
 * the density rule nor an anomaly score can tell from real ones. About 90 a session, four
 * minutes of audio. A census of the group, not a sample: its own reason keeps it apart from
 * the random sample, which comes first so it stays a draw of everything the rules passed.
 */
export const SHORT_FRAGMENT = 'short_fragment';
/**
 * A voice is surely there, and the table's Whisper wrote different words (30-11-2026, `secondOpinion.ts`).
 * Raised to be listened to and corrected, never deleted in bulk: misheard words are not an invention.
 * A weak signal on its own — one in six of these needed a correction in the judged sessions — so it
 * replaces the reason the line already had to be listened to, and adds no line to the review.
 */
export const WORDS_DISPUTED = 'words_disputed';
const SHORT_MAX_SEC = 5;
/** Why a fragment the rules passed should still be listened to, if it should. */
export const listenReason = (fileName: string, durationSec: number): string | null =>
    isRandomSample(fileName) ? RANDOM_SAMPLE : durationSec < SHORT_MAX_SEC ? SHORT_FRAGMENT : null;
/**
 * The grey zone, `uncertain_density`, raised for listening rather than for deleting (17-10-2026).
 *
 * A short sentence on under a second of voice, dense but not impossibly so: «Che cosa
 * c'è?» at 18 c/s over 0.7 s was invented, and «Sì.» or «Vabbè.» sit right next to it.
 * About 25 lines a session. The reader's verdict on them is the most useful label the
 * hallucination dataset can get (active learning); the suspect bin never deletes them.
 */
const UNCERTAIN_MIN_CHARS_PER_SEC = 15;
const UNCERTAIN_MAX_SPEECH_SEC = 1;

/** A fragment shorter than this cannot be judged by the shape of its silences. */
const UNBROKEN_MIN_SEC = 10;
/**
 * Below this many characters, quiet or noisy audio is not evidence of anything.
 *
 * The failure being hunted is a *fluent invention*: a model handed a void writes
 * a paragraph, never a monosyllable. Short text is what a real short reply looks
 * like, and one table's measurement shows exactly what leaving this out costs —
 * a player whose microphone stayed open on a constant sound had every «Mhm.» and
 * «Ah sì.» doubted — nine marks, and the rule was describing a microphone rather
 * than a hallucination. The density rule needs no such floor: 24 characters over
 * a tenth of an audible second is impossible whatever the words are, and the
 * arithmetic says so on its own.
 *
 * **Weaker evidence than the rest of this file, and it should be said.** That
 * seven of those nine were ordinary speech is a reading of the text, not a
 * listening — and the same reading called «Oh.» and «Bacio, a presto!» real when
 * the person who was in the room found both invented. If someone listens to a
 * fragment this floor is protecting and finds a hallucination, the floor is what
 * to question first.
 */
export const FLUENT_MIN_CHARS = 100;
/** Voice under this share of the duration, in a fragment with no silence at all. */
const UNBROKEN_MAX_VOICE_RATIO = 0.01;

export function hallucinationSuspicion(
    text: string,
    levels: AudioLevels | null,
    voice: VoiceProfile | null,
): HallucinationReason | null {
    if (!levels || !text.trim()) return null;
    const chars = text.trim().length;

    // Words over audio that silencedetect heard as silence from end to end. The
    // density rule below cannot see this one: with no audible second to divide by
    // it falls back to the file's duration, which is the most permissive
    // denominator there is — the strongest candidate judged by the weakest test.
    if (levels.speechSec === 0 && chars >= FLUENT_MIN_CHARS) return 'no_audible_speech';

    // Falls back to the file's duration only because it must divide by something;
    // a fragment with no audible second and enough text was already named above.
    // The same threshold the deletion uses, on purpose. A doubt raised wrongly costs
    // a badge the reader dismisses; one not raised costs a line nobody looks at
    // twice — «Ci vediamo alle due e mezza», a language-course sentence at 56
    // characters per audible second, sat between two thresholds and was neither
    // deleted nor doubted. What separates deleting from doubting is the length
    // below, never a second number.
    const audible = levels.speechSec > 0 ? levels.speechSec : levels.durationSec;
    if (audible > 0 && chars / audible > maxCharsPerSec()) return 'impossible_density';

    // A fragment with no silence anywhere is not a person talking — people breathe.
    // It is an open microphone on a constant sound, and if half a second of voice
    // never turns up in all of it, the words on top came from somewhere else.
    if (
        voice
        && chars >= FLUENT_MIN_CHARS
        && levels.durationSec > UNBROKEN_MIN_SEC
        && levels.speechSec >= levels.durationSec - 0.5
        && voice.voicedSec < UNBROKEN_MAX_VOICE_RATIO * levels.durationSec
    ) {
        return 'unbroken_noise';
    }

    // A network trained to hear voices heard none, anywhere in the fragment: whatever
    // the words, nobody said them. Measured on 1,301 judged fragments (ml-study,
    // 30-11-2026): under 0.5, 95 of 96 were invented from nothing; on the blind test
    // session after it (28, 0dbefddf) 39 of 40. Before the grey zone, because this is
    // a deletion candidate («Solo segnalati»), not something to listen to.
    if (voice?.vadMax !== undefined && voice.vadMax < voiceNetSilentMax()) return 'no_voice_heard';

    if (
        levels.speechSec > 0
        && levels.speechSec < UNCERTAIN_MAX_SPEECH_SEC
        && chars / levels.speechSec >= UNCERTAIN_MIN_CHARS_PER_SEC
    ) {
        return 'uncertain_density';
    }

    return null;
}

/** How much of a fragment carries an actual human voice, as opposed to merely a sound. */
export interface VoiceProfile {
    /** Seconds whose waveform is periodic at a human pitch. */
    voicedSec: number;
    /** Silero VAD's highest voice probability in the fragment (`probeVoiceNet`); absent when not measured. */
    vadMax?: number;
}

// Voiced speech is periodic: the vocal folds impose a fundamental between roughly 70 and 350 Hz,
// and every vowel carries it. Fans, chair scrapes, knocks and hiss do not — which is the one thing
// that separates a real "Ciao!" from an invented one, since the two are identical in level, in
// density and even in spectral entropy.
const VOICE_RATE = 16000;
const VOICE_FRAME = 512;                                  // 32 ms
const VOICE_MIN_LAG = Math.floor(VOICE_RATE / 350);
const VOICE_MAX_LAG = Math.floor(VOICE_RATE / 70);
const VOICE_CORRELATION = 0.5;                            // normalized autocorrelation peak
const VOICE_FRAME_FLOOR = 250;                            // RMS out of 32768: below it there is no signal to judge
const VOICE_PROOF_SEC = 0.5;                              // enough voice found: stop scanning

/**
 * Measures the seconds of periodic voice in a fragment.
 *
 * Returns null when the measurement fails — read as "transcribe it", like every other probe here.
 *
 * Stops as soon as half a second of voice is found: proving a voice is present is all the gate
 * needs, so ordinary speech costs a fraction of a second and only the voiceless files, the ones we
 * are hunting, are scanned to the end.
 */
export async function probeVoicing(filePath: string): Promise<VoiceProfile | null> {
    return withAudioSlot(async () => {
      try {
        const raw = await runFfmpegBytes(
            ['-v', 'error', '-threads', '1', '-i', filePath, '-ar', String(VOICE_RATE), '-ac', '1', '-f', 's16le', '-'],
            { label: 'Voice probe', timeoutMs: 120_000 },
        );
        if (raw.length < VOICE_FRAME * 4) return { voicedSec: 0 };

        const samples = new Float32Array(raw.length / 2);
        for (let i = 0; i < samples.length; i++) samples[i] = raw.readInt16LE(i * 2);

        let voicedFrames = 0;
        const proofFrames = Math.ceil((VOICE_PROOF_SEC * VOICE_RATE) / VOICE_FRAME);

        for (let start = 0; start + VOICE_FRAME * 2 < samples.length; start += VOICE_FRAME) {
            if (voicedFrames >= proofFrames) break;

            let energy = 0;
            for (let i = 0; i < VOICE_FRAME; i++) {
                const s = samples[start + i];
                energy += s * s;
            }
            if (Math.sqrt(energy / VOICE_FRAME) < VOICE_FRAME_FLOOR) continue;

            // Lag step of 2: a pitch peak spans several lags, so half the resolution finds the same
            // peaks at half the cost.
            let best = 0;
            for (let lag = VOICE_MIN_LAG; lag <= VOICE_MAX_LAG; lag += 2) {
                let num = 0;
                let den = 0;
                for (let i = 0; i < VOICE_FRAME; i++) {
                    const a = samples[start + i];
                    const b = samples[start + i + lag];
                    num += a * b;
                    den += b * b;
                }
                const corr = den > 0 ? num / Math.sqrt(energy * den) : 0;
                if (corr > best) best = corr;
            }
            if (best >= VOICE_CORRELATION) voicedFrames++;
        }

        return { voicedSec: (voicedFrames * VOICE_FRAME) / VOICE_RATE };
      } catch {
          return null;
      }
    });
}

/**
 * True when there is no human voice anywhere in the fragment.
 *
 * Measured on the production fragments a human flagged by hand: six of ten invented lines — the
 * 405-character cooking-show monologue among them — came from audio with exactly zero voiced
 * frames, while every authentic fragment, down to a 0.16-second "Ok.", carries some. This is the
 * one rule in the gate that touched nothing real in the sample.
 *
 * Unless the voice network heard someone: session 29 (02-12-2026) lost 26 fragments with zero
 * voiced frames and a network score of 0.5 or more, six of them 0.8 to 0.97. The pitch tracker
 * alone is not sure enough to throw a line away; both have to agree. No score, old rule.
 */
export function hasNoVoice(voice: VoiceProfile | null, vadMax: number | null = null): boolean {
    if (vadMax !== null && vadMax >= voiceNetSilentMax()) return false;
    return voice !== null && voice.voicedSec === 0;
}

/** Below this top voice probability, the network heard nobody (`no_voice_heard`). */
export const voiceNetSilentMax = (): number => envNumber('TRANSCRIBE_VOICE_NET_SILENT_MAX', 0.5);
/** At or above this, the network is sure a person spoke somewhere: the scan stops. */
export const VOICE_NET_SURE = 0.95;
/** Silero VAD v5 (MIT, github.com/snakers4/silero-vad), shipped next to dist/ and src/. */
const VOICE_NET_MODEL = path.join(__dirname, '..', '..', 'models', 'silero_vad.onnx');
/** v5 reads each 512-sample window with the 64 samples before it, like its own Python wrapper. */
const VOICE_NET_CONTEXT = 64;
let voiceNetSession: Promise<import('onnxruntime-node').InferenceSession> | null = null;

/**
 * Silero VAD's highest probability, over the fragment, that a person is speaking (30-11-2026).
 *
 * A small network trained on many hours of speech, asked every 32 ms the question the
 * autocorrelation of `probeVoicing` answers by hand, and better: it hears quiet and short
 * voices that fall under `VOICE_FRAME_FLOOR`. Returns the maximum, and stops at the first
 * window past `VOICE_NET_SURE`: the rules only ask «under 0.5?» and «at least 0.95?», so
 * ordinary speech costs a few windows and only the voiceless files are scanned to the end.
 *
 * Read it on the original recording, not on the cleaned copy: the thresholds were measured
 * on the stored files. Null when anything fails — read as «no evidence», like the other probes.
 */
export async function probeVoiceNet(filePath: string): Promise<number | null> {
    return withAudioSlot(async () => {
      try {
        // Loaded on first use: the API process imports this file and never needs the runtime.
        const ort = await import('onnxruntime-node');
        voiceNetSession ??= ort.InferenceSession.create(VOICE_NET_MODEL, { intraOpNumThreads: 1, interOpNumThreads: 1 });
        const session = await voiceNetSession;
        const raw = await runFfmpegBytes(
            // Float, not s16 like `probeVoicing`: the network is sensitive to it, and on 1,301
            // fragments the 16-bit decode moved 31 of them across a threshold.
            ['-v', 'error', '-threads', '1', '-i', filePath, '-ar', String(VOICE_RATE), '-ac', '1', '-f', 'f32le', '-'],
            { label: 'Voice net probe', timeoutMs: 120_000 },
        );
        const count = Math.floor(raw.length / 4);
        const windows = Math.ceil(count / VOICE_FRAME);
        // Leading context of zeros, and the last window padded with zeros, as the wrapper does.
        const samples = new Float32Array(VOICE_NET_CONTEXT + windows * VOICE_FRAME);
        for (let i = 0; i < count; i++) samples[VOICE_NET_CONTEXT + i] = raw.readFloatLE(i * 4);

        const sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(VOICE_RATE)]), []);
        let state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
        let best = 0;
        for (let w = 0; w < windows && best < VOICE_NET_SURE; w++) {
            const start = w * VOICE_FRAME;
            const input = new ort.Tensor('float32', samples.slice(start, start + VOICE_NET_CONTEXT + VOICE_FRAME), [1, VOICE_NET_CONTEXT + VOICE_FRAME]);
            const out = await session.run({ input, state, sr });
            const p = (out[session.outputNames[0]].data as Float32Array)[0];
            state = out[session.outputNames[1]] as typeof state;
            if (p > best) best = p;
        }
        return best;
      } catch {
          return null;
      }
    });
}

/**
 * Normalizes Discord's raw PCM into 16 kHz mono WAV, the format every
 * transcription engine expects.
 *
 * A run-to-completion conversion: it goes through `utils/ffmpeg.ts#runFfmpeg`, not
 * through a streaming process (those live only in recorder.ts).
 */
/**
 * Applies the recording filter chain to one segment, deferred out of the capture.
 *
 * Capture now keeps Discord's raw Opus packets, so every consumer that needs
 * clean audio asks for it here — in the worker, where a core is capped and
 * niced behind the live encoders. Same filters, same segment, one
 * run-to-completion pass through `utils/ffmpeg.ts#runFfmpeg`.
 *
 * Not bit-identical to what the capture produced, and the difference is worth
 * knowing: the denoise half is, but single-pass `loudnorm` follows the framing of
 * its input and decoded packet stream is not framed like raw PCM. Same target loudness,
 * slightly different envelope. Measured at ~3 dB on a short probe.
 *
 * Opus out, mono at the 16 kHz rate Whisper consumes. Discord already supplied
 * lossy Opus, so expanding every filtered fragment to FLAC cannot restore any
 * source detail; it only makes the table's PC download roughly an order of
 * magnitude more data. 32 kbit/s VBR in the voice profile keeps the filtered
 * hand-off compact while preserving the whole speech band Whisper receives.
 */
export function transcriptionAudioPath(filePath: string, marker = 'clean'): string {
    return `${filePath}.${marker}.ogg`;
}

export async function cleanForTranscription(
    input: string,
    output: string,
    context?: { sessionId: string; file: string },
): Promise<void> {
    // Through the slot, so this pass steps back while a table is recording. Every
    // caller — scriba, the batch submission and its point retry — is covered by
    // being here rather than at each of them. The context is what makes the pass
    // show up in that session's work-slot trace; without it the work still runs,
    // it just leaves no record.
    await withAudioSlot(() => runFfmpeg([
        '-i', input,
        '-af', RECORDING_AUDIO_FILTER,
        '-ar', '16000',
        '-ac', '1',
        '-c:a', 'libopus',
        '-b:a', '32k',
        '-vbr', 'on',
        '-application', 'voip',
        '-compression_level', '10',
        '-threads', '1',
        output,
        '-y',
    ], { label: 'Clean for transcription' }),
        context ? { sessionId: context.sessionId, kind: 'clean', file: context.file } : undefined);
}

/**
 * Runs `work` on a cleaned copy of `filePath`, and takes the copy away afterwards.
 *
 * A wrapper rather than a `cleanForTranscription` at four call sites, because the
 * copy is a temporary file on a disk that also holds live recordings: the one
 * shape that cannot leak it is the one where deleting it is not the caller's
 * job. On a failure to clean, `work` still runs — **on the original**. A
 * transcription of unfiltered audio is a worse transcription; no transcription
 * at all is a lost piece of somebody's session.
 */
export async function withCleanedAudio<T>(
    filePath: string,
    work: (audioPath: string) => Promise<T>,
    context?: { sessionId: string; file: string },
): Promise<T> {
    const cleaned = transcriptionAudioPath(filePath);
    let ready = false;
    try {
        await cleanForTranscription(filePath, cleaned, context);
        ready = true;
    } catch (error) {
        console.warn(`[Audio] ⚠️ filter chain failed on ${filePath}, using the raw file:`, error);
    }

    try {
        return await work(ready ? cleaned : filePath);
    } finally {
        if (ready) {
            try { fs.unlinkSync(cleaned); } catch { /* already gone */ }
        }
    }
}

export async function convertPcmToWav(input: string, output: string): Promise<void> {
    await withAudioSlot(() => runFfmpeg([
        '-f', 's16le',
        '-ar', '48000',
        '-ac', '2',
        '-i', input,
        '-ar', '16000',
        '-ac', '1',
        '-af', 'loudnorm=I=-16:LRA=11:TP=-1.5',
        '-threads', '1',
        output,
        '-y'
    ], { label: 'PCM→WAV' }));
}
