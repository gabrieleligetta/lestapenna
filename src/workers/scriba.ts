/**
 * Scriba - Audio Transcription Worker Logic
 */

import { Job } from 'bullmq';
import * as fs from 'fs';
import { localNodeAxios as localNode } from '../bard/ai/localTransport';
import {
    updateRecordingStatus,
    getRecording,
    getSessionCampaignId,
} from '../db';
import { enqueueCorrection, finalizeTranscription, hasTranscriptSegments, parseOpenAiTranscript, parseStoredTranscriptSegments } from './shared';
import { recordingRepository } from '../db/repositories/RecordingRepository';
import {
    cleanForTranscription,
    convertPcmToWav,
    hasNoVoice,
    isBelowSpeechFloor,
    probeAudioLevels,
    probeVoicing,
    probeVoiceNet,
    transcriptionAudioPath,
    withCleanedAudio,
} from '../services/audioConvert';
import {
    downloadFromOracle,
    getPresignedUrl,
    withTemporaryAudioLink
} from '../services/backup';
import { monitor } from '../monitor';
import { sessionPhaseManager } from '../services/SessionPhaseManager';

import { ensureTableMachineAwake } from '../services/wake/machine';
import { isFinalAttempt } from './retryState';
import { logger } from '../utils/logger';
import { aiLanguageName, getCampaignLocale, speechContextPrompt, whisperLanguage, type Locale } from '../i18n';
import { transcribeWithGemini } from '../bard/geminiNativeTranscribe';
import { transcribeWithRemoteWhisper } from '../bard/remoteWhisperTranscribe';
import { runWithSessionScope } from '../bard/ai/scope';
import { isRawSegmentKey, MIN_USEFUL_SEGMENT_BYTES } from '../services/segmentSink';
import { currentAiScope, requireAiScope } from '../bard/ai/ambientScope';
import { gpuLeaseHeaders } from '../bard/ai/gpuLease';
import {
    presignedTtlSeconds,
    rememberRemoteAsrCapacity,
    resolveTranscription,
    resolveRemoteMachine,
    type ResolvedCloudTranscription,
    type ResolvedRemoteTranscription,
} from '../bard/ai/transcription';
import { createProviderClient } from '../bard/ai/providerFactory';
import {
    asProviderCallError,
    classifyProviderError,
    ProviderCallError,
    redactKeyLike,
} from '../bard/ai/providerErrors';
import { SPEECH_TO_TEXT_PHASE } from '../services/sessionCostEstimator';
import { flagCredential } from '../bard/ai/credentials';
import { isCredentialFailure, ResourceDependencyBlockedError } from '../services/resourceProtection';
import type { AiScope } from '../bard/ai/types';
import {
    delayCloudTranscriptionRetry,
    isIndefinitelyRetryableTranscriptionError,
} from './transcriptionRetry';

const log = logger('Scriba');

/** How often an outstanding call to the table's PC says it is still outstanding. */
const REMOTE_WAIT_LOG_INTERVAL_MS = 60_000;

// --- HELPER FUNCTIONS EXPORT ---

/**
 * Asks the table's PC to free its VRAM.
 *
 * Without a scope it reaches **nobody**: this function used to talk to the one
 * PC configured in the environment, and on an instance with several tables it
 * would have unloaded the model from someone else's computer.
 */
export async function notifyRemoteModelUnload(scope?: AiScope): Promise<void> {
    const resolved = resolveTranscription(scope ?? currentAiScope() ?? { guildId: '' });
    if (resolved.engine !== 'remote') return;

    try {
        log.info('Invio segnale di unload modello al PC del tavolo...');
        const response = await localNode.post(
            `${resolved.remote.url}/unload`,
            { unload: true },
            { timeout: 10000, headers: resolved.remote.authHeaders },
        );
        if (response.data?.status !== 'unloaded') log.warn('Risposta inattesa dal remoto per unload');
    } catch (e: any) {
        log.warn(`Impossibile inviare segnale unload: ${e.message}`);
    }
}

export async function unloadTranscriptionModels(scope?: AiScope): Promise<void> {
    await Promise.allSettled([notifyRemoteModelUnload(scope)]);
}

