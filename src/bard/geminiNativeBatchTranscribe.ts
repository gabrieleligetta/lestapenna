import { FileState, JobState, type BatchJob } from '@google/genai';
import { setTimeout as sleep } from 'node:timers/promises';
import { getGeminiAi } from './geminiNativeGenerate';
import {
    TRANSCRIPT_SCHEMA,
    mimeTypeFor,
    transcriptionPrompt,
    transcriptionThinkingLevel,
    avgLogprobOf,
    parseTranscriptSegments,
    type GeminiTranscriptionResult,
} from './geminiNativeTranscribe';
import type { ResolvedCredentials } from './ai/types';
import { logger } from '../utils/logger';
import { rethrowResourcePause } from '../services/resourceProtection';
import { asProviderCallError } from './ai/providerErrors';
import { generateContentOutputTokens } from './ai/geminiInteractions';

/**
 * Gemini's Batch API, for a whole session's worth of recordings in one job.
 *
 * Every audio file still needs its own upload — batch mode removes the
 * *inference* round-trips, not the upload ones. Requests are submitted
 * **inline** (`src.inlinedRequests`), not as an uploaded JSONL: each request
 * only references an already-uploaded file by URI plus a short prompt, so
 * even hundreds of them stay far under the API's 20MB inline-request cap —
 * simpler than hand-building/uploading a JSONL file, and it reuses the exact
 * same typed `contents`/`config` shape `geminiNativeTranscribe.ts` already
 * sends, instead of guessing the wire format of a hand-written JSON line.
 * Correlation back to a recording is therefore positional (`keys[i]` ↔
 * `dest.inlinedResponses[i]`), not by an API-side key.
 */

const UPLOAD_ACTIVE_TIMEOUT_MS = 60_000;
const UPLOAD_POLL_INTERVAL_MS = 2_000;
const UPLOAD_PROGRESS_INTERVAL = 25;
const log = logger('GeminiNativeBatch');

export interface BatchTranscriptionJob {
    /** `recordings.filename` — carried through only for our own bookkeeping/cleanup. */
    key: string;
    filePath: string;
}

export interface SubmittedBatch {
    batchJobName: string;
    /** Same order as the inline requests actually submitted (rejected files are skipped, not padded). */
    keys: string[];
    /** File API resource names (`files/xxx`) uploaded for this batch — for `cleanupBatch`. */
    uploadedFileNames: string[];
}

async function uploadAndWaitActive(
    ai: ReturnType<typeof getGeminiAi>,
    filePath: string,
): Promise<{ name: string; uri: string; mimeType: string }> {
    let file = await ai.files.upload({ file: filePath, config: { mimeType: mimeTypeFor(filePath) } });
    const deadline = Date.now() + UPLOAD_ACTIVE_TIMEOUT_MS;
    while (file.state === FileState.PROCESSING && Date.now() < deadline) {
        await sleep(UPLOAD_POLL_INTERVAL_MS);
        file = await ai.files.get({ name: file.name! });
    }
    if (file.state !== FileState.ACTIVE) {
        throw new Error(`GEMINI_FILE_UPLOAD_FAILED: ${filePath} finì in stato ${file.state ?? 'sconosciuto'}`);
    }
    return { name: file.name!, uri: file.uri!, mimeType: file.mimeType ?? mimeTypeFor(filePath) };
}

/**
 * Uploads every job's audio file, submits one Batch API job covering all of
 * them, and returns what the durable orchestration needs to poll it and
 * clean it up later. A single file that fails to upload is skipped (not
 * fatal to the whole batch) — its key is simply absent from the returned
 * `keys`; the caller retains it in the cohort for a bounded direct retry.
 */
