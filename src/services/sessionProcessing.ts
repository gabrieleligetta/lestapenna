import { DelayedError, Job } from 'bullmq';
import { getRecording, getSessionCampaignId, getSessionRecordings, sessionRepository } from '../db';
import { enqueueCorrection, finalizeTranscription, parseStoredTranscriptSegments } from '../workers/shared';
import { recordingRepository } from '../db/repositories/RecordingRepository';
import { runWithSessionScope } from '../bard/ai/scope';
import { requireAiScope } from '../bard/ai/ambientScope';
import { remoteAsrCapacity, resolveTranscription } from '../bard/ai/transcription';
import { acquireGpuLease, releaseGpuLease } from '../bard/ai/gpuLease';

/**
 * How long the card stays ours without a word.
 *
 * Every transcription and every model call renews it, so this only has to
 * outlast the quietest gap a session leaves — the agentic pass running its tools
 * between two turns. Long enough to cover that, short enough that a bot which
 * died mid-session frees somebody's graphics card in minutes rather than never.
 */
import { runBatchTranscription } from './sessionBatchTranscription';
import { logger } from '../utils/logger';
import { monitor } from '../monitor';
import type { SessionMetrics } from '../monitor/types';
import type { Recording } from '../db/types';
import { mixSessionAudio } from './sessionMixer';
import { audioQueue, sessionFinalizationQueue, sessionProcessingQueue } from './queue';
import { sessionPhaseManager } from './SessionPhaseManager';
import { OBJECT_STORAGE_RESOURCE, resourceProtection, ResourceDependencyBlockedError, recordCredentialIncident, isCredentialFailure } from './resourceProtection';
import { StorageNotConfiguredError } from './tenantStorage';
import { archiveRecordingKey, sessionMasterExists } from './backup';
import { archiveObjectStatus, enqueueArchiveUpload, sessionNextArchiveAttemptAt } from './archiveUploadOutbox';
import { config } from '../config';
import { replaceTerminalJob } from './queueJobs';

const log = logger('SessionProcessing');
const TERMINAL_RECORDING_STATUSES = new Set(['PROCESSED', 'SKIPPED', 'ERROR']);
const COMPLETION_POLL_MS = config.sessionLifecycle.completionPollMs;
/** How often to look again while waiting on a repair only a person can make. */
const BLOCKED_POLL_MS = 5 * 60_000;

/**
 * How a fragment is queued for transcription, in one place.
 *
 * It was written out at each call site, and the two sites had drifted: the real
 * one retried five times with a backoff, the debug one three times with none,
 * so the path used to reproduce a transcription problem was not the path that
 * had it. A failed job is kept for a month rather than forever — long enough to
 * read after a bad weekend, short enough that Redis is not an append-only log
 * of every failure the instance has ever had.
 */
export const TRANSCRIBE_JOB_OPTIONS = {
    attempts: 5,
    backoff: { type: 'exponential' as const, delay: 2000 },
    removeOnComplete: true,
    removeOnFail: { age: 30 * 24 * 3600 },
};
/**
 * One mix at a time used to be the whole rule, enforced by a promise chain here.
 * It is now the same slot the filter passes take (`audioWorkSlot`), so mixing and
 * filtering share one budget instead of two: still one at a time while any table
 * is recording, and allowed to spread out when none is.
 */