/**
 * Is the table's PC answering? If it is off and has Wake-on-LAN configured,
 * switch it on and wait for it to come back up.
 */
type RemoteHealthResult =
    | { reachable: true }
    | { reachable: false; reason: string };

async function checkRemoteHealth(remote: ResolvedRemoteTranscription): Promise<RemoteHealthResult> {
    // The shared gate: it health-checks, and switches the machine on if the
    // table configured Wake-on-LAN. Every other consumer of that computer now
    // goes through the same one, so a retry hours later finds it awake too.
    const guildId = currentAiScope()?.guildId;
    const state = await ensureTableMachineAwake(remote, guildId);
    if (!state.awake) return { reachable: false, reason: `${state.reason}: ${state.detail}` };

    // The health body carries how many files that machine takes at once — the
    // number nothing on this side can work out — and it is free here.
    if (guildId && state.health) rememberRemoteAsrCapacity(guildId, remote.url, state.health);
    return { reachable: true };
}

/**
 * Transcribes on the table's PC.
 *
 * The file does not travel inside the request: a presigned URL is generated and
 * the PC downloads it itself. If it does not answer, the error propagates — the
 * audio stays saved and the session can be reprocessed.
 */
async function transcribeRemote(
    remote: ResolvedRemoteTranscription,
    localPath: string,
    sessionId: string,
    fileName: string,
    language: string,
    locale: Locale,
): Promise<any> {
    // Not «is it FLAC»: «is it a segment we recorded». The raw segment is in the
    // bucket under its own key, but what travels to the table's PC is the FILTERED
    // copy, which is not — so it needs a temporary upload. Anything else reaching
    // here is already stored under the name it has.
    const isRawSegment = isRawSegmentKey(fileName);

    // Health check before the upload: avoids pushing a file to Oracle that
    // nobody will download.
    const health = await checkRemoteHealth(remote);
    if (!health.reachable) {
        throw new Error(`TRANSCRIPTION_UNAVAILABLE: ${health.reason}`);
    }

    // `withTemporaryAudioLink` owns both halves of the first case, in one place
    // shared with the batch fallback.
    const send = (presignedUrl: string) => postToTable(presignedUrl);

    async function postToTable(presignedUrl: string) {
        const startRemote = Date.now();

        // A call queued behind another table's session and a call wedged on a
        // dead socket look identical from here: both are silence. This is the
        // only thing that tells them apart while it is happening — without it
        // the pipeline waits three quarters of an hour without a line of log,
        // which is exactly how a deadlock cost an afternoon.
        const stillWaiting = setInterval(() => {
            log.info(
                `In attesa del PC del tavolo da ${Math.round((Date.now() - startRemote) / 1000)}s: ${fileName}`,
                { sessionId },
            );
        }, REMOTE_WAIT_LOG_INTERVAL_MS);

        try {
            const response = await localNode.post(
                `${remote.url}/transcribe`,
                // `model` omitted when the table did not choose one: the PC then
                // uses whatever its own WHISPER_MODEL says, which is what every
                // existing install already does.
                {
                    fileUrl: presignedUrl,
                    language,
                    // What the recording is about, in the language being spoken.
                    // It belongs to us: that machine is a generic speech server and
                    // must not carry a sentence about spells and dungeons.
                    initialPrompt: speechContextPrompt(locale),
                    ...(remote.model ? { model: remote.model } : {}),
                },
                {
                    timeout: remote.timeoutMs,
                    headers: {
                        'Content-Type': 'application/json',
                        ...remote.authHeaders,
                        // Carrying the session's lease: the card is already ours for
                        // the whole session, and this both proves it and renews it,
                        // so the pipeline needs no separate heartbeat while
                        // fragments keep flowing.
                        ...gpuLeaseHeaders(),
                    },
                },
            );

            if (response.data && !response.data.error) {
                log.info(`PC del tavolo completato in ${((Date.now() - startRemote) / 1000).toFixed(1)}s`);
                return response.data;
            }
            throw new Error(response.data?.error || 'Remote returned error');
        } finally {
            clearInterval(stillWaiting);
        }
    }

    const linkTtl = presignedTtlSeconds(remote.timeoutMs);

    try {
        if (isRawSegment) {
            log.info('Uploading filtered Opus for remote transcription...');
            return await withTemporaryAudioLink(localPath, sessionId, linkTtl, send);
        }

        const presignedUrl = await getPresignedUrl(fileName, sessionId, linkTtl);
        if (!presignedUrl) {
            throw new Error('TRANSCRIPTION_UNAVAILABLE: impossibile generare la presigned URL');
        }
        return await send(presignedUrl);

    } catch (error: any) {
        const isTimeout = error.code === 'ECONNABORTED' || error.message?.includes('timeout');
        const isNetworkError = ['ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH'].includes(error.code);

        if (isTimeout) {
            throw new Error(`TRANSCRIPTION_UNAVAILABLE: timeout PC del tavolo dopo ${remote.timeoutMs / 1000}s`);
        }
        if (isNetworkError) {
            throw new Error('TRANSCRIPTION_UNAVAILABLE: PC del tavolo non raggiungibile (rete)');
        }
        // The machine says which stage it failed at — downloading, normalising,
        // transcribing. Three different faults, and only one of them is ours:
        // dropping it here is what made "it did not answer" the only diagnosis
        // available for twenty minutes.
        const remoteError = error.response?.data?.error;
        if (remoteError) {
            const stage = error.response?.data?.stage;
            throw new Error(`PC del tavolo: ${remoteError}${stage ? ` (fase: ${stage})` : ''}`);
        }
        throw error;
    }
}

