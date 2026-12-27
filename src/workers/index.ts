/**
 * Workers Entry Point
 */

import { Worker, Job } from 'bullmq';
import { updateRecordingStatus } from '../db';
import { scribaProcessor } from './scriba';
import { correctionProcessor } from './correction';
import { sessionProcessingProcessor } from '../services/sessionProcessing';
import {
    dispatchDueArchiveUploads,
    processArchiveUpload,
    reconcileLocalArchiveUploads,
} from '../services/archiveUploadOutbox';

import { config } from '../config';
import { logger } from '../utils/logger';

const log = logger('Workers');

export * from './scriba';
export * from './correction';
export * from './utils';

export function startWorker() {
    const audioConcurrency = config.sessionLifecycle.audioWorkerConcurrency;
    const audioWorker = new Worker('audio-processing', scribaProcessor, {
        connection: {
            host: config.redis.host,
            port: config.redis.port
        },
        // Each guild now runs its own remote PC (tenant_ai_settings, not a
        // shared REMOTE_WHISPER_URL), so this pool no longer protects "one
        // remote PC" from two guilds at once — sessionProcessing.ts already
        // keeps the remote engine to one file in flight per session. What
        // this bounds instead is total concurrent audio work on the shared
        // VM itself, across every guild and both engines.
        concurrency: audioConcurrency,
        // The lock is not "how long the job may take" — a live worker renews it
        // every 30s for as long as it runs, so a two-hour transcription is safe
        // under a ten-minute lock. What the number really sets is how long a
        // *dead* worker's job stays unrecoverable: at two hours, an ungraceful
        // restart parked the file until the lock expired, with nothing waiting
        // for it able to say so.
        lockDuration: 10 * 60 * 1000,
        lockRenewTime: 30000,  // 20 missed renewals before the lock is given up
        maxStalledCount: 1,    // Allow one stall recovery before declaring failure
    });

    const correctionWorker = new Worker('correction-processing', correctionProcessor, {
        connection: {
            host: config.redis.host,
            port: config.redis.port
        },
        concurrency: 2
    });

    const sessionWorker = new Worker('session-processing', sessionProcessingProcessor, {
        connection: {
            host: config.redis.host,
            port: config.redis.port
        },
        // Orchestrations may wait on different tables' remote transcription at
        // once. sessionProcessing.ts still serializes the CPU-heavy mix itself.
        concurrency: config.sessionLifecycle.orchestrationConcurrency,
        // Waiting sessions park themselves in Redis's delayed set. The lock is
        // only needed for one short orchestration step (or the initial mix), so
        // a crashed worker can be recovered within minutes rather than 26h.
        lockDuration: 10 * 60 * 1000,
        lockRenewTime: 30_000,
        maxStalledCount: 1,
    });

    const archiveWorker = new Worker('archive-upload', processArchiveUpload, {
        connection: { host: config.redis.host, port: config.redis.port },
        concurrency: config.audioPipeline.uploadConcurrency,
        lockDuration: 10 * 60 * 1000,
        lockRenewTime: 30_000,
        maxStalledCount: 2,
    });
    let archiveDispatchRunning = false;
    const dispatchArchive = () => {
        if (archiveDispatchRunning) return;
        archiveDispatchRunning = true;
        void dispatchDueArchiveUploads().catch(error => log.warn(`Archive dispatch failed: ${(error as Error).message}`))
            .finally(() => { archiveDispatchRunning = false; });
    };
    const archiveDispatchTimer = setInterval(dispatchArchive, config.audioPipeline.uploadDispatchIntervalMs);
    archiveDispatchTimer.unref();
    void reconcileLocalArchiveUploads()
        .then(result => log.info(`Archive reconciliation: ${result.present} already present, ${result.queued} queued`))
        .catch(error => log.warn(`Archive reconciliation deferred: ${(error as Error).message}`))
        .finally(dispatchArchive);

    const handleFailure = (workerName: string) => async (job: Job | undefined, err: Error) => {
        const attemptsMade = job?.attemptsMade || 0;
        const maxAttempts = job?.opts.attempts || 1;

        if (attemptsMade >= maxAttempts) {
            log.error(`[${workerName}] Job ${job?.id} MORTO dopo ${attemptsMade} tentativi`, err);

            if (job?.data?.fileName && !job.data.transcriptRecovery) {
                try {
                    updateRecordingStatus(job.data.fileName, 'ERROR', null, `Job Failed: ${err.message}`);
                    log.info(`[${workerName}] Stato DB aggiornato a ERROR per ${job.data.fileName}`);
                } catch (dbErr) {
                    log.error(`[${workerName}] Impossibile aggiornare DB per job fallito`, dbErr as Error);
                }
            }
        } else {
            log.warn(`[${workerName}] Job ${job?.id} fallito (tentativo ${attemptsMade}/${maxAttempts}): ${err.message}. Riprovo...`);
        }
    };

    audioWorker.on('failed', handleFailure('Scriba'));
    correctionWorker.on('failed', handleFailure('Correttore'));
    sessionWorker.on('failed', handleFailure('Sessione'));
    archiveWorker.on('failed', handleFailure('Archivio'));

    log.info(`Workers avviati: Session orchestration (${config.sessionLifecycle.orchestrationConcurrency}, mix seriale), Scriba (${audioConcurrency}), Correttore (2)`);

    // Graceful shutdown handler
    const shutdown = async () => {
        log.info('Avvio graceful shutdown dei worker...');
        try {
            await Promise.allSettled([
                audioWorker.close(),
                correctionWorker.close(),
                sessionWorker.close(),
                archiveWorker.close(),
            ]);
            clearInterval(archiveDispatchTimer);
            log.info('Workers chiusi con successo.');
        } catch (err) {
            log.error('Errore durante shutdown worker', err as Error);
        }
    };

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);

    return { audioWorker, correctionWorker, sessionWorker, archiveWorker, shutdown };
}