export interface SessionProcessingJobData {
    sessionId: string;
    guildId: string;
    /** Discord channel where progress/final output should be posted, when still accessible. */
    channelId?: string;
    /** Internal durable cursor: prevents re-mixing at every delayed poll. */
    mixCompleted?: boolean;
    /** Number of audio jobs created by this orchestration, retained across restarts. */
    queued?: number;
    /**
     * The Gemini Batch API job this session's transcription is currently
     * waiting on, if the table uses the `batch` engine — see
     * `sessionBatchTranscription.ts`. `sessions.batch_transcription_job` is
     * the durable mirror of this in SQLite, used only if Redis loses it.
     */
    batchJobName?: string;
    batchSubmittedAt?: number;
    /** File API resource names uploaded for the outstanding batch, for best-effort cleanup once it resolves. */
    batchUploadedFiles?: string[];
    /** Submitted order, retained in Redis as well as SQLite for exact response correlation. */
    batchKeys?: string[];
    /** Files rejected by File API upload and awaiting point retry. */
    batchFailedUploadKeys?: string[];
    lastTransientTranscriptionError?: {
        provider: string;
        model: string;
        kind: string;
        retryAt: number;
        quotaWindow?: 'day';
    };
    /**
     * When this session first stopped on something only the table can repair.
     *
     * The twin of `machineOfflineSince` for the dependencies that are not the
     * machine: exhausted credit, a revoked key, a deleted bucket. Cleared the
     * moment the session parks for any ordinary reason, because that means it
     * moved.
     */
    blockedSince?: number;
}

export interface SessionFinalizationJobData extends SessionProcessingJobData {
    /** Partial metrics collected in the isolated worker, continued by gateway. */
    metrics?: SessionMetrics;
    /** Durable count: DelayedError intentionally does not increment attemptsMade. */
    transientFinalizationRetryCount?: number;
    /** Redacted diagnosis for operations; never contains a provider response body. */
    lastTransientFinalizationError?: {
        provider: string;
        model: string;
        kind: string;
        quotaWindow?: 'day';
        retryAt: number;
    };
    /**
     * When this session first found the table's computer unusable.
     *
     * A cloud outage is waited out without a limit, because it ends on its own.
     * A machine that is off ends when somebody walks over to it, and a job left
     * hanging for days is not patience, it is a loss — so this stamp gives that
     * particular wait a deadline.
     */
    machineOfflineSince?: number;
}

/**
 * Durable hand-off from the voice gateway to the processing container.
 *
 * No ordinary automatic retry is configured for this orchestration job. While
 * a child is working or waiting for cloud capacity, this job moves itself to
 * BullMQ's delayed set and resumes from DB state without replaying paid calls.
 * Recovery/reset explicitly removes and recreates terminal jobs.
 */
export async function enqueueSessionProcessing(
    sessionId: string,
    guildId: string,
    channelId?: string,
): Promise<void> {
    const jobId = `session-${sessionId}`;
    if (!await replaceTerminalJob(sessionProcessingQueue, jobId)) return;
    await sessionProcessingQueue.add(
        'process-session',
        { sessionId, guildId, channelId } satisfies SessionProcessingJobData,
        {
            jobId,
            attempts: 1,
            removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
            // Kept for a month, not forever. A failed orchestration is worth
            // reading after the weekend it happened; keeping every one since the
            // instance was installed only grows Redis and slows the sweeps that
            // walk these sets.
            removeOnFail: { age: 30 * 24 * 3600 },
        },
    );
}

export async function enqueueSessionFinalization(
    sessionId: string,
    guildId: string,
    channelId?: string,
    metrics?: SessionMetrics | null,
): Promise<void> {
    const jobId = `finalize-${sessionId}`;
    if (!await replaceTerminalJob(sessionFinalizationQueue, jobId)) return;
    await sessionFinalizationQueue.add(
        'finalize-session',
        { sessionId, guildId, channelId, ...(metrics ? { metrics } : {}) } satisfies SessionFinalizationJobData,
        {
            jobId,
            attempts: 1,
            removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
            // Kept for a month, not forever. A failed orchestration is worth
            // reading after the weekend it happened; keeping every one since the
            // instance was installed only grows Redis and slows the sweeps that
            // walk these sets.
            removeOnFail: { age: 30 * 24 * 3600 },
        },
    );
}