/**
 * Transcribes with a cloud model, on the table's own key.
 *
 * **The whole file is uploaded.** That is the difference from the table's PC,
 * which — being our own software — accepts a presigned URL and downloads the
 * file itself: no cloud provider offers the same, so here the audio goes
 * through the bot.
 *
 * Two paths, for two different ways of understanding transcription — and the
 * table picks between them based on which key it already holds.
 */
async function transcribeCloud(
    cloud: ResolvedCloudTranscription,
    localPath: string,
    language: string,
    locale: Locale,
): Promise<any> {
    const startCloud = Date.now();

    try {
        const result = cloud.provider === 'gemini'
            ? await transcribeCloudGemini(cloud, localPath, locale)
            : await transcribeCloudOpenAi(cloud, localPath, language);

        log.info(`Trascrizione cloud completata in ${((Date.now() - startCloud) / 1000).toFixed(1)}s`);
        return result;

    } catch (error) {
        const classified = classifyProviderError(cloud.provider, error);
        const safeClassification = {
            ...classified,
            raw: redactKeyLike(classified.raw),
        };
        if (classified.kind === 'QUOTA_EXHAUSTED' || classified.kind === 'AUTH_FAILED') {
            flagCredential(cloud.creds, classified.kind, safeClassification.raw);
        }
        throw new ProviderCallError(safeClassification, cloud.model, error);
    }
}

/** Endpoint dedicato: timestamp in secondi frazionari, la resa migliore. */
async function transcribeCloudOpenAi(
    cloud: ResolvedCloudTranscription,
    localPath: string,
    language: string,
): Promise<any> {
    const client = createProviderClient(cloud.creds);
    const response: any = await client.audio.transcriptions.create({
        file: fs.createReadStream(localPath) as any,
        model: cloud.model,
        language,
        // The pipeline works on timed segments: flat text would lose who spoke
        // and when, which is half the value of the transcription of a
        // session.
        response_format: 'verbose_json',
    });

    return parseOpenAiTranscript(response);
}

/**
 * A general-purpose model with structured output.
 *
 * It exists so that a table on Gemini can use **one key for the whole flow**
 * instead of opening an OpenAI account just for transcription. It also costs
 * less — audio is worth 32 tokens per second — at the price of per-second
 * rather than fractional timestamps.
 */
