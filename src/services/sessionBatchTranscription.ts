import * as fs from 'fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { DelayedError, Job } from 'bullmq';
import {
    updateRecordingStatus, getSessionCampaignId, getBatchTranscriptionJob, setBatchTranscriptionJob,
    getBatchSubmitIntent, setBatchSubmitIntent,
} from '../db';
import type { Recording } from '../db/types';
import { finalizeTranscription } from '../workers/shared';
import { batchSubmittedNote, recordingRepository } from '../db/repositories/RecordingRepository';
import {
    submitBatch,
    pollBatch,
    parseBatchResults,
    cleanupBatch,
    findBatchByDisplayName,
    JobState,
    type BatchResultEntry,
} from '../bard/geminiNativeBatchTranscribe';
import { transcribeWithGemini, type GeminiTranscriptionResult } from '../bard/geminiNativeTranscribe';
import { asProviderCallError, classifyProviderError, hasGeminiZeroQuota, redactKeyLike } from '../bard/ai/providerErrors';
import { generateContentOutputTokens } from '../bard/ai/geminiInteractions';
import { flagCredential } from '../bard/ai/credentials';
import { delayCloudTranscriptionRetry } from '../workers/transcriptionRetry';
import { resolveRemoteMachine, type ResolvedBatchTranscription } from '../bard/ai/transcription';
import { transcribeWithRemoteWhisper } from '../bard/remoteWhisperTranscribe';
import { askForSecondOpinion } from './secondOpinion';
import { monitor } from '../monitor';
import {
    cleanForTranscription,
    withCleanedAudio,
    hasNoVoice,
    isBelowSpeechFloor,
    probeAudioLevels,
    probeVoicing,
    probeVoiceNet,
    transcriptionAudioPath,
} from './audioConvert';
import { SPEECH_TO_TEXT_PHASE } from './sessionCostEstimator';
import { aiLanguageName, getCampaignLocale, whisperLanguage } from '../i18n';
import { logger } from '../utils/logger';
import type { SessionProcessingJobData } from './sessionProcessing';
import {
    deleteBatchResultArchive,
    loadBatchResultArchive,
    saveBatchResultArchive,
    type BatchResultArchivePayload,
    type BatchResultArchiveRef,
} from './batchResultArchive';
import type { BatchTranscriptionJobRecord } from '../db';

const log = logger('SessionBatchTranscription');

/**
 * A job that can legitimately run for hours does not deserve a 10s poll —
 * that would just be rude to Google's API. Minutes, not seconds.
 */
const BATCH_POLL_MS = Number.parseInt(process.env.BATCH_POLL_MS || '300000', 10) || 300_000;

/** Applied to the logged cost only — see the comment at its call site in `monitor/engine.ts`. */
const BATCH_GEMINI_DISCOUNT = 0.5;

/** A voiced batch this large cannot plausibly be entirely silent by coincidence. */
const MASS_EMPTY_BATCH_MIN_FILES = 10;
const POINT_RETRY_ATTEMPTS = 3;
const POINT_RETRY_BACKOFF_MS = process.env.NODE_ENV === 'test' ? 0 : 1_000;
const MAX_POINT_RETRY_FILES = 25;
const MAX_POINT_RETRY_RATIO = 0.10;

/**
 * Output tokens per input token of a whole-session batch. Input is mostly audio (32 tokens a second), so this is
 * «how much text Gemini wrote per second it heard». Sessions 19-22 sat at 0.20-0.23; 23 and 24 at ~0.8, and 24 is
 * the one where the reader binned 82 invented lines (ml-study, 17-10-2026). Past the bar, the batch is worth a look.
 * ponytail: one fixed bar from six sessions and only a warning in the log; tune it as labelled sessions accumulate.
 */
export const BATCH_VERBOSITY_ALARM = 0.5;
export function batchVerbosity(input: number, output: number): number | null {
    return input > 0 ? output / input : null;
}

function canRetryPointwise(failed: number, total: number): boolean {
    if (total < MASS_EMPTY_BATCH_MIN_FILES) return failed <= MAX_POINT_RETRY_FILES;
    return failed <= MAX_POINT_RETRY_FILES && failed / total <= MAX_POINT_RETRY_RATIO;
}