/** Fire-and-forget boundary retained for command/timer callers. */
export function launchSessionProcessing(sessionId: string, guildId: string, channelId?: string): void {
    void enqueueSessionProcessing(sessionId, guildId, channelId).catch((error) => {
        log.error(`Accodamento processing fallito per la sessione ${sessionId}`, error as Error);
        try {
            sessionPhaseManager.markFailed(sessionId, `Queue hand-off: ${(error as Error).message}`);
        } catch (markError) {
            log.error(`Impossibile marcare ERROR la sessione ${sessionId}`, markError as Error);
        }
    });
}

/**
 * How long to sleep while the outbox holds this session's fragments.
 *
 * Clamped at both ends: never tighter than the ordinary poll, never longer than
 * the blocked cadence, because the outbox's own clock can point at tomorrow
 * morning and this job still wants to notice a repair before then.
 */
function untilNextUploadAttempt(sessionId: string): number {
    const due = sessionNextArchiveAttemptAt(sessionId);
    if (due === null) return COMPLETION_POLL_MS;
    return Math.min(BLOCKED_POLL_MS, Math.max(COMPLETION_POLL_MS, due - Date.now()));
}

async function park(job: Job<SessionProcessingJobData>, token: string | undefined, delayMs: number): Promise<never> {
    await job.moveToDelayed(Date.now() + delayMs, token);
    throw new DelayedError();
}

/**
 * The ordinary park: something is working and this job looks again shortly.
 *
 * It also ends a block, and that is the only place the block ends: reaching
 * here means the session got past whatever was stopping it, so its deadline
 * clock must not keep running into the next outage.
 */
async function delaySessionPoll(
    job: Job<SessionProcessingJobData>,
    token?: string,
    delayMs: number = COMPLETION_POLL_MS,
): Promise<never> {
    if (job.data.blockedSince !== undefined) {
        await job.updateData({ ...job.data, blockedSince: undefined });
        job.data.blockedSince = undefined;
    }
    return park(job, token, delayMs);
}

/**
 * Has a table had long enough to repair what stopped its session?
 *
 * Undefined means the wait has not started, so nothing has expired — the first
 * failure stamps the clock and answers no, which is what makes «give up after a
 * week» not mean «give up on the first refusal after a week of uptime».
 */
export function ownerWaitExpired(since: number | undefined, now = Date.now()): boolean {
    return since !== undefined && now - since >= config.sessionLifecycle.ownerWaitMs;
}

/**
 * The park for a dependency only a person can repair, and its deadline.
 *
 * Two things separate it from the ordinary one. It looks again every five
 * minutes rather than every ten seconds — nobody fixes a billing page inside
 * ten seconds, and at that cadence a week of waiting is sixty thousand pointless
 * wakeups. And it does not wait forever: past `ownerWaitMs` the session stops,
 * visibly, with the reason written down. The audio is not at risk either way —
 * the recordings stay non-terminal, which is exactly what makes the janitor
 * skip them (`janitor.ts:312`).
 */
async function parkOnBlockedDependency(
    job: Job<SessionProcessingJobData>,
    token: string | undefined,
    reason: string,
): Promise<never> {
    const { sessionId, guildId } = job.data;

    if (ownerWaitExpired(job.data.blockedSince)) {
        await releaseGpuLease(guildId, sessionId);
        const days = Math.round(config.sessionLifecycle.ownerWaitMs / 86_400_000);
        sessionPhaseManager.markFailed(sessionId, `BLOCKED_GAVE_UP after ${days}d: ${reason}`);
        await monitor.endSession();
        throw new Error(`SESSION_BLOCKED_GAVE_UP: ${reason}`);
    }

    if (job.data.blockedSince === undefined) {
        const since = Date.now();
        await job.updateData({ ...job.data, blockedSince: since });
        job.data.blockedSince = since;
        log.warn(`Sessione ${sessionId} in attesa di una riparazione del tavolo: ${reason}`, { guildId, sessionId });
    }
    return park(job, token, BLOCKED_POLL_MS);
}

