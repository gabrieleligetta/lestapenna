/**
 * Per-segment audio flow diagnostics (synchronization / silence injection).
 *
 * The recorder appends one JSONL line for every closed segment (append = crash-safe:
 * if the bot restarts between recording and publish the data stays on disk). The reporter
 * builds an aggregate JSON from it to attach to the post-session recap mail,
 * to verify the always-open-mic fixes in the field (drift, bursts, rotation gaps).
 */

import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';
import { RECORDING_AUDIO_FILTER } from './silenceInjector';

const DIAG_DIR = config.paths.audioDiagnosticsDir;

export interface SegmentDiagnostic {
    file: string;
    userId: string;
    /** Epoch ms of the first PCM chunk (= the timestamp the mixer uses for alignment) */
    segmentStartTs: number;
    /** Duration of the audio written (bytes / bytesPerMs) */
    audioMs: number;
    /** Wall-clock duration first→last chunk */
    wallMs: number;
    /** wallMs - audioMs: positivo = deficit non compensato (atteso ≤ tolleranza), negativo = surplus da burst */
    driftMs: number;
    /** Silence injected by the SilenceInjector */
    injectedMs: number;
    injectionEvents: number;
    /** Hole between the end of the previous segment and this one's first chunk (only after a forced rotation) */
    rotationGapMs: number | null;
    /** true when the segment was closed by the forced rotation timer (a mic with no silence) */
    endedByForcedRotation: boolean;
}

export interface MixTrackDiagnostic {
    file: string;
    userId: string | null;
    /** Delay (ms) applied by the mixer to position the track in the master (adelay) */
    mixDelayMs: number;
    /** Real duration of the file measured with ffprobe before the mix (null when the probe failed) */
    probedDurationMs: number | null;
}

/**
 * One audio pass through the worker's slot, as it happened.
 *
 * The filter chain left the capture and became the worker's job, which means the
 * worker now competes for CPU with live recordings — and the whole design rests
 * on it standing down when one starts. That is a claim about behaviour under
 * load, at peak, on a machine nobody is watching at the time; without a trace it
 * can only be believed.
 *
 * So every pass writes down what it saw: how long it queued, how long it ran,
 * and the global state at the moment it started. `activeRecordings` and
 * `inFlight` are what make sessions joinable — the file is per session, but the
 * interesting question is cross-session («three sessions were filtering and then
 * a table started recording»), and those two fields are what answers it from the
 * timestamps alone.
 */
export interface WorkSlotDiagnostic {
    /** Epoch ms when the pass asked for a slot. */
    requestedAt: number;
    kind: 'clean' | 'mix';
    /** The segment being filtered, when there is one. */
    file: string | null;
    /** Time spent waiting for a slot: this is the number that shows contention. */
    waitedMs: number;
    /** Time the ffmpeg pass itself took. */
    ranMs: number;
    /** Slots allowed when it started — 1 means a table was recording. */
    limit: number;
    /** Guilds recording at that moment, as the worker saw them. */
    activeRecordings: number;
    /** Passes already running when this one was admitted. */
    inFlight: number;
    ok: boolean;
}

function diagFilePath(sessionId: string): string {
    return path.join(DIAG_DIR, `session_${sessionId}.jsonl`);
}

function mixFilePath(sessionId: string): string {
    return path.join(DIAG_DIR, `session_${sessionId}_mix.jsonl`);
}

export function appendSegmentDiagnostic(sessionId: string, entry: SegmentDiagnostic): void {
    try {
        if (!fs.existsSync(DIAG_DIR)) fs.mkdirSync(DIAG_DIR, { recursive: true });
        fs.appendFileSync(diagFilePath(sessionId), JSON.stringify(entry) + '\n');
    } catch (e) {
        console.warn('[AudioDiag] ⚠️ Scrittura diagnostica fallita:', e);
    }
}

