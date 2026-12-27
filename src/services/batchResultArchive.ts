import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gzip, gunzip } from 'zlib';
import { promisify } from 'util';
import type { BatchJob } from '@google/genai';
import type { GeminiTranscriptionResult } from '../bard/geminiNativeTranscribe';
import {
    deleteFromOracle,
    downloadFromOracle,
    uploadToOracle,
} from './backup';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export interface BatchResultArchiveRef {
    key: string;
    sha256: string;
    sizeBytes: number;
    savedAt: number;
}

export interface BatchResultArchivePayload {
    schemaVersion: 1;
    batchJobName: string;
    capturedAt: number;
    batchJob: BatchJob;
    /** Successful synchronous fallbacks, persisted one at a time before DB finalization. */
    retryResults: Record<string, {
        source: 'gemini' | 'remote';
        result: GeminiTranscriptionResult;
    }>;
    /**
     * Point retries already paid for and lost, so a restart mid-pass does not
     * buy them again. Optional: archives written before it simply have none.
     */
    retryFailures?: Record<string, string>;
}

function safeKeySegment(value: string): string {
    return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function batchResultArchiveKey(guildId: string, sessionId: string, batchJobName: string): string {
    return [
        'batch-results',
        safeKeySegment(guildId),
        safeKeySegment(sessionId),
        `${safeKeySegment(batchJobName)}.json.gz`,
    ].join('/');
}

function checksum(buffer: Buffer): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function assertPayload(value: unknown, expectedJobName: string): BatchResultArchivePayload {
    const payload = value as Partial<BatchResultArchivePayload> | null;
    if (!payload
        || payload.schemaVersion !== 1
        || payload.batchJobName !== expectedJobName
        || !payload.batchJob
        || typeof payload.retryResults !== 'object'
        || payload.retryResults === null) {
        throw new Error('GEMINI_BATCH_ARCHIVE_INVALID: contenuto o job name non valido');
    }
    return payload as BatchResultArchivePayload;
}

/**
 * Stores the complete provider result before any response is parsed or written
 * to the recordings table. The custom key is deterministic: saving a newly
 * recovered per-file retry replaces the same archive rather than multiplying
 * objects for one batch.
 */
export async function saveBatchResultArchive(
    guildId: string,
    sessionId: string,
    payload: BatchResultArchivePayload,
): Promise<BatchResultArchiveRef> {
    const key = batchResultArchiveKey(guildId, sessionId, payload.batchJobName);
    const compressed = await gzipAsync(Buffer.from(JSON.stringify(payload), 'utf8'));
    const sha256 = checksum(compressed);
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lestapenna-batch-result-'));
    const tempPath = path.join(tempDir, path.basename(key));
    try {
        await fs.promises.writeFile(tempPath, compressed);
        const uploaded = await uploadToOracle(tempPath, path.basename(key), sessionId, key, guildId);
        if (!uploaded) throw new Error(`GEMINI_BATCH_ARCHIVE_UPLOAD_FAILED: ${key}`);

        const ref = { key, sha256, sizeBytes: compressed.length, savedAt: Date.now() };
        // A successful PUT is not enough for a recovery artifact: read it back
        // and verify its digest before allowing the parser to consume anything.
        await loadBatchResultArchive(ref, sessionId, payload.batchJobName);
        return ref;
    } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
}

export async function loadBatchResultArchive(
    ref: BatchResultArchiveRef,
    sessionId: string,
    expectedJobName: string,
): Promise<BatchResultArchivePayload> {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lestapenna-batch-result-'));
    const tempPath = path.join(tempDir, path.basename(ref.key));
    try {
        const downloaded = await downloadFromOracle(ref.key, tempPath, sessionId);
        if (!downloaded) throw new Error(`GEMINI_BATCH_ARCHIVE_NOT_FOUND: ${ref.key}`);
        const compressed = await fs.promises.readFile(tempPath);
        if (compressed.length !== ref.sizeBytes || checksum(compressed) !== ref.sha256) {
            throw new Error(`GEMINI_BATCH_ARCHIVE_CHECKSUM_MISMATCH: ${ref.key}`);
        }
        const json = await gunzipAsync(compressed);
        return assertPayload(JSON.parse(json.toString('utf8')), expectedJobName);
    } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
}

export async function deleteBatchResultArchive(ref: BatchResultArchiveRef, sessionId: string): Promise<void> {
    const deleted = await deleteFromOracle(ref.key, sessionId);
    if (!deleted) throw new Error(`GEMINI_BATCH_ARCHIVE_DELETE_FAILED: ${ref.key}`);
}