/**
 * Puts back a correction job that Redis lost.
 *
 * TRANSCRIBED is only a hand-off: the words are paid for and saved, and the
 * one thread to PROCESSED is a correction job. Nothing else ever re-queued it —
 * neither engine enqueues a TRANSCRIBED row, and the boot reset leaves it alone
 * — so a flushed Redis left the session polling here forever. Free to repeat:
 * the correction is regex-only, its job id is per fragment, and one in flight
 * is kept.
 */
async function requeueOrphanCorrections(sessionId: string, pending: Recording[]): Promise<void> {
    const transcribed = pending.filter(recording => recording.status === 'TRANSCRIBED');
    if (transcribed.length === 0) return;
    const campaignId = getSessionCampaignId(sessionId);
    for (const recording of transcribed) {
        // Re-read: the correction may have finished since the list was taken.
        const current = getRecording(recording.filename);
        if (current?.status !== 'TRANSCRIBED') continue;
        const segments = parseStoredTranscriptSegments(current.transcription_text);
        if (!segments) {
            const raw = parseStoredTranscriptSegments(current.raw_transcription_text);
            if (raw) {
                await finalizeTranscription({
                    sessionId, fileName: current.filename, segments: raw,
                    campaignId, userId: current.user_id,
                });
                recordingRepository.completeTranscriptRecovery(current.filename);
                continue;
            }

            recordingRepository.requestTranscriptRecovery(current.filename);
            const recovery = getRecording(current.filename);
            if (recovery?.transcript_recovery_state === 'remote_attempted') {
                recordingRepository.exhaustTranscriptRecovery(current.filename,
                    'TRANSCRIPT_RECOVERY_EXHAUSTED: companion fallback interrupted');
                continue;
            }
            if (recovery?.transcript_recovery_state !== 'needed') continue;
            if (await replaceTerminalJob(audioQueue, current.filename, true)) {
                await audioQueue.add('transcribe-job', {
                    sessionId, fileName: current.filename, filePath: current.filepath,
                    userId: current.user_id, transcriptRecovery: true,
                }, { jobId: current.filename, ...TRANSCRIBE_JOB_OPTIONS, attempts: 1 });
            }
            continue;
        }
        if (current.transcript_recovery_state) recordingRepository.completeTranscriptRecovery(current.filename);
        await enqueueCorrection({
            sessionId, fileName: current.filename, segments, campaignId, userId: current.user_id,
        }, true);
    }
}

