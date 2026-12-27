/**
 * Helpers shared between the Scriba (transcription) and Correction (AI correction) workers.
 * These blocks used to be copy-pasted between scriba.ts and correction.ts.
 */

import { getCampaignLocationById, updateRecordingStatus, saveRawTranscription } from '../db';
import { campaignSpeaker } from '../services/worldReadiness';
import { correctionQueue } from '../services/queue';
import { replaceTerminalJob } from '../services/queueJobs';
import { config } from '../config';
import { filterWhisperHallucinations } from '../utils/filters/whisper';
import { FLUENT_MIN_CHARS, hallucinationSuspicion, isImpossiblyDense, isRandomSample, listenReason, SKIPPED_SAMPLE } from '../services/audioConvert';
import type { AudioProbe } from '../db/types';
import { recordingRepository } from '../db/repositories/RecordingRepository';
import { groupWordsIntoSentences } from './utils';
import { logger } from '../utils/logger';

const log = logger('TranscriptionFinalize');

export interface RecordingContext {
    finalMacro: string | null;
    finalMicro: string | null;
    frozenCharName: string | null;
    /** The sheet behind that name, so a later rename cannot change who spoke. */
    frozenCharacterId: number | null;
}

/**
 * "Freezes" the recording's context at save time: the campaign's current
 * location + the user's character name. These values are written onto the
 * PROCESSED recording so the summary uses the context as it was when the
 * recording was made, not the current one.
 */
export function resolveRecordingContext(
    campaignId: number | null | undefined,
    userId: string | null | undefined
): RecordingContext {
    let finalMacro: string | null = null;
    let finalMicro: string | null = null;
    let frozenCharName: string | null = null;
    let frozenCharacterId: number | null = null;

    if (campaignId) {
        const currentLoc = getCampaignLocationById(campaignId);
        finalMacro = currentLoc?.macro || null;
        finalMicro = currentLoc?.micro || null;

        if (userId) {
            ({ name: frozenCharName, characterId: frozenCharacterId } = campaignSpeaker(campaignId, userId));
        }
    }

    return { finalMacro, finalMicro, frozenCharName, frozenCharacterId };
}

export interface CorrectionJobData {
    sessionId: string;
    fileName: string;
    segments: any[];
    campaignId: number | null | undefined;
    userId: string;
}

export const correctionJobId = (fileName: string) => `correct-${fileName}`;

/**
 * Enqueues an AI correction job with the standard options (exponential retry).
 * Single source of truth for the correction queue's options.
 *
 * One id per fragment, not per call: with a timestamp in it nothing could tell
 * whether a TRANSCRIBED row still had its job, so one lost with Redis left the
 * row — and its session — waiting forever. A job already in flight is kept.
 */
export async function enqueueCorrection(payload: CorrectionJobData, quiet = false): Promise<void> {
    const jobId = correctionJobId(payload.fileName);
    if (!await replaceTerminalJob(correctionQueue, jobId, quiet)) return;
    await correctionQueue.add('correction-job', payload, {
        jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true
    });
}

export interface TranscriptSegment {
    start: number;
    end: number;
    text: string;
}

export function hasTranscriptSegments(segments: unknown): segments is TranscriptSegment[] {
    return Array.isArray(segments) && segments.length > 0 && segments.every(segment =>
            segment && typeof segment === 'object'
            && typeof segment.text === 'string' && segment.text.trim().length > 0
            && Number.isFinite(segment.start) && segment.start >= 0
            && Number.isFinite(segment.end)
            && segment.end >= segment.start
        );
}

/** The verbose JSON endpoint may omit timed segments but still return text. */
export function parseOpenAiTranscript(response: unknown): { segments: TranscriptSegment[] } {
    if (!response || typeof response !== 'object') {
        throw new Error('TRANSCRIPTION_OUTPUT_INVALID: risposta OpenAI assente');
    }
    const body = response as Record<string, unknown>;
    if (body.segments !== undefined && body.segments !== null && !Array.isArray(body.segments)) {
        throw new Error('TRANSCRIPTION_OUTPUT_INVALID: segmenti OpenAI non validi');
    }
    const segments = Array.isArray(body.segments) ? body.segments.map(entry => {
        const value = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
        return { start: value.start, end: value.end, text: value.text };
    }) : null;
    if (segments?.length) {
        if (!hasTranscriptSegments(segments)) {
            throw new Error('TRANSCRIPTION_OUTPUT_INVALID: tempi o testo OpenAI non validi');
        }
        return { segments };
    }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (text) {
        const duration = typeof body.duration === 'number' && Number.isFinite(body.duration) && body.duration >= 0
            ? body.duration : 0;
        return { segments: [{ start: 0, end: duration, text }] };
    }
    if (segments) return { segments: [] }; // An explicit empty list is silence.
    throw new Error('TRANSCRIPTION_OUTPUT_INVALID: testo e segmenti OpenAI assenti');
}