async function transcribeCloudGemini(
    cloud: ResolvedCloudTranscription,
    localPath: string,
    locale: Locale,
): Promise<any> {
    // The language name spelled out, not the ISO code: here we are talking to a
    // general-purpose model in natural language, not to an endpoint.
    const result = await transcribeWithGemini(
        cloud.creds, localPath, cloud.model, aiLanguageName(locale),
    );

    // `speechToText`, not `transcription`: that name belongs to the phase that
    // *corrects* the transcript, which logs here too. Sharing one bucket made
    // the per-phase calibration average audio tokens together with correction
    // tokens — two quantities with nothing to do with each other.
    monitor.logAIRequestWithCost(
        SPEECH_TO_TEXT_PHASE, 'gemini', cloud.model,
        result.usage.input, result.usage.output, 0, 0, false,
    );
    return { segments: result.segments };
}

/**
 * Transcribes with whichever engine the table chose.
 *
 * This per-file worker never crosses routes. The batch orchestrator has its own
 * separately bounded recovery policy after archiving the provider result; it
 * does not pass through this function.
 */
async function transcribe(
    localPath: string,
    sessionId: string,
    fileName: string,
    language: string,
    locale: Locale,
): Promise<any> {
    const resolved = resolveTranscription(requireAiScope());

    if (resolved.engine === 'remote') {
        return transcribeRemote(resolved.remote, localPath, sessionId, fileName, language, locale);
    }
    if (resolved.engine === 'cloud') {
        return transcribeCloud(resolved.cloud, localPath, language, locale);
    }
    if (resolved.engine === 'batch') {
        // Never reached in practice — `sessionProcessing.ts` routes batch-engine
        // sessions to `sessionBatchTranscription.ts` and never enqueues a
        // per-file `audio-processing` job for them. This guards the one path
        // that could still land here: the admin debug command, which enqueues
        // one such job directly regardless of engine.
        throw new Error(
            'TRANSCRIPTION_BATCH_ENGINE: il motore batch non ha un percorso per singolo file — '
            + 'viene orchestrato solo dalla session processing, non dal worker Scriba.',
        );
    }
    throw new Error(
        `TRANSCRIPTION_NOT_CONFIGURED: questo tavolo non ha un motore di trascrizione (${resolved.reason})`,
    );
}

