import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { Job } from 'bullmq';
import { db } from '../db/client';
import { config } from '../config';
import { logger } from '../utils/logger';
import { archiveUploadQueue } from './queue';
import { resourceProtection, OBJECT_STORAGE_RESOURCE } from './resourceProtection';
import { resolveTenantStorage } from './tenantStorage';
import { classifyStorageFailure, nextStorageRetryAt, type StorageFailureKind } from './storageFailure';
import { archivedRecordingSizes, archiveRecordingKey } from './backup';
import { recordStorageObject } from './storageInventory';

const log = logger('ArchiveOutbox');

export type ArchiveUploadStatus =
    | 'queued' | 'uploading' | 'retry_wait' | 'blocked' | 'completed' | 'source_missing';

export interface ArchiveUploadRow {
    id: string;
    guildId: string;
    sessionId: string;
    recordingFilename: string | null;
    objectKey: string;
    localPath: string;
    contentType: string;
    size: number;
    status: ArchiveUploadStatus;
    attempts: number;
    nextAttemptAt: number | null;
    failureKind: StorageFailureKind | null;
    failureDetail: string | null;
    createdAt: number;
    updatedAt: number;
    completedAt: number | null;
}

interface Row {
    id: string; guild_id: string; session_id: string; recording_filename: string | null;
    object_key: string; local_path: string; content_type: string; size: number;
    status: ArchiveUploadStatus; attempts: number; next_attempt_at: number | null;
    failure_kind: StorageFailureKind | null; failure_detail: string | null;
    created_at: number; updated_at: number; completed_at: number | null;
}

function fromRow(row: Row): ArchiveUploadRow {
    return {
        id: row.id, guildId: row.guild_id, sessionId: row.session_id,
        recordingFilename: row.recording_filename, objectKey: row.object_key,
        localPath: row.local_path, contentType: row.content_type, size: row.size,
        status: row.status, attempts: row.attempts, nextAttemptAt: row.next_attempt_at,
        failureKind: row.failure_kind, failureDetail: row.failure_detail,
        createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at,
    };
}

function stableId(guildId: string, key: string): string {
    return createHash('sha256').update(`${guildId}\0${key}`).digest('hex');
}

export function contentTypeFor(fileName: string): string {
    const extension = path.extname(fileName).toLowerCase();
    if (extension === '.ogg' || extension === '.opus') return 'audio/ogg';
    if (extension === '.mp3') return 'audio/mpeg';
    if (extension === '.flac') return 'audio/flac';
    if (extension === '.json') return 'application/json';
    if (extension === '.txt') return 'text/plain';
    return 'application/octet-stream';
}