/** Reject a broken hand-off before a correction job can wait on it forever. */
export function parseStoredTranscriptSegments(value: string | null | undefined): TranscriptSegment[] | null {
    if (!value) return null;
    try {
        const segments: unknown = JSON.parse(value);
        return hasTranscriptSegments(segments) ? segments : null;
    } catch {
        return null;
    }
}

export interface FinalizeTranscriptionInput {
    sessionId: string;
    fileName: string;
    campaignId: number | null | undefined;
    userId: string;
    segments: TranscriptSegment[];
}

export interface FinalizeTranscriptionResult {
    status: 'skipped' | 'transcribed' | 'processed_no_ai';
    reason?: string;
    segmentsCount?: number;
}

/**
 * Turns a transcription's raw segments into DB state: hallucination filter,
 * skip-if-nothing-left, sentence grouping, `TRANSCRIBED` + raw word-level save,
 * then either straight to `PROCESSED` (no AI correction configured) or handed
 * off to the correction queue.
 *
 * Extracted out of `scriba.ts`'s per-file BullMQ job so the Gemini batch
 * pipeline's result-mapping step can reach the exact same DB state a
 * synchronous transcription would, one recording at a time, without a BullMQ
 * job of its own. Deliberately excludes `monitor.logFileProcessed` — that's
 * job-wait-time telemetry keyed to a specific BullMQ attempt, with no clean
 * equivalent for a recording whose transcription came back from a batch job
 * hours later; callers log that (or an equivalent) themselves if they need to.
 */
/**
 * Raises a doubt about a fragment's words, when its own audio does not support them.
 *
 * Never deletes and never changes the words: it writes a reason on the row, the
 * transcript shows it, and the reader — who was in the room — settles it. The
 * rules and the measurement behind their thresholds are in
 * `services/audioConvert.ts#hallucinationSuspicion`.
 */
function markSuspicion(
    fileName: string,
    text: string,
    sessionId: string,
    levels: { durationSec: number; speechSec: number; maxDb: number } | null,
    probe: AudioProbe | null,
): void {
    if (!levels || !probe) return;

    const reason = hallucinationSuspicion(text, levels, { voicedSec: probe.voicedSec, vadMax: probe.vadMax })
        ?? listenReason(fileName, levels.durationSec);
    if (!reason) return;

    recordingRepository.markHallucinationSuspect(fileName, reason);
    log.info(`${fileName} segnalato come possibile allucinazione: ${reason}`, { sessionId });
}

/**
 * A fragment a rule threw away after the engine wrote words: one in twenty is kept
 * aside to be listened to («Scartati» in the review), the rest stays discarded.
 */
export function markSkippedSample(fileName: string): void {
    if (isRandomSample(fileName)) recordingRepository.markHallucinationSuspect(fileName, SKIPPED_SAMPLE);
}