async function parkForBatch(job: Job<SessionProcessingJobData>, token: string | undefined): Promise<never> {
    await job.moveToDelayed(Date.now() + BATCH_POLL_MS, token);
    throw new DelayedError();
}

async function handleBatchProviderError(
    error: unknown,
    job: Job<SessionProcessingJobData>,
    token: string | undefined,
    batch: ResolvedBatchTranscription,
    endpoint: 'batch' | 'point' = 'batch',
): Promise<never> {
    const classified = classifyProviderError('gemini', error);
    const providerError = asProviderCallError('gemini', batch.model, error);
    if (endpoint === 'batch' && classified.kind === 'QUOTA_EXHAUSTED') {
        const reason = hasGeminiZeroQuota(classified.raw)
            ? 'batch quota is zero; use the cloud engine for a free Gemini key'
            : 'batch quota is unavailable; check this engine before retrying';
        // A Batch API entitlement says nothing about whether this same guild
        // key can still use interactive Gemini. Do not block every AI phase.
        throw new Error(`GEMINI_BATCH_UNAVAILABLE: ${reason}`);
    }
    if (classified.kind === 'AUTH_FAILED' || classified.kind === 'QUOTA_EXHAUSTED') {
        flagCredential(batch.creds, classified.kind, redactKeyLike(classified.raw));
    }
    if (providerError?.classification.retryable) {
        return delayCloudTranscriptionRetry(job, token, providerError, plan => {
            log.warn(`Batch Gemini in attesa: ${plan.kind}, nuovo tentativo tra ${Math.ceil(plan.delayMs / 1000)}s`,
                { sessionId: job.data.sessionId });
        });
    }
    throw providerError ?? error;
}

/**
 * Runs (or resumes) this session's Gemini batch transcription for one pass of
 * `runSessionProcessing`'s poll loop. Either parks durably (throws
 * `DelayedError`, never returns) while Google is still working, or returns
 * normally once every submitted recording has been finalized. Provider or
 * recovery failures throw while leaving the paid archive available for an
 * explicit replay.
 */
