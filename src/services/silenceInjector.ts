import { Transform, TransformCallback } from 'stream';

/**
 * Kept in a module of its own so it can be measured without Discord.
 *
 * The saturation probe (`src/scripts/event-loop-saturation-probe.ts`) feeds this
 * class on a perfect 20ms cadence: with the network out of the picture, every
 * millisecond it injects is the event loop having failed to keep up, which is
 * the most direct signal we have that a table is about to lose audio. Importing
 * it from `recorder.ts` would have dragged in the voice stack, the database and
 * the queues.
 */

// ✅ SILENCE INJECTOR WITH CUMULATIVE ACCOUNTING (Zero-Alloc)
// Keeps the file aligned with the wall clock by comparing the TOTAL bytes written with those
// expected since the start of the stream. The old version measured the gaps per packet pair:
// after a stall (network jitter, event loop blocked by in-session uploads) the first
// chunk caused silence to be injected, but the backlogged chunks arriving right after in a burst
// never reabsorbed that surplus. On short segments the drift went back to zero at the natural
// rotation; on the long segments produced by forced rotation (always-open mic) it accumulated until
// the track went out of sync in the mix. With cumulative accounting the surplus drives the
// deficit negative and the subsequent real gaps consume it before injecting again:
// the maximum drift stays bounded by the tolerance.
//
// ⏱️ **The clock here is monotonic, and that is not a detail.** Every number this
// class produces is an ELAPSED TIME — how long since the stream started, how far
// the audio has fallen behind — and `Date.now()` does not measure elapsed time: it
// measures what the system currently believes the date to be, which NTP can step
// forwards or backwards under a running process. A forward step inflates
// `expectedBytes` and injects silence into a stream that never lost a packet; a
// backward one hides a real deficit. A session lasts three hours, which is long
// enough for that to happen and short enough that nobody would ever connect the
// cause to the effect. `performance.now()` only ever moves forward, at the rate
// time actually passes.
//
// The wall clock is still the right answer for an ABSOLUTE instant — when a
// segment began, so the mixer can line it up against another speaker's segment —
// and `recorder.ts` keeps `Date.now()` for exactly that, and only that.
/**
 * A 20ms Opus frame that decodes to silence — three bytes, and the entire reason
 * padding an Opus stream costs nothing.
 *
 * The PCM equivalent of the same 20ms is 3.840 bytes, so a second of padding is
 * 192.000 bytes of zeroes pushed through the event loop against 150 bytes here.
 * At thirty speakers that difference is the loop's whole workload.
 */
export const OPUS_SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

/** What the injector is counting: decoded samples, or the packets that carry them. */
export type InjectorUnit = 'pcm' | 'opus';

export class SilenceInjector extends Transform {
    /** Monotonic, from `performance.now()` — see the note above. */
    private startTime: number | null = null;
    private lastChunkTime: number | null = null;
    private bytesPushed: number = 0;
    private silenceInjected: number = 0;
    private injectionEvents: number = 0;
    private readonly unit: InjectorUnit;
    /** One 20ms unit: 3.840 PCM bytes, or one packet. */
    private readonly frameSize: number;
    /** Units of accounting per millisecond: 192 PCM bytes, or 1/20 of a packet. */
    private readonly bytesPerMs: number;
    private readonly silenceChunk: Buffer;

    // Minimum deficit before injecting: below this threshold it is jitter/a momentary stall,
    // not real loss. Real losses accumulate in the deficit and cross the threshold anyway,
    // so the steady-state desynchronization stays ≤ this value.
    private static readonly TOLERANCE_MS =
        parseInt(process.env.RECORDING_SYNC_TOLERANCE_MS || '', 10) || 100;

    // Buffer statico di ~1 secondo di silenzio (riutilizzabile)
    // 192 bytes/ms * 1000ms = 192000 bytes
    private static readonly ZERO_BUFFER = Buffer.alloc(192000);

    /**
     * The same accounting, in whichever unit the stream is carrying.
     *
     * `pcm` counts decoded bytes, which is what the capture produced for as long as
     * it decoded. `opus` counts 20ms packets, and every number this class reports —
     * `audioMs`, `driftMs`, `injectedMs` — keeps exactly the same meaning, because
     * the meaning was never about bytes. That is what lets the saturation probe,
     * the segment diagnostics and the recap read one set of numbers across both.
     */
    constructor(unit: InjectorUnit = 'pcm') {
        super({
            writableObjectMode: unit === 'opus',
            readableObjectMode: unit === 'opus',
        });
        this.unit = unit;
        this.frameSize = unit === 'opus' ? 1 : 3840;
        this.bytesPerMs = unit === 'opus' ? 1 / 20 : 192;
        this.silenceChunk = unit === 'opus' ? OPUS_SILENCE_FRAME : SilenceInjector.ZERO_BUFFER;
    }

    private get toleranceUnits(): number {
        return SilenceInjector.TOLERANCE_MS * this.bytesPerMs;
    }