export async function finalizeTranscription(
    input: FinalizeTranscriptionInput,
): Promise<FinalizeTranscriptionResult> {
    const { sessionId, fileName, campaignId, userId, segments } = input;

    // Somebody sat and typed these words because no engine could read the audio.
    // Every path that transcribes ends here — Scriba, the batch, a recovery re-run
    // — so this is the one place that has to refuse to paint over them.
    if (recordingRepository.getRecording(fileName)?.is_manual === 1) {
        log.info(`${fileName}: manual transcription kept, engine output discarded`, { sessionId });
        return { status: 'transcribed', reason: 'manual' };
    }

    if (!Array.isArray(segments) || (segments.length > 0 && !hasTranscriptSegments(segments))) {
        throw new Error('TRANSCRIPTION_OUTPUT_INVALID: segmenti assenti o non validi');
    }

    // What the engine said, before any filter touches it: the hallucination dataset
    // needs the invented words of the fragments the rules below throw away, and the
    // phrases the word filter cuts out of the ones it keeps (17-10-2026). Recovery
    // (sessionProcessing) re-runs this function on it, so the filters apply again.
    if (segments.length > 0) saveRawTranscription(fileName, JSON.stringify(segments));

    if (segments.length === 0) {
        updateRecordingStatus(fileName, 'SKIPPED', null, 'Silenzio o incomprensibile');
        log.info(`Audio ${fileName} scartato (silenzio o incomprensibile)`, { sessionId });
        return { status: 'skipped', reason: 'silence' };
    }

    const filteredWords = segments
        .map((s) => {
            const cleanedText = filterWhisperHallucinations(s.text, false);
            return { ...s, text: cleanedText.trim() };
        })
        .filter((s) => s.text.length > 0);

    if (filteredWords.length === 0) {
        updateRecordingStatus(fileName, 'SKIPPED', null, 'Tutte allucinazioni');
        markSkippedSample(fileName);
        log.info(`${fileName}: tutto filtrato (allucinazioni)`, { sessionId });
        return { status: 'skipped', reason: 'all_hallucinations' };
    }

    log.info(
        `Filtrate ${segments.length - filteredWords.length} allucinazioni, ${filteredWords.length} parole rimaste`,
        { sessionId },
    );

    const readableSentences = groupWordsIntoSentences(filteredWords);
    log.info(`${filteredWords.length} parole -> ${readableSentences.length} frasi`, { sessionId });

    const spokenText = readableSentences.map(s => s.text).join(' ');
    const probe = recordingRepository.getAudioProbe(fileName);
    const levels = probe
        ? { durationSec: probe.durationSec, speechSec: probe.speechSec, maxDb: 0 }
        : null;

    // More text than the audible seconds could carry, and long enough that no
    // person said it. This lived in the Scriba worker alone, so a table on the
    // batch engine had it applied to nothing — and the batch is the engine the
    // failure was found on. Here it covers both, judged on the measurement taken
    // while the audio still existed: by now the file may be gone, and in the batch
    // path it went hours ago, which is why `audio_probe` is written at all.
    //
    // The length floor is what makes deleting defensible. Read on the session this
    // was measured against, the rule without it removes 32 fragments and the
    // shortest is «Oh.» — every genuinely spoken line in that band is under thirty
    // characters, and everything over a hundred is a model filling a void. With
    // the floor it removes 13, all of them inventions. What sits between — a dense
    // «La ragazza sta dipingendo un ritratto» — is left to the mark below, which
    // costs nothing when it is wrong.
    if (isImpossiblyDense(spokenText, levels) && spokenText.trim().length >= FLUENT_MIN_CHARS) {
        const charsPerSec = spokenText.trim().length / Math.max(levels!.speechSec, 0.1);
        updateRecordingStatus(fileName, 'SKIPPED', null, "Trascrizione impossibile per la durata dell'audio");
        markSkippedSample(fileName);
        log.info(
            `${fileName} scartato: ${spokenText.trim().length} caratteri su ${levels!.speechSec.toFixed(1)}s di parlato (${charsPerSec.toFixed(1)} char/s)`,
            { sessionId },
        );
        return { status: 'skipped', reason: 'impossible_density' };
    }

    const readableJson = JSON.stringify(readableSentences);
    updateRecordingStatus(fileName, 'TRANSCRIBED', readableJson);

    // What the deletion above will not decide, the reader does. Same funnel, same
    // measurement: raised once, for the worker and for the batch alike.
    markSuspicion(fileName, spokenText, sessionId, levels, probe);

    if (!config.features.enableAiCorrection) {
        log.info('Correzione AI disabilitata. Salvo direttamente come PROCESSED.', { sessionId });
        const { finalMacro, finalMicro, frozenCharName } = resolveRecordingContext(campaignId, userId);
        updateRecordingStatus(fileName, 'PROCESSED', readableJson, null, finalMacro, finalMicro, [], frozenCharName);
        return { status: 'processed_no_ai', segmentsCount: readableSentences.length };
    }

    await enqueueCorrection({ sessionId, fileName, segments: readableSentences, campaignId, userId });
    return { status: 'transcribed', segmentsCount: readableSentences.length };
}
