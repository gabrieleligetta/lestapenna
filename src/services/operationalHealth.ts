import * as os from 'os';
import { Client } from 'discord.js';
import { db } from '../db/client';
import { config } from '../config';
import { logger } from '../utils/logger';
import { checkDiskSpace } from '../monitor/utils';
import { getActiveRecordingCount } from '../state/sessionState';
import {
    audioQueue,
    correctionQueue,
    sessionFinalizationQueue,
    sessionProcessingQueue,
    archiveUploadQueue,
} from './queue';
import { getProcessRole } from './processRole';
import { readEventLoop } from './eventLoopMetrics';
import { archiveUploadStats } from './archiveUploadOutbox';
import { audioSlotState } from './audioWorkSlot';
import { corruptStoredJsonStats } from '../utils/storedJson';

const log = logger('OperationalHealth');
const LAG_SAMPLE_MS = 1000;
/**
 * The old measure, kept because it is what the field has been reading.
 *
 * It holds one sample and can only report the last one: a 400 ms block between
 * two reads of `/health` never existed as far as this number is concerned. The
 * histogram beside it is what the alerts now decide on.
 */
let eventLoopLagMs = 0;
let lastCriticalSignature = '';

/** Past this, on the p99 rather than on a single sample, voices start to slip. */
const CRITICAL_LOOP_P99_MS = 500;
/** A loop this busy has no headroom left for another table's speakers. */
const CRITICAL_LOOP_UTILIZATION = 0.7;

const lagTimer = setInterval(() => {
    const expected = Date.now() + LAG_SAMPLE_MS;
    setTimeout(() => {
        eventLoopLagMs = Math.max(0, Date.now() - expected);
    }, LAG_SAMPLE_MS).unref?.();
}, LAG_SAMPLE_MS);
lagTimer.unref?.();

async function queueState(queue: any) {
    const counts = await queue.getJobCounts();
    const waiting = await queue.getJobs(['waiting', 'delayed'], 0, 0, true);
    const oldest = waiting[0]?.timestamp as number | undefined;
    return {
        waiting: (counts.waiting || 0) + (counts.delayed || 0),
        active: counts.active || 0,
        failed: counts.failed || 0,
        oldestWaitingMs: oldest ? Math.max(0, Date.now() - oldest) : 0,
    };
}