// To be called at the start of a mix: the mix can be re-run (e.g. $recover) and the entries
// are append-only — without a reset every re-run would duplicate the tracks in the report.
export function resetMixDiagnostics(sessionId: string): void {
    try {
        const p = mixFilePath(sessionId);
        if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (e) {
        console.warn('[AudioDiag] ⚠️ Reset diagnostica mix fallito:', e);
    }
}

export function appendMixDiagnostic(sessionId: string, entry: MixTrackDiagnostic): void {
    try {
        if (!fs.existsSync(DIAG_DIR)) fs.mkdirSync(DIAG_DIR, { recursive: true });
        fs.appendFileSync(mixFilePath(sessionId), JSON.stringify(entry) + '\n');
    } catch (e) {
        console.warn('[AudioDiag] ⚠️ Scrittura diagnostica mix fallita:', e);
    }
}

function readJsonl<T>(filePath: string): T[] {
    try {
        if (!fs.existsSync(filePath)) return [];
        return fs.readFileSync(filePath, 'utf-8')
            .split('\n')
            .filter(line => line.trim().length > 0)
            .map(line => {
                try { return JSON.parse(line) as T; } catch { return null; }
            })
            .filter((e): e is T => e !== null);
    } catch (e) {
        console.warn('[AudioDiag] ⚠️ Lettura diagnostica fallita:', e);
        return [];
    }
}

function workSlotFilePath(sessionId: string): string {
    return path.join(DIAG_DIR, `session_${sessionId}_workslot.jsonl`);
}

/**
 * Append-only, like the segment trace: a worker that dies mid-session keeps what
 * it learned.
 *
 * ponytail: one line per filtered segment, so ~700 lines and ~140 KB for a
 * three-hour session — 200 sessions a week is ~28 MB, and nothing prunes
 * `audio_diagnostics/` (the segment and mix traces beside it have always had the
 * same problem). Upgrade path: one age pass in `services/janitor.ts` over the
 * whole directory, next to the `transcription_temp/` sweep it already does.
 */
export function appendWorkSlotDiagnostic(sessionId: string, entry: WorkSlotDiagnostic): void {
    try {
        if (!fs.existsSync(DIAG_DIR)) fs.mkdirSync(DIAG_DIR, { recursive: true });
        fs.appendFileSync(workSlotFilePath(sessionId), JSON.stringify(entry) + '\n');
    } catch (e) {
        console.warn('[AudioDiag] ⚠️ Scrittura diagnostica slot fallita:', e);
    }
}

export function readWorkSlotDiagnostics(sessionId: string): WorkSlotDiagnostic[] {
    return readJsonl<WorkSlotDiagnostic>(workSlotFilePath(sessionId));
}

/**
 * What the worker did for this session, in the six numbers worth reading first.
 *
 * `maxWaitedMs` and `passesWhileRecording` are the pair that matters: the first
 * says whether the queue was ever deep, the second whether the standing-down rule
 * actually fired. A session with a long wait and zero passes while recording was
 * queued behind other sessions, not behind a microphone — a different problem
 * with a different fix.
 */
export function summarizeWorkSlot(sessionId: string): {
    passes: number;
    failed: number;
    totalRanMs: number;
    totalWaitedMs: number;
    maxWaitedMs: number;
    passesWhileRecording: number;
    maxInFlight: number;
} | null {
    const entries = readWorkSlotDiagnostics(sessionId);
    if (entries.length === 0) return null;
    return {
        passes: entries.length,
        failed: entries.filter(e => !e.ok).length,
        totalRanMs: entries.reduce((sum, e) => sum + e.ranMs, 0),
        totalWaitedMs: entries.reduce((sum, e) => sum + e.waitedMs, 0),
        maxWaitedMs: Math.max(...entries.map(e => e.waitedMs)),
        passesWhileRecording: entries.filter(e => e.activeRecordings > 0).length,
        maxInFlight: Math.max(...entries.map(e => e.inFlight + 1)),
    };
}

export function readSessionDiagnostics(sessionId: string): SegmentDiagnostic[] {
    return readJsonl<SegmentDiagnostic>(diagFilePath(sessionId));
}

export function readMixDiagnostics(sessionId: string): MixTrackDiagnostic[] {
    return readJsonl<MixTrackDiagnostic>(mixFilePath(sessionId));
}

interface UserAggregate {
    segments: number;
    totalAudioMs: number;
    totalInjectedMs: number;
    totalInjectionEvents: number;
    maxDriftMs: number;
    minDriftMs: number;
    forcedRotations: number;
    maxRotationGapMs: number | null;
}

/**
 * The audio holes of a session, small enough to travel in the capacity report.
 *
 * The full attachment carries every segment and every mixer track, which is the
 * right shape for a mailbox and the wrong one for a JSON that has to be read
 * beside the CPU samples. This is the part that answers one question: did
 * anybody's voice arrive late, and by how much.
 *
 * `injectedMs` is the honest measure of a hole. The recorder writes silence when
 * the audio it has written falls behind wall clock by more than the tolerance —
 * which, once the network has done its part, is the event loop failing to keep
 * up with the speakers. Correlated with `activeFfmpegEncoders` in the same
 * report, it is what says whether one more table is safe.
 */
export interface AudioIntegritySummary {
    segments: number;
    speakers: number;
    totalAudioMs: number;
    totalInjectedMs: number;
    totalInjectionEvents: number;
    /** Positive drift is audio owed and never written; the tolerance is 100ms. */
    maxDriftMs: number;
    p95DriftMs: number;
    forcedRotations: number;
    maxRotationGapMs: number | null;
    syncToleranceMs: number;
}

export function summarizeAudioIntegrity(sessionId: string): AudioIntegritySummary | null {
    const segments = readSessionDiagnostics(sessionId);
    if (segments.length === 0) return null;

    const drifts = segments.map(s => s.driftMs).sort((left, right) => left - right);
    const p95Index = Math.min(drifts.length - 1, Math.ceil(drifts.length * 0.95) - 1);
    const rotationGaps = segments
        .map(s => s.rotationGapMs)
        .filter((gap): gap is number => gap !== null);

    return {
        segments: segments.length,
        speakers: new Set(segments.map(s => s.userId)).size,
        totalAudioMs: segments.reduce((sum, s) => sum + s.audioMs, 0),
        totalInjectedMs: segments.reduce((sum, s) => sum + s.injectedMs, 0),
        totalInjectionEvents: segments.reduce((sum, s) => sum + s.injectionEvents, 0),
        maxDriftMs: Math.max(...drifts),
        p95DriftMs: drifts[Math.max(0, p95Index)],
        forcedRotations: segments.filter(s => s.endedByForcedRotation).length,
        maxRotationGapMs: rotationGaps.length > 0 ? Math.max(...rotationGaps) : null,
        syncToleranceMs: parseInt(process.env.RECORDING_SYNC_TOLERANCE_MS || '', 10) || 100,
    };
}

/**
 * Generates the aggregate JSON (per user + recorder segments + mixer-side tracks with
 * a cross-check of the durations) and writes it to disk ready to be attached to the
 * recap mail. Returns the path, or null when there is no data for the session. The caller
 * may delete the file after sending; the source JSONL files stay as an archive.
 */
export function buildSessionDiagnosticsAttachment(sessionId: string): string | null {
    const segments = readSessionDiagnostics(sessionId);
    const mixEntries = readMixDiagnostics(sessionId);
    if (segments.length === 0 && mixEntries.length === 0) return null;

    const perUser: Record<string, UserAggregate> = {};
    for (const s of segments) {
        const agg = perUser[s.userId] ??= {
            segments: 0,
            totalAudioMs: 0,
            totalInjectedMs: 0,
            totalInjectionEvents: 0,
            maxDriftMs: s.driftMs,
            minDriftMs: s.driftMs,
            forcedRotations: 0,
            maxRotationGapMs: null
        };
        agg.segments++;
        agg.totalAudioMs += s.audioMs;
        agg.totalInjectedMs += s.injectedMs;
        agg.totalInjectionEvents += s.injectionEvents;
        agg.maxDriftMs = Math.max(agg.maxDriftMs, s.driftMs);
        agg.minDriftMs = Math.min(agg.minDriftMs, s.driftMs);
        if (s.endedByForcedRotation) agg.forcedRotations++;
        if (s.rotationGapMs !== null) {
            agg.maxRotationGapMs = Math.max(agg.maxRotationGapMs ?? 0, s.rotationGapMs);
        }
    }

    // Recorder ↔ mixer cross-check per track: the duration measured by ffprobe has to
    // match the audio written by the recorder (delta ≈ 0). A significant delta
    // indicates a file truncated/eaten between recording and mix; together with mixDelayMs
    // it makes it possible to reconstruct exactly where each track sits in the master.
    const segmentByFile = new Map(segments.map(s => [s.file, s]));
    const tracks = mixEntries.map(m => {
        const seg = segmentByFile.get(m.file);
        return {
            ...m,
            recorderAudioMs: seg?.audioMs ?? null,
            durationDeltaMs: (m.probedDurationMs !== null && seg)
                ? Math.round(m.probedDurationMs - seg.audioMs) : null
        };
    });

    const report = {
        sessionId,
        generatedAt: new Date().toISOString(),
        syncToleranceMs: parseInt(process.env.RECORDING_SYNC_TOLERANCE_MS || '', 10) || 100,
        // The chain and where it runs. It used to be applied live by the capture;
        // saying only the string would now let a reader conclude the segments on
        // disk are filtered, and they are not — they are the raw FLAC.
        audioFilter: RECORDING_AUDIO_FILTER,
        audioFilterAppliedAt: 'post-capture (worker: transcription and mix)',
        // What the worker actually did, and under what pressure. The summary is
        // for reading, the entries for reconstructing: each carries the number of
        // guilds recording at that instant, so two sessions' traces can be joined
        // on their timestamps to see a peak that neither of them saw alone.
        workSlot: summarizeWorkSlot(sessionId),
        workSlotEntries: readWorkSlotDiagnostics(sessionId),
        perUser,
        segments,
        mixTracks: tracks
    };

    try {
        const outPath = path.join(DIAG_DIR, `session_${sessionId}_diagnostics.json`);
        fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
        return outPath;
    } catch (e) {
        console.warn('[AudioDiag] ⚠️ Generazione report diagnostico fallita:', e);
        return null;
    }
}