export async function submitBatch(
    creds: ResolvedCredentials,
    jobs: BatchTranscriptionJob[],
    model: string,
    languageName: string,
    sessionId?: string,
    /** The idempotency key a restart looks this batch up by (`findBatchByDisplayName`). */
    displayName?: string,
): Promise<SubmittedBatch & { failedKeys: string[] }> {
    const ai = getGeminiAi(creds);
    const uploadedFileNames: string[] = [];
    const keys: string[] = [];
    const failedKeys: string[] = [];
    const inlinedRequests: Array<{
        contents: { role: string; parts: unknown[] }[];
        config: Record<string, unknown>;
        metadata: Record<string, string>;
    }> = [];

    const thinkingLevel = transcriptionThinkingLevel(model);

    for (const [index, job] of jobs.entries()) {
        let uploaded: { name: string; uri: string; mimeType: string } | undefined;
        try {
            uploaded = await uploadAndWaitActive(ai, job.filePath);
        } catch (error) {
            const providerError = asProviderCallError('gemini', model, error);
            if (providerError && (providerError.classification.retryable
                || providerError.classification.actionableByUser)) {
                // A rejected quota is shared by the project: another upload
                // cannot help. These files belong to no batch yet.
                await Promise.allSettled(uploadedFileNames.map(name => ai.files.delete({ name })));
                throw providerError;
            }
            rethrowResourcePause(error);
            failedKeys.push(job.key);
            log.warn(`Upload File API fallito per ${job.key}: ${(error as Error).message}`, { sessionId });
        }
        if (uploaded) {
            uploadedFileNames.push(uploaded.name);
            keys.push(job.key);
            inlinedRequests.push({
                contents: [{
                    role: 'user',
                    parts: [
                        { fileData: { fileUri: uploaded.uri, mimeType: uploaded.mimeType } },
                        { text: transcriptionPrompt(languageName) },
                    ],
                }],
                config: {
                    responseMimeType: 'application/json',
                    responseSchema: TRANSCRIPT_SCHEMA,
                    ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
                },
                metadata: { key: job.key },
            });
        }

        const processed = index + 1;
        if (processed % UPLOAD_PROGRESS_INTERVAL === 0 || processed === jobs.length) {
            log.info(
                `File API: ${processed}/${jobs.length} esaminati, ${keys.length} caricati, ${failedKeys.length} falliti`,
                { sessionId },
            );
        }
    }

    if (inlinedRequests.length === 0) {
        throw new Error('GEMINI_BATCH_NO_FILES: nessun file è stato caricato con successo, batch non sottomesso');
    }

    const batchJob = await ai.batches.create({
        model,
        src: { inlinedRequests: inlinedRequests as any },
        ...(displayName ? { config: { displayName } } : {}),
    });

    return { batchJobName: batchJob.name!, keys, uploadedFileNames, failedKeys };
}

/**
 * The batch a crashed pass created, if Google did create it.
 *
 * Nothing but the display name ties a batch to the create call that made it
 * when that call's answer was lost. The look is bounded: an account holding
 * more jobs than `scanLimit` may hide it, and then the session is submitted
 * again — the behaviour before this existed, never worse.
 */
export async function findBatchByDisplayName(
    creds: ResolvedCredentials,
    displayName: string,
    scanLimit = 200,
): Promise<string | null> {
    const ai = getGeminiAi(creds);
    let seen = 0;
    for await (const job of await ai.batches.list({ config: { pageSize: 50 } })) {
        if (job.displayName === displayName && job.name) return job.name;
        if (++seen >= scanLimit) break;
    }
    return null;
}

export async function pollBatch(creds: ResolvedCredentials, batchJobName: string): Promise<BatchJob> {
    const ai = getGeminiAi(creds);
    return ai.batches.get({ name: batchJobName });
}

export { JobState };

export type BatchResultEntry =
    | { ok: true; result: GeminiTranscriptionResult }
    | { ok: false; error: string };

/**
 * `models.generateContent()` wraps its top-level payload in a
 * `GenerateContentResponse` instance, whose `.text` is a prototype getter.
 * `batches.get()` does not do that for nested inline responses: it returns the
 * wire-format object, so the generated text lives in the first candidate's
 * non-thought text parts. Keep the getter only as a forward-compatible fallback
 * in case a later SDK starts constructing nested response instances too.
 */
function textFromBatchResponse(response: NonNullable<NonNullable<BatchJob['dest']>['inlinedResponses']>[number]['response']): {
    text: string | undefined;
    source: 'candidate_parts' | 'shortcut' | 'missing';
} {
    const textFromParts = response?.candidates?.[0]?.content?.parts
        ?.filter(part => part.thought !== true && typeof part.text === 'string')
        .map(part => part.text)
        .join('');
    if (textFromParts?.trim()) return { text: textFromParts, source: 'candidate_parts' };

    const shortcut = response?.text;
    if (typeof shortcut === 'string' && shortcut.trim()) {
        return { text: shortcut, source: 'shortcut' };
    }
    return { text: undefined, source: 'missing' };
}

function missingTextReason(response: NonNullable<NonNullable<BatchJob['dest']>['inlinedResponses']>[number]['response']): string {
    const finishReason = response?.candidates?.[0]?.finishReason;
    const blockReason = response?.promptFeedback?.blockReason;
    const detail = finishReason || blockReason;
    return `Risposta Gemini senza contenuto testuale${detail ? ` (${detail})` : ''}`;
}

/**
 * Maps a finished `BatchJob`'s inline responses back to the recordings that
 * produced them, by position (`keys[i]` ↔ `dest.inlinedResponses[i]`).
 */