/** A corrupt saved hand-off gets a bounded, restart-safe recovery of its own. */
async function recoverCorruptTranscript(job: Job, token?: string): Promise<{ status: string; reason?: string }> {
    const { sessionId, fileName, filePath, userId } = job.data;
    const current = recordingRepository.getRecording(fileName);
    if (!current || current.is_manual === 1 || current.status === 'PROCESSED' || current.status === 'SKIPPED') {
        return { status: 'already_done' };
    }
    const campaignId = getSessionCampaignId(sessionId);
    const saved = parseStoredTranscriptSegments(current.transcription_text);
    if (saved) {
        recordingRepository.completeTranscriptRecovery(fileName);
        await enqueueCorrection({ sessionId, fileName, segments: saved, campaignId, userId });
        return { status: 'recovered_to_correction' };
    }
    if (current.transcript_recovery_state !== 'needed') return { status: 'already_done' };

    if (!fs.existsSync(filePath) && !await downloadFromOracle(fileName, filePath, sessionId)) {
        recordingRepository.exhaustTranscriptRecovery(fileName, 'TRANSCRIPT_RECOVERY_EXHAUSTED: audio unavailable');
        return { status: 'failed', reason: 'audio_unavailable' };
    }

    const locale = campaignId ? getCampaignLocale(campaignId) : 'it';
    const language = whisperLanguage(locale);
    const scope = requireAiScope();
    let resolved: ReturnType<typeof resolveTranscription> | null = null;
    try { resolved = resolveTranscription(scope); }
    catch (error) {
        if (error instanceof ResourceDependencyBlockedError) {
            log.warn(`Recupero ASR in attesa della risorsa per ${fileName}: ${error.message}`, { sessionId });
            return { status: 'retry_pending' };
        }
        log.warn(`Motore primario non disponibile per ${fileName}: ${(error as Error).message}`, { sessionId });
    }

    // A legacy PCM source needs its header before either engine can read it.
    const isPcm = filePath.toLowerCase().endsWith('.pcm');
    const preparedPath = isPcm ? `${filePath}.recovery.wav` : filePath;
    const onAudio = async <T>(work: (audioPath: string) => Promise<T>): Promise<T> => {
        try {
            if (isPcm) await convertPcmToWav(filePath, preparedPath);
            return await withCleanedAudio(preparedPath, work, { sessionId, file: fileName });
        }
        finally { if (isPcm) { try { fs.unlinkSync(preparedPath); } catch { /* already gone */ } } }
    };
    const finish = async (segments: unknown) => {
        if (!hasTranscriptSegments(segments)) throw new Error('TRANSCRIPT_RECOVERY_EMPTY: no valid segments');
        const result = await finalizeTranscription({ sessionId, fileName, campaignId, userId, segments });
        recordingRepository.completeTranscriptRecovery(fileName);
        return result;
    };

    if (resolved?.engine && recordingRepository.claimTranscriptRecoveryAttempt(fileName)) {
        updateRecordingStatus(fileName, 'PROCESSING');
        let segments: unknown;
        try {
            if (resolved.engine === 'batch') {
                const batch = resolved.batch;
                const result = await onAudio(audioPath => transcribeWithGemini(
                    batch.creds, audioPath, batch.model, aiLanguageName(locale),
                ));
                monitor.logAIRequestWithCost(SPEECH_TO_TEXT_PHASE, 'gemini', batch.model,
                    result.usage.input, result.usage.output, 0, 0, false);
                segments = result.segments;
            } else {
                const result = await onAudio(audioPath => resolved.engine === 'remote'
                    ? transcribeRemote(resolved.remote, audioPath, sessionId, fileName, language, locale)
                    : transcribeCloud(resolved.cloud, audioPath, language, locale));
                if (result.error) throw new Error(result.error);
                segments = result.segments;
            }
            if (!hasTranscriptSegments(segments)) throw new Error('TRANSCRIPT_RECOVERY_EMPTY: no valid segments');
        } catch (error) {
            const provider = resolved.engine === 'batch' ? 'gemini'
                : resolved.engine === 'cloud' ? resolved.cloud.provider : null;
            const model = resolved.engine === 'batch' ? resolved.batch.model
                : resolved.engine === 'cloud' ? resolved.cloud.model : null;
            const providerError = provider && model ? asProviderCallError(provider, model, error) : null;
            if (providerError && (providerError.kind === 'RATE_LIMITED' || isCredentialFailure(providerError))) {
                if (resolved.engine === 'batch'
                    && (providerError.kind === 'AUTH_FAILED' || providerError.kind === 'QUOTA_EXHAUSTED')) {
                    flagCredential(resolved.batch.creds, providerError.kind, redactKeyLike(providerError.classification.raw));
                }
                recordingRepository.releaseTranscriptRecoveryAttempt(fileName);
                updateRecordingStatus(fileName, 'TRANSCRIBED', null, 'TRANSCRIPT_RECOVERY_RETRY');
                return delayCloudTranscriptionRetry(job, token, providerError, plan => {
                    if (plan.provider === 'gemini' && plan.quotaWindow === 'day') {
                        recordingRepository.setDailyTranscriptionRetryAt(fileName, plan.retryAt);
                    }
                    log.warn(`Recupero ASR in attesa per ${fileName}: ${plan.kind}, ${Math.ceil(plan.delayMs / 1000)}s`,
                        { sessionId });
                });
            }
            log.warn(`Recupero ASR fallito per ${fileName}: ${(error as Error).message}`, { sessionId });
            updateRecordingStatus(fileName, 'TRANSCRIBED', null, 'TRANSCRIPT_RECOVERY_RETRY');
            if ((recordingRepository.getRecording(fileName)?.transcript_recovery_attempts ?? 0) < 2) {
                return { status: 'retry_pending' };
            }
        }
        if (segments && hasTranscriptSegments(segments)) return finish(segments);
    }

    // The companion is a separate last chance for cloud/batch sessions. The
    // remote engine has already had its two attempts on that same machine.
    const remote = resolved?.engine === 'remote' ? null : resolveRemoteMachine(scope);
    if (remote && recordingRepository.claimTranscriptRemoteFallback(fileName)) {
        updateRecordingStatus(fileName, 'PROCESSING');
        let segments: unknown;
        try {
            const result = await onAudio(audioPath => transcribeWithRemoteWhisper(
                remote, audioPath, sessionId, fileName, language, locale, scope.guildId,
            ));
            segments = result.segments;
            if (!hasTranscriptSegments(segments)) throw new Error('TRANSCRIPT_RECOVERY_EMPTY: companion returned no valid segments');
        } catch (error) {
            log.warn(`Fallback companion fallito per ${fileName}: ${(error as Error).message}`, { sessionId });
        }
        if (segments && hasTranscriptSegments(segments)) return finish(segments);
    }

    recordingRepository.exhaustTranscriptRecovery(fileName,
        'TRANSCRIPT_RECOVERY_EXHAUSTED: primary ASR and companion unavailable');
    return { status: 'failed', reason: 'recovery_exhausted' };
}

