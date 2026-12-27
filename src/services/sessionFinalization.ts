import { Client } from 'discord.js';
import { Job, Worker } from 'bullmq';
import { getSessionCampaignId } from '../db';
import { DiscordPublicationUnavailableError, waitForCompletionAndSummarize } from '../publisher';
import { monitor } from '../monitor';
import { logger } from '../utils/logger';
import { queueConnection } from './queue';
import { sessionPhaseManager } from './SessionPhaseManager';
import { aiResource, isCredentialFailure, recordCredentialIncident, ResourceDependencyBlockedError, resourceProtection } from './resourceProtection';
import { ownerWaitExpired, type SessionFinalizationJobData } from './sessionProcessing';
import { config } from '../config';
import { resolveGuildNotificationChannel } from './notificationChannel';
import { getGuildLocale, t } from '../i18n';
import {
    delayCloudFinalizationRetry,
    isIndefinitelyRetryableFinalizationError,
} from './finalizationRetry';

const log = logger('SessionFinalization');

/**
 * Is this the table's own computer being unusable, rather than a provider?
 *
 * The error alone cannot say: a blocked Ollama dependency reads the same whether
 * the machine is off or the table simply revoked something. The incident the
 * wake gate opens is what distinguishes them, so that is what gets asked.
 */
function blockedOnTableMachine(guildId: string, error: unknown): boolean {
    if (!(error instanceof ResourceDependencyBlockedError)) return false;
    if (error.resource !== aiResource('ollama')) return false;
    return resourceProtection.openIncidents(guildId)
        .some(incident => incident.resource === error.resource && incident.reason.startsWith('MACHINE_'));
}

export async function runSessionFinalization(
    client: Client,
    job: Job<SessionFinalizationJobData>,
    token?: string,
): Promise<{ status: string }> {
    const phase = sessionPhaseManager.getPhase(job.data.sessionId)?.phase;
    if (phase === 'DONE') return { status: 'already_done' };

    monitor.startSession(job.data.sessionId, job.data.metrics);
    monitor.setRuntimePhase(job.data.sessionId, 'finalization');
    const channel = await resolveGuildNotificationChannel(client, {
        guildId: job.data.guildId,
        campaignId: getSessionCampaignId(job.data.sessionId),
        channelId: job.data.channelId,
    });

    try {
        await waitForCompletionAndSummarize(client, job.data.sessionId, channel);
        job.data.machineOfflineSince = undefined;
        job.data.blockedSince = undefined;
        return { status: 'done' };
    } catch (error) {
        recordCredentialIncident(job.data.guildId, error);

        // Waiting for a computer somebody has to switch on is not the same wait
        // as a cloud provider outage, which ends by itself and is deliberately
        // retried without a limit (docs/DURABLE-CLOUD-SESSION-RETRIES.md). This
        // one has a deadline, and when it passes the session is put down where
        // the table can see it rather than left circling in the queue.
        if (blockedOnTableMachine(job.data.guildId, error)) {
            const since = job.data.machineOfflineSince ?? Date.now();
            job.data.machineOfflineSince = since;
            if (Date.now() - since >= config.sessionLifecycle.machineWaitMs) {
                sessionPhaseManager.markFailed(job.data.sessionId, 'Table machine never came back');
                if (channel) {
                    await channel.send(t(getGuildLocale(job.data.guildId), 'incident.machineGaveUp', {
                        hours: Math.round(config.sessionLifecycle.machineWaitMs / 3_600_000),
                        id: job.data.sessionId,
                    }));
                }
                throw error;
            }
        } else {
            // A later attempt reached beyond the machine. A new outage must
            // start a new wait, even when this attempt still needs a retry.
            job.data.machineOfflineSince = undefined;
        }

        // And the same again for what is not the machine: credit that ran out,
        // a key that was revoked, a bucket that was deleted. `isCredentialFailure`
        // is what puts these inside the indefinite retry below in the first
        // place — they are not transient, they are parked on purpose — so the
        // deadline has to be read before that branch, not after it.
        // A channel that was deleted, or a permission taken away, is the same
        // kind of wait: it ends when somebody repairs it, so it gets the same
        // deadline instead of a retry that never stops.
        const discordGone = error instanceof DiscordPublicationUnavailableError;
        if (isCredentialFailure(error) || discordGone) {
            const expired = ownerWaitExpired(job.data.blockedSince);
            job.data.blockedSince = job.data.blockedSince ?? Date.now();
            if (expired) {
                const days = Math.round(config.sessionLifecycle.ownerWaitMs / 86_400_000);
                sessionPhaseManager.markFailed(
                    job.data.sessionId,
                    `BLOCKED_GAVE_UP after ${days}d: ${discordGone ? 'DISCORD_CHANNEL_UNAVAILABLE' : error.classification.kind}`,
                );
                if (channel) {
                    await channel.send(t(getGuildLocale(job.data.guildId), 'incident.blockedGaveUp', {
                        days,
                        id: job.data.sessionId,
                    }));
                }
                throw error;
            }
        } else {
            job.data.blockedSince = undefined;
        }

        // Not when the orchestrator already gave the session up (ERROR): the
        // wake-up would only find it ERROR, fail anyway, and post a second,
        // wrong message to the table.
        if (isIndefinitelyRetryableFinalizationError(error)
            && sessionPhaseManager.getPhase(job.data.sessionId)?.phase !== 'ERROR') {
            // The monitor is process-local, while the delayed job is durable.
            // Carry the partial token/cost metrics inside the job before
            // releasing the interval; otherwise a deploy during the backoff
            // would lose the successful calls made before this failure.
            const metrics = monitor.snapshotSession(job.data.sessionId);
            if (metrics) {
                job.data.metrics = metrics;
            }
            monitor.discardSession(job.data.sessionId);
            return delayCloudFinalizationRetry(job, token, error, plan => {
                log.warn(
                    `Provider transitorio durante la finalizzazione; retry cloud #${plan.retryCount} tra ${Math.round(plan.delayMs / 1000)}s`,
                    {
                        sessionId: job.data.sessionId,
                        provider: plan.provider,
                        model: plan.model,
                        kind: plan.kind,
                    },
                );
            });
        }
        throw error;
    }
}

export function startFinalizationWorker(client: Client): Worker<SessionFinalizationJobData> | null {
    if (process.env.DISABLE_REDIS === 'true') return null;

    const worker = new Worker<SessionFinalizationJobData>(
        'session-finalization',
        (job: Job<SessionFinalizationJobData>, token?: string) => runSessionFinalization(client, job, token),
        {
            connection: queueConnection,
            concurrency: config.sessionLifecycle.finalizationConcurrency,
            // Ten minutes, not the hours a local summary can take: the lock is
            // renewed every 30s while this worker lives, so its only real job is
            // to bound how long a killed process keeps a session hostage. At two
            // hours a restart mid-summary left the session in SUMMARIZING with
            // the job still `active`, which is also the one state the boot
            // recovery cannot replace — so it re-queued nothing, in silence.
            lockDuration: 10 * 60 * 1000,
            lockRenewTime: 30_000,
            maxStalledCount: 1,
        },
    );

    worker.on('failed', (job, error) => {
        log.error(`Finalizzazione fallita per ${job?.data.sessionId || job?.id}`, error);
    });
    const shutdown = () => void worker.close();
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    log.info(`Worker finalizzazione avviato sul gateway (concurrency=${config.sessionLifecycle.finalizationConcurrency})`);
    return worker;
}