export function parseBatchResults(
    job: BatchJob,
    keys: string[],
    sessionId?: string,
): Map<string, BatchResultEntry> {
    const responses = job.dest?.inlinedResponses ?? [];
    const results = new Map<string, BatchResultEntry>();
    const diagnostic = {
        missingResponses: 0,
        apiErrors: 0,
        keyMismatches: 0,
        candidateParts: 0,
        shortcuts: 0,
        missingText: 0,
        invalidJson: 0,
        emptyTranscripts: 0,
        nonEmptyTranscripts: 0,
        // Whether the model reports a confidence (avgLogprobs) unasked: requesting
        // logprobs is a 400 on some Gemini 3.x models (llm/generate.ts), so it is observed, not asked.
        withLogprob: 0,
        segments: 0,
    };

    keys.forEach((key, index) => {
        const entry = responses[index];
        if (!entry) {
            diagnostic.missingResponses++;
            results.set(key, { ok: false, error: 'Nessuna risposta per questo file nel batch' });
            return;
        }
        if (entry.error) {
            diagnostic.apiErrors++;
            results.set(key, { ok: false, error: entry.error.message ?? 'Errore batch sconosciuto' });
            return;
        }
        const responseKey = entry.metadata?.key;
        if (typeof responseKey === 'string' && responseKey !== key) {
            diagnostic.keyMismatches++;
            results.set(key, {
                ok: false,
                error: `Correlazione batch non valida: atteso ${key}, ricevuto ${responseKey}`,
            });
            return;
        }

        const extracted = textFromBatchResponse(entry.response);
        if (extracted.source === 'candidate_parts') diagnostic.candidateParts++;
        else if (extracted.source === 'shortcut') diagnostic.shortcuts++;
        else diagnostic.missingText++;

        if (!extracted.text) {
            results.set(key, { ok: false, error: missingTextReason(entry.response) });
            return;
        }

        try {
            const avgLogprob = avgLogprobOf(entry.response);
            if (avgLogprob !== null) diagnostic.withLogprob++;
            const segments = parseTranscriptSegments(extracted.text, avgLogprob);
            diagnostic.segments += segments.length;
            if (segments.length === 0) diagnostic.emptyTranscripts++;
            else diagnostic.nonEmptyTranscripts++;
            results.set(key, {
                ok: true,
                result: {
                    segments,
                    usage: {
                        input: entry.response?.usageMetadata?.promptTokenCount ?? 0,
                        output: generateContentOutputTokens(entry.response?.usageMetadata),
                    },
                },
            });
        } catch {
            diagnostic.invalidJson++;
            results.set(key, { ok: false, error: 'Risposta Gemini non conforme al JSON di trascrizione' });
        }
    });

    log.info(
        `Diagnostica risultati: attesi=${keys.length}, ricevuti=${responses.length}, `
        + `candidate_parts=${diagnostic.candidateParts}, shortcut=${diagnostic.shortcuts}, `
        + `api_errors=${diagnostic.apiErrors}, mancanti=${diagnostic.missingResponses}, `
        + `key_mismatch=${diagnostic.keyMismatches}, no_text=${diagnostic.missingText}, `
        + `json_invalidi=${diagnostic.invalidJson}, vuoti=${diagnostic.emptyTranscripts}, `
        + `non_vuoti=${diagnostic.nonEmptyTranscripts}, segmenti=${diagnostic.segments}, con_avgLogprobs=${diagnostic.withLogprob}`,
        { sessionId },
    );

    return results;
}

/**
 * Best-effort cleanup of the uploaded audio files and the batch job itself.
 * Never throws — a table's own File API storage tidiness is not worth
 * blocking recordings from being marked terminal over.
 */
export async function cleanupBatch(
    creds: ResolvedCredentials,
    { batchJobName, uploadedFileNames }: { batchJobName: string; uploadedFileNames: string[] },
): Promise<void> {
    const ai = getGeminiAi(creds);
    // async: the protected client can throw synchronously (its bookkeeping
    // write), and a sync throw here would skip allSettled and fail the session.
    const settled = await Promise.allSettled([
        ...uploadedFileNames.map(async name => ai.files.delete({ name })),
        (async () => ai.batches.delete({ name: batchJobName }))(),
    ]);
    // Still best-effort — nothing here fails the session. But what is left
    // behind sits in the table's own File API quota, and an evening that
    // silently leaks every file it uploaded is how that quota runs out with no
    // explanation. Same treatment the orphaned media objects already get.
    const names = [...uploadedFileNames, batchJobName];
    settled.forEach((result, index) => {
        if (result.status === 'rejected') {
            log.warn(`ORPHANED_BATCH_OBJECT ${names[index]}: ${(result.reason as Error)?.message ?? result.reason}`);
        }
    });
}