    _transform(chunk: Buffer, encoding: string, callback: TransformCallback): void {
        const now = performance.now();

        if (this.startTime === null) {
            this.startTime = now;
        } else {
            const expectedBytes = Math.floor((now - this.startTime) * this.bytesPerMs);
            const deficitBytes = expectedBytes - this.bytesPushed;

            if (deficitBytes > this.toleranceUnits) {
                const alignedMissingBytes = Math.floor(deficitBytes / this.frameSize) * this.frameSize;
                this.silenceInjected += alignedMissingBytes;
                this.injectionEvents++;
                this.bytesPushed += alignedMissingBytes;

                if (this.unit === 'opus') {
                    // One packet per push, because a packet IS the unit downstream:
                    // the Ogg writer turns each into a page and advances the granule
                    // position by one frame.
                    for (let i = 0; i < alignedMissingBytes; i++) this.push(this.silenceChunk);
                } else {
                    // Logica di invio a blocchi per evitare allocazioni
                    let remainingToSend = alignedMissingBytes;
                    const maxChunkSize = SilenceInjector.ZERO_BUFFER.length;

                    while (remainingToSend > 0) {
                        const chunkSize = Math.min(remainingToSend, maxChunkSize);
                        // Use subarray, which creates a reference (it does not copy memory)
                        this.push(SilenceInjector.ZERO_BUFFER.subarray(0, chunkSize));
                        remainingToSend -= chunkSize;
                    }
                }
            }
        }

        this.push(chunk);
        // In opus mode a chunk is one packet, whatever its byte length: the
        // timeline is made of frames, and a frame is 20ms however it compresses.
        this.bytesPushed += this.unit === 'opus' ? 1 : chunk.length;
        this.lastChunkTime = now;
        callback();
    }

    getSilenceInjectedMs(): number {
        return Math.floor(this.silenceInjected / this.bytesPerMs);
    }

    /** For the writer downstream, which has to know how much of the stream it made up. */
    getInjectedFrames(): number {
        return this.unit === 'opus' ? this.silenceInjected : Math.floor(this.silenceInjected / this.frameSize);
    }

    // 🆕 Segment synchronization diagnostics: compares the wall-clock duration
    // (first→last chunk) with the audio actually written. Positive `driftMs` = audio
    // shorter than real time (uncompensated deficit, expected ≤ tolerance); negative =
    // surplus from a burst. It is there to verify the always-open-mic fix in the field.
    getDiagnostics(): { audioMs: number; wallMs: number; driftMs: number; injectedMs: number; injectionEvents: number; lastChunkTime: number | null } {
        const audioMs = Math.floor(this.bytesPushed / this.bytesPerMs);
        // Elapsed real time, from the monotonic clock — `lastChunkTime` is on the
        // same scale, so a caller comparing it with `Date.now()` gets nonsense.
        // The one caller that needs to (`recorder.ts`, for the rotation gap) keeps
        // its own monotonic mark alongside.
        const wallMs = (this.startTime !== null && this.lastChunkTime !== null)
            ? Math.round(this.lastChunkTime - this.startTime) : 0;
        return {
            audioMs,
            wallMs,
            driftMs: wallMs - audioMs,
            injectedMs: this.getSilenceInjectedMs(),
            injectionEvents: this.injectionEvents,
            lastChunkTime: this.lastChunkTime
        };
    }
}

/**
 * The filter chain every recorded segment goes through — **no longer during the
 * recording**.
 *
 * Here, beside the injector, because these two are what a probe has to
 * reproduce to be worth anything: the chain is the larger half of what a
 * speaker costs the host — `afftdn` is an FFT denoiser and it runs per stream —
 * and a probe without it measured 2.4% of the machine for five speakers where
 * production measured 5.6% for one table.
 *
 * **Where it runs, and why it moved.** It used to run live, inside the capture,
 * one ffmpeg per speaker. The ramp of 2026-09-04 measured what that costs: 30
 * continuous speakers are 54,5% of the machine with the chain and 9% without —
 * the chain is 83% of what a speaker costs, and it was the thing holding
 * `MAX_CONCURRENT_RECORDING_GUILDS` down. Nothing in the capture needs clean
 * audio: the consumers are the transcription (a Gemini batch submitted when the
 * session ends) and the downloadable mix (built in the worker). Both are already
 * outside the recording, in a container capped at one core and niced behind the
 * live encoders. So capture writes the raw FLAC and the chain runs there, per
 * segment, exactly where it used to.
 *
 * **How identical it really is — measured, because the obvious answer is wrong.**
 * FLAC is lossless, so it is tempting to say the move changes nothing. Half true:
 * `highpass,afftdn` on a segment gives a bit-identical result whether it runs
 * before the FLAC encode or after the FLAC decode. `loudnorm` does not. In
 * single-pass mode it is a dynamic normaliser whose state follows the framing of
 * its input, and raw PCM and decoded FLAC are not framed alike — a six-second
 * probe came out 3 dB apart. The output is still normalised to the same target;
 * it is the envelope getting there that differs.
 *
 * **Why the halves exist, and why the mix uses only the first.** `loudnorm` on
 * its own amplified the background noise of always-open mics up to speech
 * level, so segments that were almost pure noise came back at the target
 * loudness and filled the mix with a constant hiss. Hence the order: highpass
 * cuts the rumble under 80Hz, afftdn lowers the stationary noise, and only then
 * normalise. The mix keeps that order but levels once per *player*, not per
 * segment (`sessionMixer.ts`, `MIX_SPEAKER_LEVEL_FILTER`): 32 `loudnorm`
 * instances in one graph were 3.1 GB and OOM-killed the companion's mix on
 * 2026-09-30. Normalising the summed mix is still not done — levelling a quiet
 * player against a loud one is the point. Transcription keeps the whole chain,
 * one file at a time.
 *
 * All three are overridable via env; the composed default is byte for byte the
 * string the capture used to apply.
 */
export const RECORDING_DENOISE_FILTER = process.env.RECORDING_DENOISE_FILTER
    || 'highpass=f=80,afftdn=nf=-25:tn=1';

export const RECORDING_LOUDNESS_FILTER = process.env.RECORDING_LOUDNESS_FILTER
    || 'loudnorm';

/** Both halves, for a single file that is going to a transcription engine whole. */
export const RECORDING_AUDIO_FILTER = process.env.RECORDING_AUDIO_FILTER
    || `${RECORDING_DENOISE_FILTER},${RECORDING_LOUDNESS_FILTER}`;
