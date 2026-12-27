import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import { Writable } from 'stream';
import { OggOpusWriter } from './oggOpus';
import { config } from '../config';

/**
 * Where a recorded segment ends up, behind one shape the recorder can hold.
 *
 * The capture has two of these now. The old one decodes Opus to PCM and hands it
 * to an ffmpeg that encodes FLAC; the new one writes the packets Discord sent
 * into an Ogg container and never decodes anything. They differ in what they cost
 * and in what they leave behind — but the recorder's teardown does not care: it
 * needs to close a segment, know when the file is complete, and tell whether a
 * teardown that arrives late is about the segment that is still current.
 *
 * That last one is why `id` exists. A forced rotation replaces the stream while
 * the old one is still closing, and every teardown site in `recorder.ts` guards
 * on «is this still mine» before deleting the map entry. It used to compare the
 * `ChildProcess` object, which stops being available the moment one of the two
 * modes has no child process at all.
 */
export interface SegmentSink {
    /** Identity of this segment, compared to tell a late teardown from a current one. */
    readonly id: object;
    /** True once the file is complete and nothing more will be written. */
    readonly finished: boolean;
    /** What is being written, for logs. */
    readonly kind: 'flac' | 'ogg';
    /** The stream the audio pipeline pipes into. */
    readonly input: Writable;
    /** Finish and flush. The file is complete when the `close` handler fires. */
    end(): void;
    /** Give up now, without waiting for a flush — for a pipeline already broken. */
    destroy(): void;
    /** Fires once when the file is complete. `code` is 0 for a clean finish. */
    onClose(handler: (code: number | null) => void): void;
    onError(handler: (error: Error) => void): void;
}

/**
 * The original: decode to PCM upstream, encode FLAC here.
 *
 * The filter chain is deliberately absent — it is 83% of what a speaker costs the
 * host and it runs in the worker now (see `RECORDING_AUDIO_FILTER`).
 */
export function createFlacSink(filepath: string): SegmentSink {
    const proc: ChildProcess = spawn('ffmpeg', [
        '-f', 's16le',
        '-ar', '48000',
        '-ac', '2',
        '-i', 'pipe:0',
        '-c:a', 'flac',
        '-compression_level', '5',
        '-ar', '48000',  // High Quality
        '-ac', '1',      // Mono mixdown is safe here
        '-f', 'flac',
        filepath,
        '-y',
    ]);

    return {
        id: proc,
        kind: 'flac',
        get finished() { return proc.exitCode !== null; },
        input: proc.stdin!,
        end() {
            // `end`, not `destroy`: ffmpeg has to see EOF to finalise the FLAC
            // container, and a killed process leaves a file no decoder will open.
            if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end();
        },
        destroy() {
            try { proc.stdin?.destroy(); } catch { /* already gone */ }
            try { proc.kill('SIGKILL'); } catch { /* already gone */ }
        },
        onClose(handler) { proc.on('close', handler); },
        onError(handler) {
            proc.on('error', handler);
            proc.stdin?.on('error', (error: NodeJS.ErrnoException) => {
                if (error.code === 'EPIPE') return; // ffmpeg already exited
                handler(error);
            });
        },
    };
}

/**
 * The packets, as they arrived, in a container something other than us can read.
 *
 * No child process, which is the point twice over: nothing to decode and nothing
 * to `spawn`. The spawn is what made a cold start expensive — thirty encoders
 * born together injected 4.640 ms of silence into the probe — and the decode is
 * what the event loop was doing per packet.
 */
export function createOggSink(filepath: string): SegmentSink {
    const writer = new OggOpusWriter();
    const file = fs.createWriteStream(filepath);
    writer.pipe(file);

    let finished = false;
    file.on('close', () => { finished = true; });

    return {
        id: writer,
        kind: 'ogg',
        get finished() { return finished; },
        input: writer,
        end() {
            // Ends the writer, which flushes its end-of-stream page and only then
            // closes the file — so `onClose` still means «the file is complete».
            if (!writer.writableEnded) writer.end();
        },
        destroy() {
            try { writer.destroy(); } catch { /* already gone */ }
            try { file.destroy(); } catch { /* already gone */ }
        },
        onClose(handler) {
            // A write stream reports no exit code. `0` keeps the recorder's one
            // meaning of «clean» working across both sinks; a failed write arrives
            // through `onError` instead, exactly as a failed ffmpeg does.
            file.on('close', () => handler(0));
        },
        onError(handler) {
            writer.on('error', handler);
            file.on('error', handler);
        },
    };
}

/**
 * Which sink the capture uses.
 *
 * `pcm` is the default while the packet corpus is being gathered and compared:
 * an outcome that goes wrong has to be one environment variable away from the
 * path that has been recording sessions for months.
 *
 * ponytail: a switch meant to be removed. It goes when enough real sessions have
 * run on `opus`, and the `pcm` branch goes with it.
 */
export function captureMode(): 'pcm' | 'opus' {
    const explicit = process.env.RECORDING_CAPTURE_MODE?.toLowerCase();
    if (explicit === 'pcm' || explicit === 'opus') return explicit;
    return config.audioPipeline.captureMode;
}

/** `.ogg` or `.flac` — the extension every downstream reader keys on. */
export function segmentExtension(): 'ogg' | 'flac' {
    return captureMode() === 'opus' ? 'ogg' : 'flac';
}

/**
 * Every extension a raw per-speaker segment has ever had, and the one question
 * three different files were each answering on their own.
 *
 * `scriba` asked «is it `.flac`» to decide whether the audio still needs a
 * temporary upload before the table's PC can fetch it; the janitor asked it to
 * date a session; `backup` asked it to decide what retention may delete. All
 * three meant **«is this a raw segment we recorded»**, and all three would have
 * answered no to an `.ogg` — silently, each in its own way: the wrong object
 * signed, a session whose age never advances so retention stops, and stems that
 * are never deleted at all.
 *
 * `.mp3` is here because sessions recorded before the FLAC switch have it, and
 * the two whole-session names are excluded explicitly: a blind `.mp3` match would
 * delete the master mix, which is the file the retention pass exists to keep.
 */
const RAW_SEGMENT_EXTENSIONS = ['.flac', '.ogg', '.mp3', '.pcm'];

export function isRawSegmentKey(key: string): boolean {
    const lower = key.toLowerCase();
    if (lower.endsWith('_master.mp3') || lower.endsWith('_master.ogg') || lower.endsWith('_full.mp3')) return false;
    return RAW_SEGMENT_EXTENSIONS.some(extension => lower.endsWith(extension));
}

/**
 * Below this, a segment cannot hold speech worth transcribing — in EITHER format.
 *
 * It used to be 5.000 bytes, chosen when every segment was FLAC. Opus is roughly
 * ten times denser, so those same 5.000 bytes are half a second of real speech:
 * the gate would have started skipping people mid-sentence, and called it «file
 * too small». The number has to come from the most compact format we write, not
 * from the one we happened to have when it was written.
 *
 * At Discord's ~64 kbps that is about a tenth of a second, and an Ogg file with
 * nothing but its two header pages is already 128 bytes of it.
 */
export const MIN_USEFUL_SEGMENT_BYTES = 1000;