// --- PROCESSOR ---

const runScribaJob = async (job: Job, token?: string) => {
    const { sessionId, fileName, filePath, userId } = job.data;

    if (job.data.transcriptRecovery) {
        try { return await recoverCorruptTranscript(job, token); }
        catch (error) {
            if (recordingRepository.getRecording(fileName)?.status === 'PROCESSING') {
                updateRecordingStatus(fileName, 'TRANSCRIBED', null, 'TRANSCRIPT_RECOVERY_RETRY');
            }
            throw error;
        }
    }

    const campaignId = getSessionCampaignId(sessionId);
    const startJob = Date.now();
    const waitTime = startJob - job.timestamp;

    // Idempotenza & Recupero "Buco Nero"
    const currentRecording = getRecording(fileName);

    if (currentRecording) {
        if (currentRecording.status === 'PROCESSED' || currentRecording.status === 'SKIPPED') {
            log.info(`File ${fileName} già elaborato (stato: ${currentRecording.status}). Salto.`, { sessionId });
            monitor.logJobProcessed(waitTime, job.attemptsMade);
            return { status: 'already_done', reason: currentRecording.status };
        }

        if (currentRecording.status === 'TRANSCRIBED') {
            log.warn(`File ${fileName} trovato in stato TRANSCRIBED. Tento recupero verso coda correzione...`, { sessionId });
            try {
                const segments = JSON.parse(currentRecording.transcription_text || '[]');
                if (segments.length > 0) {
                    await enqueueCorrection({ sessionId, fileName, segments, campaignId, userId });
                    log.info(`Recupero riuscito: ${fileName} ri-accodato per correzione.`, { sessionId });
                    monitor.logJobProcessed(waitTime, job.attemptsMade);
                    return { status: 'recovered_to_correction' };
                } else {
                    log.warn('Correzione disabilitata, ma file in limbo. Procedo con logica standard.', { sessionId });
                }
            } catch (e) {
                log.error(`Errore recupero JSON per ${fileName}, procedo con ritrascrizione.`, { sessionId });
            }
        }
    }

    log.info(`Inizio trascrizione: ${fileName}`, { sessionId });
    updateRecordingStatus(fileName, 'PROCESSING');

    // Set session phase to TRANSCRIBING (only if not already further along)
    sessionPhaseManager.enterTranscribing(sessionId);

    // Outside the try: every early return below has to leave the disk as it found it.
    let cleanedPath: string | null = null;

    try {
        if (!fs.existsSync(filePath)) {
            log.warn(`File non trovato localmente: ${fileName}. Tento ripristino dal Cloud...`, { sessionId });
            const success = await downloadFromOracle(fileName, filePath, sessionId);
            if (!success) {
                log.error(`File non trovato nemmeno su Oracle: ${fileName}`, { sessionId });
                updateRecordingStatus(fileName, 'ERROR', null, 'File non trovato su disco né su Cloud');
                monitor.logError('Worker', `File non trovato: ${fileName}`);
                monitor.logJobFailed();
                return { status: 'failed', reason: 'file_not_found' };
            }
        }

        const stats = fs.statSync(filePath);
        if (stats.size < MIN_USEFUL_SEGMENT_BYTES) {
            log.info(`File ${fileName} scartato (troppo piccolo: ${stats.size} bytes)`, { sessionId });
            updateRecordingStatus(fileName, 'SKIPPED', null, 'File troppo piccolo');
            monitor.logJobProcessed(waitTime, job.attemptsMade);
            return { status: 'skipped', reason: 'too_small' };
        }

        // The chain the capture stopped applying, applied here.
        //
        // Before the probes, not after: their thresholds were measured on filtered
        // production fragments (-40 dB peak floor, the voicing correlation), and
        // judging raw audio by them would skip real speech that merely had not been
        // normalized yet. Legacy raw `.pcm` is excluded — it carries no header for a
        // plain `-i`, and `convertPcmToWav` below already normalizes it.
        const isLegacyPcm = filePath.toLowerCase().endsWith('.pcm');
        let audioPath = filePath;
        if (!isLegacyPcm) {
            try {
                const target = transcriptionAudioPath(filePath);
                await cleanForTranscription(filePath, target, { sessionId, file: fileName });
                cleanedPath = target;
                audioPath = target;
            } catch (err) {
                // A worse transcription beats no transcription: the raw file still
                // holds everything that was said.
                log.warn(`Catena di filtri fallita per ${fileName}, uso il grezzo: ${(err as Error).message}`, { sessionId });
            }
        }

        // What the audio actually holds, measured before any engine is paid to listen to it.
        // A fragment with nothing audible in it does not come back empty from a transcription
        // model: it comes back with an invented sentence, because filling a void is what these
        // models do. The one line of log per file, kept or skipped, is what lets the thresholds be
        // retuned on a real session instead of from memory.
        const levels = await probeAudioLevels(audioPath);
        if (levels) {
            log.info(
                `Sonda audio ${fileName}: ${levels.durationSec.toFixed(1)}s, parlato ${levels.speechSec.toFixed(1)}s, picco ${levels.maxDb} dB`,
                { sessionId },
            );
        }
        if (isBelowSpeechFloor(levels)) {
            // Measured even when thrown away, so the dataset knows what a discarded fragment sounded like.
            recordingRepository.saveAudioProbe(fileName, {
                durationSec: levels!.durationSec, speechSec: levels!.speechSec, voicedSec: 0,
            });
            log.info(`File ${fileName} scartato (nessun parlato udibile: picco ${levels!.maxDb} dB)`, { sessionId });
            updateRecordingStatus(fileName, 'SKIPPED', null, 'Audio senza parlato udibile');
            monitor.logJobProcessed(waitTime, job.attemptsMade);
            return { status: 'skipped', reason: 'no_audible_speech' };
        }

        // Loud is not the same as spoken. A door, a chair or a knock passes the level gate and
        // still makes a model write a sentence — one such fragment produced 405 characters of a
        // cooking show. This asks the only question that separates them: is there a voice in here?
        const voice = await probeVoicing(audioPath);
        // On the original, as the thresholds were measured: a legacy .pcm has no header to decode.
        const vadMax = await probeVoiceNet(isLegacyPcm ? audioPath : filePath);
        // Written down now, because the file is deleted a few lines below and the
        // doubt about the words is raised later, in `finalizeTranscription`.
        if (levels) {
            recordingRepository.saveAudioProbe(fileName, {
                durationSec: levels.durationSec, speechSec: levels.speechSec, voicedSec: voice?.voicedSec ?? 0,
                ...(vadMax !== null ? { vadMax } : {}),
            });
        }
        if (hasNoVoice(voice, vadMax)) {
            log.info(`File ${fileName} scartato (nessuna voce umana: solo rumore)`, { sessionId });
            updateRecordingStatus(fileName, 'SKIPPED', null, 'Audio senza voce umana');
            monitor.logJobProcessed(waitTime, job.attemptsMade);
            return { status: 'skipped', reason: 'no_voice' };
        }

        let transcriptionPath = audioPath;
        const isPcm = isLegacyPcm;

        if (isPcm) {
            const wavPath = filePath.replace('.pcm', '.wav');
            log.info(`Conversione in WAV (Legacy PCM): ${fileName}`, { sessionId });
            await convertPcmToWav(filePath, wavPath);
            transcriptionPath = wavPath;
        }

        // Transcription language = the campaign's language (guild config, default it/en)
        const locale = campaignId ? getCampaignLocale(campaignId) : 'it';
        const language = whisperLanguage(locale);
        const result = await transcribe(transcriptionPath, sessionId, fileName, language, locale);

        if (result.error) {
            log.error(`Errore Whisper per ${fileName}: ${result.error}`, { sessionId });
            throw new Error(result.error);
        }

        // The original is the recovery source for both archive upload and
        // transcription. Retention removes it only after the session is stable
        // and a remote copy has been confirmed; a successful transcription is
        // deliberately not a durability boundary.
        if (isPcm && transcriptionPath !== filePath && fs.existsSync(transcriptionPath)) {
            try { fs.unlinkSync(transcriptionPath); } catch {}
        }

        const finalized = await finalizeTranscription({
            sessionId, fileName, campaignId, userId,
            segments: result.segments,
        });
        const audioDuration = hasTranscriptSegments(result.segments)
            ? result.segments[result.segments.length - 1].end : 0;
        monitor.logFileProcessed(audioDuration, Date.now() - startJob);
        monitor.logJobProcessed(waitTime, job.attemptsMade);
        return finalized;

    } catch (e: any) {
        if (isIndefinitelyRetryableTranscriptionError(e)) {
            return delayCloudTranscriptionRetry(job, token, e, (retry) => {
                const delaySeconds = Math.ceil(retry.delayMs / 1000);
                updateRecordingStatus(
                    fileName,
                    'QUEUED',
                    null,
                    `${retry.provider}/${retry.model} ${retry.kind}: retry cloud #${retry.retryCount} tra ${delaySeconds}s`,
                );
                if (retry.provider === 'gemini' && retry.quotaWindow === 'day') {
                    recordingRepository.setDailyTranscriptionRetryAt(fileName, retry.retryAt);
                }
                log.warn(
                    `Trascrizione cloud ${fileName} differita per ${delaySeconds}s `
                    + `(retry transitorio #${retry.retryCount}, ${retry.kind})`,
                    { sessionId },
                );
            });
        }

        log.error(`Errore trascrizione ${fileName}: ${e.message}`, { sessionId });
        const configuredAttempts = typeof job.opts.attempts === 'number' ? job.opts.attempts : 1;
        if (isFinalAttempt(job.attemptsMade, configuredAttempts)) {
            updateRecordingStatus(fileName, 'ERROR', null, e.message);
            monitor.logError('Worker', `File: ${fileName} - ${e.message}`);
            monitor.logJobFailed();
        } else {
            // The orchestration worker treats ERROR as terminal. Keeping a
            // retryable failure in QUEUED prevents a premature report while
            // BullMQ is waiting to run the next attempt.
            updateRecordingStatus(
                fileName,
                'QUEUED',
                null,
                `Tentativo ${job.attemptsMade + 1}/${configuredAttempts} fallito: ${e.message}`,
            );
            log.warn(
                `Trascrizione ${fileName} ritentabile (${job.attemptsMade + 1}/${configuredAttempts})`,
                { sessionId },
            );
        }
        throw e;
    } finally {
        // The filtered copy is a temporary on the same disk that holds live
        // recordings: it goes away whether this job returned, skipped or threw.
        if (cleanedPath && fs.existsSync(cleanedPath)) {
            try { fs.unlinkSync(cleanedPath); } catch { /* already gone */ }
        }
    }
};

/**
 * The job restarts in a fresh async context, on the far side of Redis:
 * the table's scope has to be rebuilt here, or the AI correction would end up
 * on somebody else's keys.
 */
export const scribaProcessor = (job: Job, token?: string) =>
    runWithSessionScope(job.data.sessionId, () => runScribaJob(job, token));