async function runSessionProcessing(
    job: Job<SessionProcessingJobData>,
    token?: string,
): Promise<{ queued: number }> {
    const { sessionId, guildId, channelId } = job.data;
    monitor.startSession(sessionId);
    monitor.setRuntimePhase(sessionId, 'processing');
    log.info('Avvio mix e trascrizione sul worker isolato', { guildId, sessionId });

    try {
        const initial = getSessionRecordings(sessionId);
        if (initial.length === 0) throw new Error('Nessuna registrazione trovata');
        // CAPTURING means the writer has not closed the container yet. Uploading
        // it would durably preserve a truncated prefix and let the outbox call it
        // complete. Normal termination cannot reach this branch because it waits
        // for the shared flush; boot recovery converts abandoned captures to
        // PENDING only after the recording process is gone.
        if (initial.some(recording => recording.status === 'CAPTURING')) {
            log.warn(`Session ${sessionId} still has an open capture; waiting for flush/recovery.`, { guildId, sessionId });
            return delaySessionPoll(job, token);
        }
        // A storage outage during capture intentionally leaves closed chunks on
        // disk as PENDING. Before mixing or transcription, make those durable;
        // this is also the automatic resume path after credentials recover.
        const unsecured = initial.filter(recording => recording.status === 'PENDING');
        for (const recording of unsecured) {
            await enqueueArchiveUpload({
                guildId,
                sessionId,
                recordingFilename: recording.filename,
                objectKey: archiveRecordingKey(recording.filename, sessionId, guildId),
                localPath: recording.filepath,
            });
        }
        if (unsecured.length > 0) {
            log.warn(`Session ${sessionId} is waiting for ${unsecured.length} fragments to be secured.`, { guildId });
            if (resourceProtection.blocks(guildId, OBJECT_STORAGE_RESOURCE)) {
                return parkOnBlockedDependency(job, token, 'object storage incident open');
            }
            return delaySessionPoll(job, token, untilNextUploadAttempt(sessionId));
        }
        if (resourceProtection.blocks(guildId, OBJECT_STORAGE_RESOURCE)) {
            return parkOnBlockedDependency(job, token, 'object storage incident open');
        }

        /*
         * A master already in the archive is not built a second time.
         *
         * `mixCompleted` lives on the BullMQ job, so it only ever skipped a
         * repeat inside one job: a redeploy hands the session a fresh job, and
         * the whole Tree Mix ran again over hundreds of fragments for a file
         * finished hours before — twenty minutes of a shared core, or a wake-up
         * and six minutes of the table's own PC, for nothing. What the mix
         * leaves behind is durable and is what gets checked instead: the object
         * itself, and `master_starts_at`, the zero every transcript line is
         * positioned against — without which skipping would move every offset.
         */
        if (!job.data.mixCompleted
            && sessionRepository.getMasterStartsAt(sessionId) !== null
            && await sessionMasterExists(sessionId, guildId)) {
            log.info('Master already archived: skipping the mix', { guildId, sessionId });
            await job.updateData({ ...job.data, mixCompleted: true, queued: job.data.queued ?? 0 });
            job.data.mixCompleted = true;
        }

        if (!job.data.mixCompleted) {
            // The master is an archive artifact and mixing is deliberately
            // serialized. Persisting the completed step makes deploy recovery
            // idempotent instead of re-running FFmpeg at every poll.
            sessionPhaseManager.enterMixing(sessionId);
            const masterPath = await mixSessionAudio(sessionId, true, { deferArchive: true });
            const masterName = masterPath.split(/[\\/]/).pop()!;
            await enqueueArchiveUpload({
                guildId,
                sessionId,
                objectKey: archiveRecordingKey(masterName, sessionId, guildId),
                localPath: masterPath,
            });
            await job.updateData({ ...job.data, mixCompleted: true, queued: job.data.queued ?? 0 });
            job.data.mixCompleted = true;
            return delaySessionPoll(job, token);
        }

        const masterName = `session_${sessionId}_master.ogg`;
        const masterOutboxStatus = archiveObjectStatus(
            guildId, archiveRecordingKey(masterName, sessionId, guildId),
        );
        // Jobs persisted by the MP3-era worker have mixCompleted=true but no
        // outbox row. Reading both master names keeps those sessions moving;
        // new work uses the stronger verified outbox state.
        if (masterOutboxStatus !== 'completed' && !await sessionMasterExists(sessionId, guildId)) {
            return delaySessionPoll(job, token);
        }

        const recordings = getSessionRecordings(sessionId);
        let queued = job.data.queued ?? 0;

        const pending = recordings.filter(recording => !TERMINAL_RECORDING_STATUSES.has(recording.status));
        if (pending.length > 0) {
            sessionPhaseManager.enterTranscribing(sessionId);
            await requeueOrphanCorrections(sessionId, pending);

            // The cloud engine scales with the table's own BYOK quota instead of
            // a shared one, so it gets the concurrency the table configured for
            // itself. The table's own PC used to be pinned to one file at a
            // time — not because the card was full, but because nothing here
            // could know how full it was. Now the machine says, and the answer
            // is one until it has.
            const resolved = resolveTranscription(requireAiScope());

            if (resolved.engine === 'batch') {
                await runBatchTranscription(job, token, sessionId, resolved.batch, pending);
                // Either parked mid-batch above (threw DelayedError, unreachable
                // past this line) or just consumed/failed a finished one —
                // recheck shortly, exactly like the legacy path already does
                // while a correction job finishes.
                return delaySessionPoll(job, token);
            }

            // The card is taken for the whole session, not per fragment: the
            // transcriptions and the agentic pass that follow them are one
            // activity, and anything else that wants the machine — a portrait,
            // another table — queues behind it until the chronicle is published.
            // Idempotent, so polling this loop repeatedly only renews it.
            if (resolved.engine === 'remote') {
                await acquireGpuLease(guildId, sessionId, config.sessionLifecycle.gpuLeaseTtlMs);
            }

            const slotLimit = resolved.engine === 'cloud'
                ? resolved.cloud.concurrency
                // Sending more than it declared would not break anything — the
                // extra ones queue on the node — but the declared figure is the
                // only one that was measured on that hardware.
                : resolved.engine === 'remote'
                    ? remoteAsrCapacity(guildId, resolved.remote.url)
                    // No engine resolved at all: the loop below has nothing to
                    // enqueue anyway, and one is the harmless answer.
                    : 1;

            // PROCESSING/QUEUED already have a live or delayed BullMQ job
            // occupying a slot; only PENDING/SECURED still need one created.
            const busySlots = pending.filter(
                recording => recording.status === 'PROCESSING' || recording.status === 'QUEUED',
            ).length;
            const toEnqueue = pending
                .filter(recording => recording.status === 'PENDING' || recording.status === 'SECURED')
                .slice(0, Math.max(0, slotLimit - busySlots));

            for (const recording of toEnqueue) {
                // A deterministic live/delayed job means this recording is
                // already advancing. A terminal job with stale DB state is
                // removed and recreated so crash recovery cannot return an
                // inert BullMQ object forever.
                if (await replaceTerminalJob(audioQueue, recording.filename)) {
                    await audioQueue.add('transcribe-job', {
                        sessionId: recording.session_id,
                        fileName: recording.filename,
                        filePath: recording.filepath,
                        userId: recording.user_id,
                    }, { jobId: recording.filename, ...TRANSCRIBE_JOB_OPTIONS });
                    queued++;
                }
            }
            if (toEnqueue.length > 0) {
                await job.updateData({ ...job.data, mixCompleted: true, queued });
                job.data.queued = queued;
            }

            // The orchestration itself holds no long-lived lock: it sleeps
            // durably in Redis between observations.
            return delaySessionPoll(job, token);
        }

        // ERROR fragments are not stopped here. The orchestrator stops before
        // the chronicle while any hole is open, and it runs on the gateway,
        // which holds the Discord client: stopping on this isolated worker
        // instead meant the table was never told what it was waiting for.

        const workerMetrics = monitor.snapshotSession(sessionId);
        await enqueueSessionFinalization(sessionId, guildId, channelId, workerMetrics);
        monitor.discardSession(sessionId);

        log.info(`Sessione pronta per la finalizzazione (${queued} file accodati)`, { guildId, sessionId });
        return { queued };
    } catch (error) {
        if (error instanceof DelayedError) throw error;
        if (error instanceof Error && error.message.startsWith('SESSION_BLOCKED_GAVE_UP:')) throw error;
        recordCredentialIncident(guildId, error);
        if (isCredentialFailure(error) || error instanceof ResourceDependencyBlockedError
            || (error instanceof StorageNotConfiguredError && error.reason === 'degraded')) {
            const dependency = error instanceof ResourceDependencyBlockedError ? error.resource : 'storage';
            return parkOnBlockedDependency(job, token, `${dependency} degraded: ${(error as Error).message}`);
        }
        await releaseGpuLease(guildId, sessionId);
        sessionPhaseManager.markFailed(sessionId, `Processing worker: ${(error as Error).message}`);
        await monitor.endSession();
        throw error;
    }
}

export const sessionProcessingProcessor = (job: Job<SessionProcessingJobData>, token?: string) =>
    runWithSessionScope(job.data.sessionId, () => runSessionProcessing(job, token));