export async function runBatchTranscription(
    job: Job<SessionProcessingJobData>,
    token: string | undefined,
    sessionId: string,
    batch: ResolvedBatchTranscription,
    pending: Recording[],
): Promise<void> {
    if (!job.data.batchJobName) {
        // Redis-loss recovery: the parked delayed job itself is gone, but the
        // SQLite mirror survives. Resume polling the existing job instead of
        // resubmitting — resubmitting would pay Google twice for the same audio.
        const mirrored = getBatchTranscriptionJob(sessionId);
        if (mirrored) {
            log.warn(`Job delayed perso, ripreso da mirror SQLite: ${mirrored.jobName}`, { sessionId });
            await job.updateData({
                ...job.data,
                batchJobName: mirrored.jobName,
                batchSubmittedAt: mirrored.submittedAt,
                batchKeys: mirrored.keys,
                batchFailedUploadKeys: mirrored.failedUploadKeys,
                batchUploadedFiles: mirrored.uploadedFileNames,
            });
            return parkForBatch(job, token);
        }

        // A pass that died between Google accepting a batch and the mirror
        // being written left only its intent behind. Adopt that batch rather
        // than buy the session a second time.
        const intent = getBatchSubmitIntent(sessionId);
        if (intent) {
            let adopted: string | null;
            try { adopted = await findBatchByDisplayName(batch.creds, intent.displayName); }
            catch (error) { return handleBatchProviderError(error, job, token, batch); }
            if (adopted) {
                log.warn(`Batch ${adopted} created before a crash, adopted instead of resubmitting`, { sessionId });
                setBatchTranscriptionJob(sessionId, {
                    provider: 'gemini',
                    jobName: adopted,
                    submittedAt: intent.submittedAt,
                    model: intent.model,
                    fileCount: intent.keys.length,
                    keys: intent.keys,
                    failedUploadKeys: [],
                    uploadedFileNames: [],
                    keysFromResponses: true,
                });
                const adoptedNote = batchSubmittedNote(adopted);
                for (const key of intent.keys) updateRecordingStatus(key, 'QUEUED', null, adoptedNote);
                setBatchSubmitIntent(sessionId, null);
                await job.updateData({
                    ...job.data,
                    batchJobName: adopted,
                    batchSubmittedAt: intent.submittedAt,
                    batchKeys: intent.keys,
                    batchFailedUploadKeys: [],
                    batchUploadedFiles: [],
                });
                return parkForBatch(job, token);
            }
            setBatchSubmitIntent(sessionId, null);
        }

        // Only files with no BullMQ job of their own yet — mirrors the legacy
        // path's `toEnqueue` filter. A recording already `TRANSCRIBED`/
        // `PROCESSING` from an earlier attempt on a different engine is left
        // alone here; it is not this branch's to resubmit.
        const candidates = pending.filter(r => r.status === 'PENDING' || r.status === 'SECURED');

        // The same gate scriba applies before transcribing: this path submits straight to Gemini
        // without ever going through the worker, so without it silent fragments would still reach
        // a model here — and come back with invented sentences — through the back door.
        // The chain the capture stopped applying, applied once here — before the
        // gates, whose thresholds were measured on filtered audio, and before the
        // upload, so what Google transcribes is what it used to receive.
        const toSubmit: Array<{ recording: typeof candidates[number]; audioPath: string }> = [];
        // The filtered copies live only until Google has them: `submitBatch`
        // uploads, so the two calls below are every way out of this branch.
        const scratch: string[] = [];
        const dropScratch = () => {
            for (const file of scratch) {
                try { fs.unlinkSync(file); } catch { /* already gone */ }
            }
            scratch.length = 0;
        };

        for (const recording of candidates) {
            let audioPath = recording.filepath;
            try {
                const target = transcriptionAudioPath(recording.filepath);
                await cleanForTranscription(recording.filepath, target, {
                    sessionId,
                    file: recording.filename,
                });
                scratch.push(target);
                audioPath = target;
            } catch (error) {
                log.warn(
                    `Catena di filtri fallita per ${recording.filename}, uso il grezzo: ${(error as Error).message}`,
                    { sessionId },
                );
            }

            const levels = await probeAudioLevels(audioPath);
            if (isBelowSpeechFloor(levels)) {
                // Measured even when thrown away, so the dataset knows what a discarded fragment sounded like.
                recordingRepository.saveAudioProbe(recording.filename, {
                    durationSec: levels!.durationSec, speechSec: levels!.speechSec, voicedSec: 0,
                });
                log.info(`File ${recording.filename} escluso dal batch (picco ${levels!.maxDb} dB)`, { sessionId });
                updateRecordingStatus(recording.filename, 'SKIPPED', null, 'Audio senza parlato udibile');
                continue;
            }
            const voice = await probeVoicing(audioPath);
            // On the original, as the thresholds were measured: a legacy .pcm has no header to decode.
            const vadMax = await probeVoiceNet(recording.filepath.toLowerCase().endsWith('.pcm') ? audioPath : recording.filepath);
            // The transcription comes back hours from now, possibly after a restart,
            // from a file that will not exist any more. If the sound is not written
            // down here, nothing downstream can ever weigh the words against it.
            // Before the voice gate, so a fragment it discards is measured too.
            if (levels) {
                recordingRepository.saveAudioProbe(recording.filename, {
                    durationSec: levels.durationSec, speechSec: levels.speechSec, voicedSec: voice?.voicedSec ?? 0,
                    ...(vadMax !== null ? { vadMax } : {}),
                });
            }
            if (hasNoVoice(voice, vadMax)) {
                log.info(`File ${recording.filename} escluso dal batch (nessuna voce umana)`, { sessionId });
                updateRecordingStatus(recording.filename, 'SKIPPED', null, 'Audio senza voce umana');
                continue;
            }
            toSubmit.push({ recording, audioPath });
        }
        if (toSubmit.length === 0) {
            dropScratch();
            return;
        }

        const campaignId = getSessionCampaignId(sessionId);
        const locale = campaignId ? getCampaignLocale(campaignId) : 'it';
        const languageName = aiLanguageName(locale);

        log.info(`Sottomissione batch Gemini per ${toSubmit.length} file`, { sessionId });
        const submittedAt = Date.now();
        const displayName = `lestapenna-${sessionId}-${submittedAt}`;
        setBatchSubmitIntent(sessionId, {
            displayName,
            keys: toSubmit.map(({ recording }) => recording.filename),
            model: batch.model,
            submittedAt,
        });
        let submitted: Awaited<ReturnType<typeof submitBatch>>;
        try {
            submitted = await submitBatch(
                batch.creds,
                toSubmit.map(({ recording, audioPath }) => ({ key: recording.filename, filePath: audioPath })),
                batch.model,
                languageName,
                sessionId,
                displayName,
            );
        } catch (error) {
            return handleBatchProviderError(error, job, token, batch);
        } finally {
            dropScratch();
        }

        const note = batchSubmittedNote(submitted.batchJobName);
        // The mirror before the marks, deliberately. Google is already holding
        // the files and already charging for them, so from here on the only
        // question is whether this process can still prove it. The mirror is the
        // proof that survives a restart — and the boot reset reads it to decide
        // what to leave alone — so a crash in this window has to leave the
        // session with the mirror and no marks (recoverable) rather than with
        // marks nobody claims (a batch bought twice).
        setBatchTranscriptionJob(sessionId, {
            provider: 'gemini',
            jobName: submitted.batchJobName,
            submittedAt,
            model: batch.model,
            fileCount: submitted.keys.length,
            keys: submitted.keys,
            failedUploadKeys: submitted.failedKeys,
            uploadedFileNames: submitted.uploadedFileNames,
        });
        setBatchSubmitIntent(sessionId, null);
        // An upload failure is not terminal: it joins the same durable batch
        // cohort and receives the direct point retry once the batch resolves.
        for (const key of [...submitted.keys, ...submitted.failedKeys]) {
            updateRecordingStatus(key, 'QUEUED', null, note);
        }
        await job.updateData({
            ...job.data,
            batchJobName: submitted.batchJobName,
            batchSubmittedAt: submittedAt,
            batchKeys: submitted.keys,
            batchFailedUploadKeys: submitted.failedKeys,
            batchUploadedFiles: submitted.uploadedFileNames,
        });

        return parkForBatch(job, token);
    }

    const batchJobName = job.data.batchJobName;
    let mirror = getBatchTranscriptionJob(sessionId);
    if (mirror?.jobName !== batchJobName) mirror = null;
    let archivePayload: BatchResultArchivePayload | null = null;
    let archiveRef: BatchResultArchiveRef | undefined = mirror?.resultArchive;
    if (archiveRef) {
        try {
            archivePayload = await loadBatchResultArchive(archiveRef, sessionId, batchJobName);
            log.info(`Risultato batch ripreso dall'archivio verificato ${archiveRef.key}`, { sessionId });
        } catch (error) {
            // Keep Google's job as the second copy until every transcript is
            // durable. A missing/corrupt object can therefore be replaced from
            // the provider instead of forcing the table to pay again.
            log.warn(`Archivio batch non leggibile, ripiego sul job remoto: ${(error as Error).message}`, { sessionId });
            archivePayload = null;
        }
    }

    let batchJob = archivePayload?.batchJob;
    if (!batchJob) {
        try { batchJob = await pollBatch(batch.creds, batchJobName); }
        catch (error) { return handleBatchProviderError(error, job, token, batch); }
    }
    const state = batchJob.state;
    log.info(
        `${archivePayload ? 'Replay archivio' : 'Poll batch'} ${batchJobName}: ${state ?? 'stato sconosciuto'}`,
        { sessionId },
    );

    if (state === JobState.JOB_STATE_SUCCEEDED) {
        const note = batchSubmittedNote(batchJobName);
        // An adopted batch knows what was meant to go, not what the upload let
        // through: the responses carry each request's key, in order.
        if (mirror?.keysFromResponses) {
            const responses = batchJob.dest?.inlinedResponses ?? [];
            const answered = responses.map(entry => entry.metadata?.key)
                .filter((key): key is string => typeof key === 'string');
            if (answered.length === responses.length) {
                const intended = mirror.keys ?? [];
                mirror = {
                    ...mirror,
                    keys: answered,
                    failedUploadKeys: intended.filter(key => !answered.includes(key)),
                    keysFromResponses: false,
                };
                setBatchTranscriptionJob(sessionId, mirror);
            }
        }
        /*
         * Which fragments this batch is holding — asked of the batch itself.
         *
         * The QUEUED-plus-note marker is a proxy for that, and a restart erases
         * it: boot recovery pulls an in-flight fragment back to PENDING and
         * clears its note, so after a redeploy not one of the 496 files a paid
         * batch covered still looked like it belonged to that batch. The pass
         * would then finalize nothing, delete the archive it had just read, and
         * leave the next pass to submit the whole session to Gemini again — the
         * table billed twice for transcriptions it already owned.
         *
         * `keys` is the batch's own list, written when it was submitted and kept
         * in the session's mirror, which is exactly what survives a restart. The
         * marker stays as the fallback for a batch submitted before this existed.
         */
        // Its keys and the uploads it rejected: both belong to the cohort, and
        // the rejected ones are exactly the fragments owed a point retry.
        const covered = new Set([
            ...(mirror?.keys ?? job.data.batchKeys ?? []),
            ...(mirror?.failedUploadKeys ?? job.data.batchFailedUploadKeys ?? []),
        ]);
        const outstandingFiles = covered.size > 0
            ? pending.filter(r => covered.has(r.filename))
            : pending.filter(r => r.status === 'QUEUED' && r.error_log === note);
        const fallbackKeys = outstandingFiles
            .filter(recording => !job.data.batchFailedUploadKeys?.includes(recording.filename))
            .map(recording => recording.filename);
        const keys = mirror?.keys ?? job.data.batchKeys ?? fallbackKeys;

        // Archive and read back the raw provider payload before parsing even
        // one response. `retryResults` grows durably below after each paid
        // point retry, so a later failure never makes an earlier success cost
        // money twice.
        if (!archivePayload) {
            archivePayload = {
                schemaVersion: 1,
                batchJobName,
                capturedAt: Date.now(),
                batchJob,
                retryResults: {},
            };
            archiveRef = await saveBatchResultArchive(
                batch.creds.scope.guildId,
                sessionId,
                archivePayload,
            );
            mirror = {
                provider: 'gemini',
                jobName: batchJobName,
                submittedAt: mirror?.submittedAt ?? job.data.batchSubmittedAt ?? Date.now(),
                model: mirror?.model ?? batch.model,
                fileCount: mirror?.fileCount ?? keys.length,
                keys,
                failedUploadKeys: mirror?.failedUploadKeys ?? job.data.batchFailedUploadKeys ?? [],
                uploadedFileNames: mirror?.uploadedFileNames ?? job.data.batchUploadedFiles ?? [],
                resultArchive: archiveRef,
                batchUsageLogged: false,
            };
            setBatchTranscriptionJob(sessionId, mirror);
            log.info(
                `Payload batch archiviato e verificato: ${archiveRef.key} (${archiveRef.sizeBytes} byte, sha256=${archiveRef.sha256})`,
                { sessionId },
            );
        }

        const results = parseBatchResults(batchJob, keys, sessionId);
        const campaignId = getSessionCampaignId(sessionId);
        const locale = campaignId ? getCampaignLocale(campaignId) : 'it';
        const languageName = aiLanguageName(locale);

        // Usage belongs to the provider response, even when our parser cannot
        // turn that response into a transcript. Record paid work on the error
        // path too; otherwise a malformed batch would disappear from the cost
        // ledger precisely when diagnostics need it most. The parsed-result
        // fallback keeps tests and future SDK shapes that omit `dest` honest.
        const responseUsage = (batchJob.dest?.inlinedResponses ?? []).reduce(
            (total, entry) => ({
                input: total.input + (entry.response?.usageMetadata?.promptTokenCount ?? 0),
                output: total.output + generateContentOutputTokens(entry.response?.usageMetadata),
            }),
            { input: 0, output: 0 },
        );
        const parsedUsage = [...results.values()].reduce(
            (total, entry) => ({
                input: total.input + (entry.ok ? entry.result.usage.input : 0),
                output: total.output + (entry.ok ? entry.result.usage.output : 0),
            }),
            { input: 0, output: 0 },
        );
        const totalInput = responseUsage.input || parsedUsage.input;
        const totalOutput = responseUsage.output || parsedUsage.output;
        const verbosity = batchVerbosity(totalInput, totalOutput);
        if (verbosity !== null && verbosity > BATCH_VERBOSITY_ALARM) {
            log.warn(`Batch prolisso: ${verbosity.toFixed(2)} token scritti per token di audio (soglia ${BATCH_VERBOSITY_ALARM}): `
                + 'possibili allucinazioni, controlla «Da ascoltare»', { sessionId });
        }
        if (!mirror?.batchUsageLogged) {
            // Only remember «logged» if it was. Google has charged for this batch
            // either way, so a flag set over a no-op — which is what the monitor
            // does with no session to accumulate into — hides that charge from
            // the table's own ledger forever: no later pass would try again.
            const recorded = (totalInput > 0 || totalOutput > 0)
                ? monitor.logAIRequestWithCost(
                    SPEECH_TO_TEXT_PHASE, 'gemini', batch.model,
                    totalInput, totalOutput, 0, 0, false, BATCH_GEMINI_DISCOUNT,
                )
                : true;
            if (recorded) {
                mirror = { ...(mirror as BatchTranscriptionJobRecord), batchUsageLogged: true };
                setBatchTranscriptionJob(sessionId, mirror);
            } else {
                log.warn('Costo del batch non registrato: nessuna sessione attiva sul monitor', { sessionId });
            }
        }

        const successfulResults = keys
            .map(key => results.get(key))
            .filter((entry): entry is Extract<NonNullable<typeof entry>, { ok: true }> => entry?.ok === true);
        const allSuccessfulResultsAreEmpty = successfulResults.length > 0
            && successfulResults.every(entry => entry.result.segments.length === 0);
        const unusableBatch = keys.length >= MASS_EMPTY_BATCH_MIN_FILES && successfulResults.length === 0;
        const implausiblyEmptyBatch = keys.length >= MASS_EMPTY_BATCH_MIN_FILES
            && allSuccessfulResultsAreEmpty;

        if (unusableBatch || implausiblyEmptyBatch) {
            const reason = unusableBatch
                ? 'Gemini batch: nessun risultato utilizzabile'
                : `Gemini batch: tutte le ${keys.length} trascrizioni sono vuote nonostante il filtro vocale`;
            // Deliberately retain QUEUED state, provider job and verified
            // archive: the session is blocked, but its paid output is safe and
            // can be replayed after a parser/provider fix.
            throw new Error(reason);
        }

        const failedUploadKeys = new Set(
            mirror?.failedUploadKeys ?? job.data.batchFailedUploadKeys ?? [],
        );
        const retryFiles = outstandingFiles.filter(recording => {
            if (archivePayload!.retryResults[recording.filename]) return false;
            if (archivePayload!.retryFailures?.[recording.filename]) return false;
            const entry = results.get(recording.filename);
            return failedUploadKeys.has(recording.filename) || !entry || !entry.ok;
        });
        const cohortSize = keys.length + failedUploadKeys.size;
        if (!canRetryPointwise(retryFiles.length, cohortSize)) {
            throw new Error(
                `GEMINI_BATCH_POINT_RETRY_GUARD: ${retryFiles.length}/${cohortSize} file falliti; `
                + `limite ${MAX_POINT_RETRY_FILES} e ${(MAX_POINT_RETRY_RATIO * 100).toFixed(0)}%`,
            );
        }

        // Bound here because the retry below runs inside a callback, where a `let`
        // loses the narrowing this block already established.
        const archive = archivePayload;

        for (const recording of retryFiles) {
            // The same chain the batch submission applied. Without it a retry would
            // send Gemini a different audio from the one the batch failed on, which
            // is the one thing a retry must not do.
            await withCleanedAudio(recording.filepath, async (audioPath) => {
            let recovered: GeminiTranscriptionResult | null = null;
            let lastError: Error | null = null;
            for (let attempt = 1; attempt <= POINT_RETRY_ATTEMPTS && !recovered; attempt++) {
                try {
                    const result = await transcribeWithGemini(
                        batch.creds,
                        audioPath,
                        batch.model,
                        languageName,
                    );
                    if (result.segments.length === 0) {
                        throw new Error('Gemini diretto ha restituito zero segmenti su audio con voce');
                    }
                    recovered = result;
                    monitor.logAIRequestWithCost(
                        SPEECH_TO_TEXT_PHASE, 'gemini', batch.model,
                        result.usage.input, result.usage.output, 0, 0, false,
                    );
                    archive.retryResults[recording.filename] = { source: 'gemini', result };
                    log.info(`Retry Gemini riuscito per ${recording.filename} al tentativo ${attempt}`, { sessionId });
                } catch (error) {
                    const classified = classifyProviderError('gemini', error);
                    if (classified.retryable || classified.actionableByUser) {
                        return handleBatchProviderError(error, job, token, batch, 'point');
                    }
                    lastError = error as Error;
                    log.warn(
                        `Retry Gemini ${attempt}/${POINT_RETRY_ATTEMPTS} fallito per ${recording.filename}: ${lastError.message}`,
                        { sessionId },
                    );
                    if (attempt < POINT_RETRY_ATTEMPTS) await sleep(POINT_RETRY_BACKOFF_MS * attempt);
                }
            }

            if (!recovered) {
                const remote = resolveRemoteMachine(batch.creds.scope);
                if (remote) {
                    try {
                        recovered = await transcribeWithRemoteWhisper(
                            remote,
                            audioPath,
                            sessionId,
                            recording.filename,
                            whisperLanguage(locale),
                            locale,
                            batch.creds.scope.guildId,
                        );
                        archive.retryResults[recording.filename] = { source: 'remote', result: recovered };
                    } catch (error) {
                        lastError = error as Error;
                        log.warn(`Fallback Whisper non disponibile per ${recording.filename}: ${lastError.message}`, { sessionId });
                    }
                }
            }

            if (!recovered) {
                // Abandoning one fragment, not the session. `canRetryPointwise`
                // above already refused the batch unless the failures fit in
                // ≤25 files and ≤10% of the cohort, so whatever reaches here is
                // loss the session survives — the finalize loop marks it ERROR,
                // which is a terminal state the orchestrator accepts, exactly
                // as the mix tolerates a fragment it could not read. Throwing
                // here killed the job for the other 495 files, and abandoned
                // the retries of the fragments queued behind this one.
                log.warn(
                    `Fragment left unrecovered, marking it ERROR and carrying on: ${recording.filename}: `
                    + `${lastError?.message ?? 'no result'}`,
                    { sessionId },
                );
                // Written down like a success: these attempts were paid for,
                // and a restart before the finalize loop would buy them again.
                archive.retryFailures = { ...archive.retryFailures, [recording.filename]: lastError?.message ?? 'no result' };
                archiveRef = await saveBatchResultArchive(batch.creds.scope.guildId, sessionId, archive);
                mirror = { ...(mirror as BatchTranscriptionJobRecord), resultArchive: archiveRef };
                setBatchTranscriptionJob(sessionId, mirror);
                return;
            }

            archiveRef = await saveBatchResultArchive(
                batch.creds.scope.guildId,
                sessionId,
                archive,
            );
            mirror = { ...(mirror as BatchTranscriptionJobRecord), resultArchive: archiveRef };
            setBatchTranscriptionJob(sessionId, mirror);
            }, { sessionId, file: recording.filename });
        }

        const resolved = outstandingFiles.map(recording => {
            const retried = archive.retryResults[recording.filename]?.result;
            const entry: BatchResultEntry | undefined = retried
                ? { ok: true, result: retried }
                : results.get(recording.filename);
            return { recording, result: entry?.ok ? entry.result : null };
        });
        const unrecovered = resolved.filter(item => !item.result);

        // Some fragments lost is a session with holes; every fragment lost is
        // not a session at all. The small-cohort case is the one that makes
        // this necessary: under ten files `canRetryPointwise` waves through a
        // 100% failure, which no ratio guard above catches. Decided before
        // anything is written, because blocking has to leave the recordings
        // QUEUED and the paid batch replayable.
        if (unrecovered.length === resolved.length && resolved.length > 0) {
            // Blocked so it can be replayed after a fix, and that replay has to
            // be free to try these again.
            if (archive.retryFailures) {
                delete archive.retryFailures;
                archiveRef = await saveBatchResultArchive(batch.creds.scope.guildId, sessionId, archive);
                setBatchTranscriptionJob(sessionId, { ...(mirror as BatchTranscriptionJobRecord), resultArchive: archiveRef });
            }
            throw new Error(
                `GEMINI_BATCH_POINT_RETRY_FAILED: ${unrecovered[0].recording.filename}: nessun risultato`,
            );
        }

        for (const { recording, result } of resolved) {
            if (!result) {
                updateRecordingStatus(
                    recording.filename, 'ERROR', null,
                    `GEMINI_BATCH_UNRECOVERED_RESULT: ${recording.filename}`,
                );
                continue;
            }
            await finalizeTranscription({
                sessionId,
                fileName: recording.filename,
                campaignId,
                userId: recording.user_id,
                segments: result.segments,
            });
        }

        if (unrecovered.length > 0) {
            log.warn(
                `${unrecovered.length}/${resolved.length} fragments marked ERROR: transcribed session is incomplete`,
                { sessionId },
            );
        }

        // Before the cleanup, while the fragments are still on disk. Never fails the batch:
        // the words are already saved, and a second opinion that cannot be had leaves the doubts as they are.
        await askForSecondOpinion(sessionId, resolveRemoteMachine(batch.creds.scope), locale, batch.creds.scope.guildId)
            .catch(error => log.warn(`Second opinion skipped: ${(error as Error).message}`, { sessionId }));

        await cleanupBatch(batch.creds, {
            batchJobName,
            uploadedFileNames: mirror?.uploadedFileNames ?? job.data.batchUploadedFiles ?? [],
        });

        setBatchTranscriptionJob(sessionId, null);
        await job.updateData({
            ...job.data,
            batchJobName: undefined,
            batchSubmittedAt: undefined,
            batchKeys: undefined,
            batchFailedUploadKeys: undefined,
            batchUploadedFiles: undefined,
        });
        if (archiveRef) {
            await deleteBatchResultArchive(archiveRef, sessionId)
                .catch(error => log.warn(`Pulizia archivio batch fallita (non bloccante): ${error}`, { sessionId }));
        }
        return;
    }

    if (state === JobState.JOB_STATE_FAILED || state === JobState.JOB_STATE_CANCELLED
        || state === JobState.JOB_STATE_EXPIRED) {
        const note = batchSubmittedNote(batchJobName);
        const reason = `Gemini batch ${state}: ${batchJob.error?.message ?? 'nessun dettaglio'}`;
        for (const recording of pending) {
            if (recording.status === 'QUEUED' && recording.error_log === note) {
                updateRecordingStatus(recording.filename, 'ERROR', null, reason);
            }
        }
        log.error(`Batch ${batchJobName} terminato in ${state}`, { sessionId });

        await cleanupBatch(batch.creds, {
            batchJobName,
            uploadedFileNames: mirror?.uploadedFileNames ?? job.data.batchUploadedFiles ?? [],
        });
        setBatchTranscriptionJob(sessionId, null);
        await job.updateData({
            ...job.data,
            batchJobName: undefined,
            batchSubmittedAt: undefined,
            batchKeys: undefined,
            batchFailedUploadKeys: undefined,
            batchUploadedFiles: undefined,
        });
        throw new Error(reason);
    }

    // JOB_STATE_QUEUED / JOB_STATE_PENDING / JOB_STATE_RUNNING — still working.
    return parkForBatch(job, token);
}