export async function enqueueArchiveUpload(input: {
    guildId: string;
    sessionId: string;
    recordingFilename?: string;
    objectKey: string;
    localPath: string;
    contentType?: string;
}): Promise<ArchiveUploadRow> {
    const id = stableId(input.guildId, input.objectKey);
    const now = Date.now();
    let stats: fs.Stats;
    try {
        stats = await fs.promises.stat(input.localPath);
    } catch (error) {
        const detail = `Local source ${path.basename(input.localPath)} is missing before archive enqueue`;
        db.prepare(`INSERT INTO archive_upload (
            id, guild_id, session_id, recording_filename, object_key, local_path,
            content_type, size, status, failure_kind, failure_detail, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'source_missing', 'source_missing', ?, ?, ?)
        ON CONFLICT(guild_id, object_key) DO UPDATE SET
            status = CASE WHEN archive_upload.status = 'completed' THEN 'completed' ELSE 'source_missing' END,
            failure_kind = CASE WHEN archive_upload.status = 'completed' THEN NULL ELSE 'source_missing' END,
            failure_detail = CASE WHEN archive_upload.status = 'completed' THEN NULL ELSE excluded.failure_detail END,
            updated_at = excluded.updated_at`).run(
            id, input.guildId, input.sessionId, input.recordingFilename ?? null,
            input.objectKey, input.localPath, input.contentType ?? contentTypeFor(input.objectKey),
            detail, now, now,
        );
        const missing = getArchiveUpload(id)!;
        if (missing.status === 'completed') {
            markRecordingSecured(missing.recordingFilename);
            resolveIncidentIfGuildArchiveHealthy(input.guildId);
        } else {
            resourceProtection.openIncident(input.guildId, OBJECT_STORAGE_RESOURCE, 'SOURCE_MISSING', detail);
            log.error(detail, error as Error);
        }
        return missing;
    }
    db.prepare(`INSERT INTO archive_upload (
        id, guild_id, session_id, recording_filename, object_key, local_path,
        content_type, size, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
    ON CONFLICT(guild_id, object_key) DO UPDATE SET
        session_id = excluded.session_id,
        recording_filename = COALESCE(excluded.recording_filename, archive_upload.recording_filename),
        local_path = excluded.local_path,
        content_type = excluded.content_type,
        size = excluded.size,
        status = CASE
            WHEN archive_upload.size = excluded.size THEN archive_upload.status
            ELSE 'queued'
        END,
        next_attempt_at = CASE
            WHEN archive_upload.size = excluded.size THEN archive_upload.next_attempt_at
            ELSE NULL
        END,
        failure_kind = CASE
            WHEN archive_upload.size = excluded.size THEN archive_upload.failure_kind
            ELSE NULL
        END,
        failure_detail = CASE
            WHEN archive_upload.size = excluded.size THEN archive_upload.failure_detail
            ELSE NULL
        END,
        updated_at = excluded.updated_at`).run(
        id, input.guildId, input.sessionId, input.recordingFilename ?? null,
        input.objectKey, input.localPath, input.contentType ?? contentTypeFor(input.objectKey),
        stats.size, now, now,
    );
    const row = getArchiveUpload(id)!;
    // An upload that is already done still has to be *said* to be done. Boot
    // recovery puts a QUEUED fragment back to PENDING, and the session gate then
    // asks for it to be secured — but the bytes went to the archive hours ago, so
    // nothing re-uploads and nothing flipped the fragment back. Observed on a
    // real session: 496 fragments, archived overnight, polling every ten seconds
    // for an upload that had already happened and could never happen again.
    if (row.status === 'completed') markRecordingSecured(row.recordingFilename);
    if (row.status === 'queued') await wakeArchiveUpload(row).catch(error => {
        log.warn(`Redis unavailable for ${row.objectKey}; the outbox will re-dispatch it: ${(error as Error).message}`);
    });
    return row;
}

export function getArchiveUpload(id: string): ArchiveUploadRow | null {
    const row = db.prepare('SELECT * FROM archive_upload WHERE id = ?').get(id) as Row | undefined;
    return row ? fromRow(row) : null;
}

async function wakeArchiveUpload(row: ArchiveUploadRow): Promise<void> {
    const existing = await archiveUploadQueue.getJob?.(row.id);
    if (existing) {
        const state = await existing.getState();
        if (['waiting', 'delayed', 'active', 'prioritized'].includes(state)) return;
        await existing.remove();
    }
    await archiveUploadQueue.add('archive-object', { uploadId: row.id, sessionId: row.sessionId }, {
        jobId: row.id,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: { age: 7 * 24 * 3600, count: 5_000 },
    });
}

export async function dispatchDueArchiveUploads(limit = 100): Promise<number> {
    const now = Date.now();
    db.prepare("UPDATE archive_upload SET status = 'queued', updated_at = ? WHERE status = 'uploading' AND updated_at < ?")
        .run(now, now - 10 * 60_000);
    const rows = db.prepare(`SELECT * FROM archive_upload
        WHERE status = 'queued' OR (status = 'retry_wait' AND COALESCE(next_attempt_at, 0) <= ?)
        ORDER BY created_at LIMIT ?`).all(now, limit) as Row[];
    let dispatched = 0;
    for (const raw of rows) {
        try { await wakeArchiveUpload(fromRow(raw)); dispatched++; }
        catch (error) { log.warn(`Upload dispatch failed: ${(error as Error).message}`); break; }
    }
    return dispatched;
}

export function archiveObjectStatus(guildId: string, objectKey: string): ArchiveUploadStatus | null {
    return (db.prepare('SELECT status FROM archive_upload WHERE guild_id = ? AND object_key = ?')
        .get(guildId, objectKey) as { status: ArchiveUploadStatus } | undefined)?.status ?? null;
}