export async function getOperationalHealth() {
    const [audio, correction, sessions, finalization, archiveQueue, activeRecordings] = await Promise.all([
        queueState(audioQueue),
        queueState(correctionQueue),
        queueState(sessionProcessingQueue),
        queueState(sessionFinalizationQueue),
        queueState(archiveUploadQueue),
        getActiveRecordingCount(),
    ]);
    const freeRamMB = Math.round(os.freemem() / 1024 / 1024);
    const disk = checkDiskSpace();
    // A session with an outstanding Gemini batch job gets a ~50h threshold
    // (Google's own 48h hard cap on a batch, plus margin) instead of 2h —
    // otherwise every legitimate batch session pages this as stuck a couple
    // hours into a job that is working exactly as designed.
    // A session waiting on its own table's incident is not the operator's
    // problem and must not page: that guild has already been told, daily, and
    // the wait is by design until `ownerWaitMs` runs out. Without this exclusion
    // every legitimately parked session would read as stuck within two hours,
    // which is the fastest way to teach somebody to ignore the alert.
    const sessionState = db.prepare(`
        SELECT
          SUM(CASE WHEN processing_phase = 'ERROR' THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN processing_phase NOT IN ('IDLE', 'DONE', 'ERROR', '')
                    AND processing_phase IS NOT NULL
                    AND phase_started_at < CASE
                        WHEN batch_transcription_job IS NOT NULL THEN ?
                        ELSE ?
                    END
                    AND NOT EXISTS (
                        SELECT 1 FROM resource_incident i
                        WHERE i.guild_id = sessions.guild_id AND i.status = 'open'
                    )
              THEN 1 ELSE 0 END) AS stuck
        FROM sessions
    `).get(
        Date.now() - 50 * 60 * 60 * 1000,
        Date.now() - 2 * 60 * 60 * 1000,
    ) as { failed: number | null; stuck: number | null };

    const eventLoop = readEventLoop();
    // How many heavy FFmpeg passes the worker is allowing itself right now, and
    // why: the limit collapses to one while any table is recording.
    const audioSlots = await audioSlotState();
    const archive = { ...archiveUploadStats(), uploadConcurrency: config.audioPipeline.uploadConcurrency };
    // How big the database is and how much of it is already dead space, so the
    // growth is visible without opening a shell on the machine. Two pragmas,
    // both O(1) — `page_count` is a header field, not a scan.
    const pageSize = db.pragma('page_size', { simple: true }) as number;
    const database = {
        sizeMB: Number(((db.pragma('page_count', { simple: true }) as number) * pageSize / 1048576).toFixed(1)),
        freeMB: Number(((db.pragma('freelist_count', { simple: true }) as number) * pageSize / 1048576).toFixed(1)),
    };
    const criticalReasons = [
        ...(eventLoop.p99Ms > CRITICAL_LOOP_P99_MS ? [`event_loop_p99=${eventLoop.p99Ms}ms`] : []),
        ...(eventLoop.utilization > CRITICAL_LOOP_UTILIZATION
            ? [`event_loop_utilization=${eventLoop.utilization}`]
            : []),
        ...(freeRamMB < 2048 ? [`free_ram=${freeRamMB}MB`] : []),
        ...(disk && disk.freeGB < 5 ? [`free_disk=${disk.freeGB.toFixed(1)}GB`] : []),
        ...(archive.blocked > 0 ? [`archive_upload_blocked=${archive.blocked}`] : []),
        ...(archive.sourceMissing > 0 ? [`archive_source_missing=${archive.sourceMissing}`] : []),
        // Counted since this endpoint existed and reported to nobody: a session
        // that stops with no incident to explain it is the one failure shape
        // this file cannot attribute to a table, which makes it exactly the one
        // worth waking the operator for.
        ...(sessionState.stuck ? [`sessions_stuck=${sessionState.stuck}`] : []),
    ];

    return {
        status: criticalReasons.length > 0 ? 'degraded' : 'ok',
        role: getProcessRole(),
        timestamp: new Date().toISOString(),
        activeRecordings,
        eventLoopLagMs,
        // The window the alerts read: p99 and max see the block the single
        // sample above misses, utilization says how much thread is left.
        eventLoop,
        freeRamMB,
        loadAverage1m: Number(os.loadavg()[0].toFixed(2)),
        disk,
        sessions: { failed: sessionState.failed || 0, stuck: sessionState.stuck || 0 },
        database,
        queues: { sessions, audio, correction, finalization, archive: archiveQueue },
        archive,
        audioSlots,
        // Rows this process wrote and could not read back. Not critical — a
        // single corrupt legacy row must not page anybody at 3am — but it is the
        // one class of failure that leaves no other trace anywhere.
        corruptStoredJson: corruptStoredJsonStats(),
        criticalReasons,
    };
}

/** Sends one DM on entering/changing a critical state, never once per tick. */
export function startOperationalAlerts(client: Client): void {
    const check = async () => {
        try {
            const health = await getOperationalHealth();
            const signature = health.criticalReasons.sort().join('|');
            if (!signature) {
                lastCriticalSignature = '';
                return;
            }
            if (signature === lastCriticalSignature) return;
            lastCriticalSignature = signature;
            log.error(`Infrastructure degraded: ${health.criticalReasons.join(', ')}`);
            if (!config.discord.developerId) return;
            const developer = await client.users.fetch(config.discord.developerId);
            await developer.send(`🚨 **Lestapenna infrastructure degraded**\n${health.criticalReasons.join('\n')}`);
        } catch (error) {
            log.warn(`Operational health check failed: ${(error as Error).message}`);
        }
    };
    const timer = setInterval(() => void check(), 60_000);
    timer.unref?.();
    void check();
}