/**
 * The outbox's opinion on each of a session's fragments, by file name.
 *
 * A reader told that audio is «not on the archive» needs to know whether
 * something is still working on it: a queued or retrying upload asks for
 * patience, a blocked one asks for an administrator, and only the absence of
 * both makes it an epitaph.
 */
export function archiveUploadStatusesForSession(sessionId: string): Map<string, ArchiveUploadStatus> {
    const rows = db.prepare(`SELECT recording_filename AS filename, status FROM archive_upload
        WHERE session_id = ? AND recording_filename IS NOT NULL`)
        .all(sessionId) as Array<{ filename: string; status: ArchiveUploadStatus }>;
    return new Map(rows.map(row => [row.filename, row.status]));
}

/**
 * When the earliest of this session's waiting uploads is due again, if any is.
 *
 * The orchestration job polls for its fragments to become durable, and a
 * a provider's daily cap makes that wait until its own small hours — `nextStorageRetryAt`
 * points it at the provider's documented midnight reset. Polling every ten seconds through
 * that is eight thousand wakeups asking a question the outbox already answered.
 * Null when nothing is waiting on a clock: either work is moving, or it is
 * blocked and the caller has its own deadline for that.
 */
export function sessionNextArchiveAttemptAt(sessionId: string): number | null {
    const row = db.prepare(`SELECT MIN(next_attempt_at) AS due FROM archive_upload
        WHERE session_id = ? AND status = 'retry_wait' AND next_attempt_at IS NOT NULL`)
        .get(sessionId) as { due: number | null };
    return row.due ?? null;
}

/** A session-level rate-limit wait; blocked files must not be presented as auto-resuming. */
export function sessionArchiveRateLimitWait(sessionId: string, now = Date.now()): {
    reason: 'daily_cap' | 'throttled'; resumesAt: number;
} | null {
    const blocked = db.prepare(`SELECT 1 FROM archive_upload
        WHERE session_id = ? AND status IN ('blocked', 'source_missing') LIMIT 1`).get(sessionId);
    if (blocked) return null;
    const row = db.prepare(`SELECT failure_kind AS reason, next_attempt_at AS resumesAt
        FROM archive_upload WHERE session_id = ? AND status = 'retry_wait'
          AND failure_kind IN ('daily_cap', 'throttled') AND next_attempt_at > ?
        ORDER BY next_attempt_at LIMIT 1`).get(sessionId, now) as {
        reason: 'daily_cap' | 'throttled'; resumesAt: number;
    } | undefined;
    return row ?? null;
}

/**
 * Guilds whose uploads are parked on a provider's free-tier counter, and when
 * that counter turns over.
 *
 * Deliberately not an incident: an incident means somebody has to go and repair
 * something, it opens a DM asking them to, and it stops the table recording
 * (`blocksNewWork`). A daily cap is none of those — nothing is broken, nothing
 * needs a person, and tonight it clears by itself. But silence was the wrong
 * answer too: from the table's side an evening of it looks exactly like a
 * chronicle that never came.
 */
export function guildsWaitingOnStorageCap(): Array<{ guildId: string; resumesAt: number }> {
    return db.prepare(`SELECT guild_id AS guildId, MIN(next_attempt_at) AS resumesAt
        FROM archive_upload
        WHERE status = 'retry_wait' AND failure_kind = 'daily_cap' AND next_attempt_at IS NOT NULL
        GROUP BY guild_id`).all() as Array<{ guildId: string; resumesAt: number }>;
}

/** True only when this session has upload records and every one is verified. */
export function sessionArchiveUploadsComplete(sessionId: string): boolean {
    const row = db.prepare(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
        FROM archive_upload WHERE session_id = ?`).get(sessionId) as { total: number; completed: number | null };
    return row.total > 0 && row.completed === row.total;
}

export function resumeGuildArchiveUploads(guildId: string): number {
    const result = db.prepare(`UPDATE archive_upload SET status = 'queued', next_attempt_at = NULL,
        failure_kind = NULL, failure_detail = NULL, updated_at = ?
        WHERE guild_id = ? AND status = 'blocked'`).run(Date.now(), guildId);
    return result.changes;
}

/**
 * The fragment's own state follows its upload: archived means secured.
 *
 * Never rewinds a fragment that has moved on — a historical reconciliation must
 * not pull PROCESSED/SKIPPED back, nor bury an ERROR an administrator still
 * needs to see.
 */
function markRecordingSecured(filename: string | null): void {
    if (!filename) return;
    db.prepare("UPDATE recordings SET status = 'SECURED' WHERE filename = ? AND status IN ('PENDING', 'CAPTURING')")
        .run(filename);
}

function complete(row: ArchiveUploadRow): void {
    db.transaction(() => {
        db.prepare(`UPDATE archive_upload SET status = 'completed', next_attempt_at = NULL,
            failure_kind = NULL, failure_detail = NULL, updated_at = ?, completed_at = ? WHERE id = ?`)
            .run(Date.now(), Date.now(), row.id);
        markRecordingSecured(row.recordingFilename);
    })();
    // Outside the transaction: this also schedules a scan when the profile has
    // never been listed, and a queue push does not belong inside a write.
    // Without it an object is archived but unfindable until some later scan
    // lists the bucket, so a reader that needs it *now* — the mix offload asking
    // for one presigned URL per stem — misses every fresh fragment and silently
    // gives up. An index hiccup must never un-complete a verified upload.
    try {
        recordStorageObject(row.guildId, row.objectKey, row.size);
    } catch (error) {
        log.warn(`Inventory hint failed for ${row.objectKey} (upload stands): ${(error as Error).message}`);
    }
}

function resolveIncidentIfGuildArchiveHealthy(guildId: string): void {
    const outstanding = db.prepare(`SELECT 1 FROM archive_upload
        WHERE guild_id = ? AND status IN ('retry_wait', 'blocked', 'source_missing') LIMIT 1`).get(guildId);
    if (!outstanding) resourceProtection.resolveIncident(guildId, OBJECT_STORAGE_RESOURCE);
}

export async function processArchiveUpload(job: Job<{ uploadId: string }>): Promise<{ status: string }> {
    const row = getArchiveUpload(job.data.uploadId);
    if (!row || row.status === 'completed') return { status: 'already_complete' };
    if (row.status === 'blocked') return { status: 'blocked' };
    if (row.status === 'retry_wait' && row.nextAttemptAt !== null && row.nextAttemptAt > Date.now()) {
        return { status: 'retry_wait' };
    }
    if (!fs.existsSync(row.localPath)) {
        db.prepare(`UPDATE archive_upload SET status = 'source_missing', failure_kind = 'source_missing',
            failure_detail = ?, updated_at = ? WHERE id = ?`).run('Local source no longer exists', Date.now(), row.id);
        resourceProtection.openIncident(row.guildId, OBJECT_STORAGE_RESOURCE, 'SOURCE_MISSING',
            `Il file locale ${path.basename(row.localPath)} non è più disponibile.`);
        return { status: 'source_missing' };
    }

    db.prepare("UPDATE archive_upload SET status = 'uploading', updated_at = ? WHERE id = ?")
        .run(Date.now(), row.id);
    try {
        const storage = resolveTenantStorage(row.guildId, { ignoreProtection: true });
        // A previous PUT may have succeeded even if its response was lost.
        if (row.attempts > 0) {
            const remote = await storage.objectStore.head(row.objectKey);
            if (remote?.size === row.size) {
                complete(row);
                resolveIncidentIfGuildArchiveHealthy(row.guildId);
                return { status: 'reconciled' };
            }
        }
        await storage.objectStore.putFile(row.objectKey, row.localPath, row.contentType);
        const remote = await storage.objectStore.head(row.objectKey);
        if (!remote || remote.size !== row.size) {
            throw new Error(`UPLOAD_NOT_VERIFIED: expected ${row.size} bytes, got ${remote?.size ?? 'missing'}`);
        }
        complete(row);
        resolveIncidentIfGuildArchiveHealthy(row.guildId);
        return { status: 'completed' };
    } catch (error) {
        let provider;
        try { provider = resolveTenantStorage(row.guildId, { ignoreProtection: true }).provider; }
        catch {
            provider = { errorPolicy: 'generic-s3' as const };
        }
        const failure = classifyStorageFailure(provider, error);
        const attempts = row.attempts + 1;
        const nextAttemptAt = failure.retryable
            ? nextStorageRetryAt(failure, attempts, {
                baseMs: config.audioPipeline.uploadRetryBaseMs,
                maxMs: config.audioPipeline.uploadRetryMaxMs,
                jitter: config.audioPipeline.uploadRetryJitter,
                // Whose midnight this cap waits for is the provider's to say.
                errorPolicy: provider.errorPolicy,
            }) : null;
        db.prepare(`UPDATE archive_upload SET status = ?, attempts = ?, next_attempt_at = ?,
            failure_kind = ?, failure_detail = ?, updated_at = ? WHERE id = ?`).run(
            failure.retryable ? 'retry_wait' : 'blocked', attempts, nextAttemptAt,
            failure.kind, failure.detail, Date.now(), row.id,
        );
        if (failure.actionableByUser) {
            resourceProtection.openIncident(row.guildId, OBJECT_STORAGE_RESOURCE, failure.kind, failure.detail);
        }
        log.warn(`${row.objectKey}: ${failure.kind}${nextAttemptAt ? `, retry ${new Date(nextAttemptAt).toISOString()}` : ''}`);
        return { status: failure.retryable ? 'retry_wait' : 'blocked' };
    }
}

export interface GuildArchiveBacklog {
    /** Objects recorded and not yet filed on the bucket. */
    waiting: number;
    /** Of those, the ones nothing will retry until somebody acts. */
    blocked: number;
    /**
     * The commonest reason the rest is waiting, or null while it is simply
     * working through the queue. `daily_cap` is the one that is not a fault.
     */
    reason: string | null;
    /** When the nearest waiting upload is due again, for a wait with a clock. */
    resumes_at: number | null;
}

/**
 * What this table's archive is holding, and why.
 *
 * `archiveUploadStats` answers the same question for the whole instance and is
 * read on `/health`, which is the operator's page. The table had nowhere at all:
 * a Backblaze daily cap opens no incident — correctly, nothing is broken — so
 * the banner stays quiet, and its storage page showed a bucket that looked
 * perfectly healthy while an evening of audio sat on local disk waiting for
 * midnight. The bot says so on Discord now; this is the same sentence for
 * somebody who is looking at the settings instead.
 */
export function guildArchiveBacklog(guildId: string): GuildArchiveBacklog {
    const totals = db.prepare(`SELECT
        SUM(CASE WHEN status NOT IN ('completed', 'source_missing') THEN 1 ELSE 0 END) AS waiting,
        SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked,
        MIN(CASE WHEN status = 'retry_wait' THEN next_attempt_at END) AS resumesAt
        FROM archive_upload WHERE guild_id = ?`).get(guildId) as {
            waiting: number | null; blocked: number | null; resumesAt: number | null;
        };

    const dominant = db.prepare(`SELECT failure_kind AS kind FROM archive_upload
        WHERE guild_id = ? AND failure_kind IS NOT NULL
          AND status NOT IN ('completed', 'source_missing')
        GROUP BY failure_kind ORDER BY COUNT(*) DESC LIMIT 1`)
        .get(guildId) as { kind: string } | undefined;

    return {
        waiting: totals.waiting ?? 0,
        blocked: totals.blocked ?? 0,
        reason: dominant?.kind ?? null,
        resumes_at: totals.resumesAt ?? null,
    };
}

export function archiveUploadStats(): {
    pending: number; pendingBytes: number; oldestWaitingMs: number;
    blocked: number; retryWaiting: number; sourceMissing: number;
    waitingBy: Record<string, number>;
} {
    const row = db.prepare(`SELECT
        SUM(CASE WHEN status NOT IN ('completed', 'source_missing') THEN 1 ELSE 0 END) AS pending,
        COALESCE(SUM(CASE WHEN status NOT IN ('completed', 'source_missing') THEN size ELSE 0 END), 0) AS pendingBytes,
        MIN(CASE WHEN status NOT IN ('completed', 'source_missing') THEN created_at END) AS oldest,
        SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked,
        SUM(CASE WHEN status = 'retry_wait' THEN 1 ELSE 0 END) AS retryWaiting,
        SUM(CASE WHEN status = 'source_missing' THEN 1 ELSE 0 END) AS sourceMissing
        FROM archive_upload`).get() as {
            pending: number | null; pendingBytes: number; oldest: number | null;
            blocked: number | null; retryWaiting: number | null; sourceMissing: number | null;
        };
    // Why the backlog is waiting, not just how big it is: a night of
    // `daily_cap` is a provider doing its job, the same number under
    // `authentication` is a table whose audio is going nowhere until somebody
    // fixes a key.
    const byKind = db.prepare(`SELECT failure_kind AS kind, COUNT(*) AS count FROM archive_upload
        WHERE failure_kind IS NOT NULL AND status NOT IN ('completed')
        GROUP BY failure_kind`).all() as Array<{ kind: string; count: number }>;
    return { pending: row.pending ?? 0, pendingBytes: row.pendingBytes,
        oldestWaitingMs: row.oldest ? Math.max(0, Date.now() - row.oldest) : 0,
        blocked: row.blocked ?? 0, retryWaiting: row.retryWaiting ?? 0,
        sourceMissing: row.sourceMissing ?? 0,
        waitingBy: Object.fromEntries(byKind.map(entry => [entry.kind, entry.count])) };
}

/**
 * Imports local recordings created before the outbox existed. One LIST per
 * session avoids hundreds of HEAD requests; objects already present are marked
 * completed, while the missing ones enter the same durable retry path as new
 * captures.
 */
export async function reconcileLocalArchiveUploads(): Promise<{ queued: number; present: number }> {
    const rows = db.prepare(`SELECT r.filename, r.filepath, r.session_id AS sessionId,
            s.guild_id AS guildId
        FROM recordings r JOIN sessions s ON s.session_id = r.session_id
        WHERE r.filepath IS NOT NULL AND r.status <> 'CAPTURING'
          AND NOT EXISTS (
              SELECT 1 FROM archive_upload a
              WHERE a.guild_id = s.guild_id
                AND a.object_key = 'recordings/' || s.guild_id || '/' || r.session_id || '/' || r.filename
          )
        ORDER BY r.session_id, r.timestamp`).all() as Array<{
            filename: string; filepath: string; sessionId: string; guildId: string;
        }>;
    const grouped = new Map<string, typeof rows>();
    for (const row of rows) {
        if (!fs.existsSync(row.filepath)) continue;
        const key = `${row.guildId}\0${row.sessionId}`;
        const group = grouped.get(key);
        if (group) group.push(row); else grouped.set(key, [row]);
    }

    let queued = 0;
    let present = 0;
    for (const group of grouped.values()) {
        const { guildId, sessionId } = group[0];
        let archived: Map<string, Set<number>>;
        try {
            archived = await archivedRecordingSizes(sessionId, guildId);
        } catch (error) {
            log.warn(`Reconciliation of ${sessionId} deferred: ${(error as Error).message}`);
            continue;
        }
        for (const recording of group) {
            const objectKey = archiveRecordingKey(recording.filename, sessionId, guildId);
            const stats = await fs.promises.stat(recording.filepath);
            if (archived.get(recording.filename)?.has(stats.size)) {
                const now = Date.now();
                db.prepare(`INSERT OR IGNORE INTO archive_upload (
                    id, guild_id, session_id, recording_filename, object_key, local_path,
                    content_type, size, status, attempts, created_at, updated_at, completed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'completed', 0, ?, ?, ?)`).run(
                    stableId(guildId, objectKey), guildId, sessionId, recording.filename,
                    objectKey, recording.filepath, contentTypeFor(recording.filename), stats.size,
                    now, now, now,
                );
                if (db.prepare('SELECT status FROM archive_upload WHERE guild_id = ? AND object_key = ?')
                    .get(guildId, objectKey)) {
                    markRecordingSecured(recording.filename);
                }
                present++;
            } else {
                await enqueueArchiveUpload({
                    guildId, sessionId, recordingFilename: recording.filename,
                    objectKey, localPath: recording.filepath,
                });
                queued++;
            }
        }
    }
    return { queued, present };
}
