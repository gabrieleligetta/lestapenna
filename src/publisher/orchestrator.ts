/**
 * Publisher - Orchestrator (Wait & Logic)
 */

import { Client, TextChannel } from 'discord.js';
import {
    getSessionRecordings,
    getSessionCampaignId,
    getCampaignById,
    getGuildConfig,
    getSessionGuildId,
    sessionLifecycleRepository,
} from '../db';
import { monitor } from '../monitor';
import { PipelineService } from './services/PipelineService';
import { IngestionService } from './services/IngestionService';
import { NotificationService } from './services/NotificationService';
import { sessionPhaseManager } from '../services/SessionPhaseManager';
import { requestRemoteWhisperShutdown } from '../services/remoteWhisperPower';
import { acquireGpuLease, releaseGpuLease, renewGpuLease } from '../bard/ai/gpuLease';
import { currentAiScope } from '../bard/ai/ambientScope';

const cardHeartbeats = new Map<string, NodeJS.Timeout>();

/**
 * Keeps the table's card for as long as the chronicle takes to write.
 *
 * The lease is taken when the first fragment goes out for transcription
 * (`sessionProcessing.ts`) and renewed there on every poll — but that loop ends
 * with the last fragment, and the phases that follow are the long ones. Its TTL
 * is ten minutes; the agentic pass measured on 2026-09-10 took fifty-three. So
 * the card sat there holding 14,6 GB of weights while the lock said free, and
 * any portrait or `askBard` arriving in that window could have evicted the model
 * the session was in the middle of using.
 *
 * A heartbeat at half the TTL, because the renew already exists for exactly this
 * («the gaps an agentic pass leaves while it runs tools») and had never been
 * called. Unref'd: it must never be the reason a process stays alive.
 */
async function holdSessionCard(sessionId: string): Promise<void> {
    const guildId = currentAiScope()?.guildId;
    if (!guildId) {
        // Without a scope the card is simply never held, and the symptom is the
        // bug this function exists to prevent: a portrait evicting the model
        // mid-chronicle, fifty minutes in, looking like the session crashed.
        console.warn(`[Monitor] ⚠️ No AI scope for ${sessionId}: the GPU lease will not be held for this session`);
        return;
    }
    const ttlMs = config.sessionLifecycle.gpuLeaseTtlMs;
    await acquireGpuLease(guildId, sessionId, ttlMs);
    const timer = setInterval(() => { void renewGpuLease(guildId, sessionId); }, Math.floor(ttlMs / 2));
    timer.unref();
    cardHeartbeats.set(sessionId, timer);
}

/**
 * Gives the table's card back at the end of the session.
 *
 * The lease was taken when the first fragment went out for transcription and has
 * covered everything since — the transcriptions, the agentic pass, the
 * ingestion. Here the activity is over, so whatever has been queueing behind it
 * (a portrait, most likely) can start. Before the shutdown request, not after:
 * releasing a lease to a machine that is powering off would fail for nothing.
 *
 * The heartbeat stops first, and that order is the whole point: a renew that
 * fires after the release takes the card straight back, and nothing would ever
 * hand it over again.
 *
 * Never throws. It runs on both the success and the failure path, and the lease
 * expires on its own if this call does not arrive.
 */
async function releaseSessionCard(sessionId: string): Promise<void> {
    const timer = cardHeartbeats.get(sessionId);
    if (timer) {
        clearInterval(timer);
        cardHeartbeats.delete(sessionId);
    }
    const guildId = currentAiScope()?.guildId;
    if (guildId) await releaseGpuLease(guildId, sessionId);
}
import { t, getGuildLocale } from '../i18n';
import { recordSessionCostSummary } from '../services/sessionCostSummary';
import { runWithSessionScope } from '../bard/ai/scope';
import { isIndefinitelyRetryableFinalizationError } from '../services/finalizationRetry';
import type { SessionPipelineStep } from '../db/repositories/SessionLifecycleRepository';
import { config } from '../config';

export class DiscordPublicationUnavailableError extends Error {
    readonly finalizationRetry = { provider: 'discord', model: 'channel', kind: 'UNAVAILABLE' };
    constructor(public readonly sessionId: string) {
        super(`No accessible Discord publication channel for session ${sessionId}`);
        this.name = 'DiscordPublicationUnavailableError';
    }
}

/**
 * Waits for transcription to finish, then produces summary, RAG and publication.
 *
 * The scope is established here rather than in the callers because there are
 * nine of them and two have no command context at all: the end of a session as
 * seen by `voiceStateUpdate`, and the technical duration cap fired by a timer.
 * The most expensive phases of the whole pipeline — analyst and writer — live
 * inside this function, so it is the last point at which getting the table
 * wrong is still possible.
 *
 * It goes through `runWithSessionScope` like every other entry point, and not
 * through `runWithAiScope` directly, because the scope is not the only thing a
 * session carries: the card lease is the other, and the phases below are the
 * ones that use the table's own Ollama. Establishing the scope by hand here left
 * them presenting no lease, each taking an implicit one, and queueing behind the
 * lease of the very session they are finishing — which `releaseSessionCard()`
 * hands back only once the chronicle is published.
 */
export async function waitForCompletionAndSummarize(client: Client, sessionId: string, channel?: TextChannel): Promise<void> {
    return runWithSessionScope(sessionId, () => runCompletionAndSummarize(client, sessionId, channel));
}

// MAX_WAIT_TIME (in awaitAndFinalize) is not a safe upper bound for every
// caller: the durable path (sessionProcessing.ts) never actually waits there —
// it only enqueues finalization once it already sees zero pending recordings,
// so the loop resolves instantly for it. It IS live for callers that skip that
// path (e.g. the admin debug command's single-file test stream), and a
// batch-engine session can legitimately still be mid-flight at Google for up
// to 48h — do not "fix" it down assuming 24h is generous.
async function runCompletionAndSummarize(client: Client, sessionId: string, channel?: TextChannel): Promise<void> {
    await holdSessionCard(sessionId);
    // Every exit gives the card back, not only success and the summary catch:
    // the holes stop, the ERROR short-circuit and the timeout used to return
    // with the heartbeat still running, renewing the lease of a finished
    // session for as long as the process lived. A live heartbeat is what says
    // the card was not handed back yet.
    try {
        await awaitAndFinalize(client, sessionId, channel);
    } finally {
        if (cardHeartbeats.has(sessionId)) await releaseSessionCard(sessionId);
    }
}

async function awaitAndFinalize(client: Client, sessionId: string, channel?: TextChannel): Promise<void> {
    const CHECK_INTERVAL = config.sessionLifecycle.completionPollMs;
    const MAX_WAIT_TIME = config.sessionLifecycle.finalizationWaitTimeoutMs;
    const startTime = Date.now();

    console.log(`[Monitor] ⏳ In attesa completamento sessione ${sessionId}...`);

    // Initialize services
    const pipelineService = new PipelineService();
    const ingestionService = new IngestionService();
    const notificationService = new NotificationService();

    while (true) {
        // 1. Check Timeout
        if (Date.now() - startTime > MAX_WAIT_TIME) {
            console.error(`[Monitor] ⏱️ Timeout sessione ${sessionId} (${Math.round(MAX_WAIT_TIME / 3_600_000)}h superate)`);
            await monitor.endSession();
            recordSessionCostSummary(sessionId, 'FAILED');
            if (channel) {
                await channel.send(t(getGuildLocale(channel.guild.id), 'publish.timeout', { id: sessionId }));
            }
            throw new Error('Wait Timeout');
        }

        // 1b. Session marked ERROR by the recorder's safety net (mix/enqueue failed):
        // no point polling for 24h — warn immediately and stop.
        const phaseInfo = sessionPhaseManager.getPhase(sessionId);
        if (phaseInfo?.phase === 'ERROR') {
            console.error(`[Monitor] ❌ Sessione ${sessionId} marcata ERROR durante l'attesa. Interrompo.`);
            await monitor.endSession();
            recordSessionCostSummary(sessionId, 'FAILED');
            if (channel) {
                await channel.send(t(getGuildLocale(channel.guild.id), 'publish.mixFailed', { id: sessionId }));
            }
            throw new Error('Session marked as ERROR during wait');
        }

        // 2. Check Database State
        const recordings = getSessionRecordings(sessionId);
        const pending = recordings.filter(r => ['CAPTURING', 'PENDING', 'SECURED', 'QUEUED', 'PROCESSING', 'TRANSCRIBED'].includes(r.status));
        const errors = recordings.filter(r => r.status === 'ERROR');

        if (pending.length > 0) {
            // Still processing
            await new Promise(resolve => setTimeout(resolve, CHECK_INTERVAL));
            continue;
        }

        // 3. All files processed (or errored) -> Proceed to finalization
        console.log(`[Monitor] ✅ Sessione ${sessionId}: Tutti i file processati.`);

        // 4. Force model unload (Blocking) - via PipelineService
        await pipelineService.unloadModels();

        /*
         * A hole stops the evening here, before the chronicle is written.
         *
         * The two halves of this are decided in different places and have to
         * agree: a fragment no engine could read must not kill the run
         * (`sessionBatchTranscription.ts` marks it ERROR and carries on), and it
         * must not be quietly written out of the session either. The chronicle,
         * the RAG cards and the recap are produced once, from the transcript as
         * it stands, so passing through with holes spends the table's money on
         * material that is knowingly incomplete — and the correction they make
         * afterwards arrives too late to be in any of it.
         *
         * So the run waits, and what it waits for is a person: the fragment's
         * audio is still there, and the transcript page offers the two ways out
         * — write down what was said, or throw the fragment away. Either one
         * clears the ERROR, and the resume button starts this pass again with
         * nothing left to hold it.
         */
        if (errors.length > 0) {
            const reason = `TRANSCRIPTION_HOLES: ${errors.length} fragments could not be transcribed`;
            console.warn(`[Monitor] ⏸️ Sessione ${sessionId}: ${reason}. Aspetto il tavolo.`);
            sessionPhaseManager.markFailed(sessionId, reason);
            // Waiting for a person only works if the person is told. The live
            // channel is gone on the recovery path — `channel` is undefined there
            // — so the table's own configured channel is what this is addressed
            // to, the same pair the boot recovery already resolves.
            const holesGuildId = getSessionGuildId(sessionId);
            const noticeChannelId = holesGuildId
                ? getGuildConfig(holesGuildId, 'summary_channel_id')
                    || getGuildConfig(holesGuildId, 'cmd_channel_id')
                : null;
            if (holesGuildId && noticeChannelId) {
                try {
                    const target = await client.channels.fetch(noticeChannelId);
                    if (target?.isTextBased() && 'send' in target) {
                        await target.send(t(getGuildLocale(holesGuildId), 'publish.transcriptionHoles', {
                            id: sessionId,
                            count: String(errors.length),
                        }));
                    }
                } catch (error) {
                    // Never fatal: the session is already parked and the web app
                    // says the same thing. A channel that was deleted or a
                    // permission taken away must not turn a pause into a crash.
                    console.warn(`[Monitor] Avviso buchi non recapitato per ${sessionId}: ${error}`);
                }
            }
            await monitor.endSession();
            recordSessionCostSummary(sessionId, 'FAILED');
            return;
        }

        // 5. Generate Summary and RAG
        const campaignId = getSessionCampaignId(sessionId);
        // Resolved from the session, NOT from the channel: on the recovery path `channel`
        // is undefined and the old guild lookup silently skipped processBatchEvents.
        const activeCampaign = campaignId ? getCampaignById(campaignId) : undefined;

        if (!campaignId) {
            console.error(`[Monitor] ❌ Nessuna campagna per sessione ${sessionId}`);
            await monitor.endSession();
            recordSessionCostSummary(sessionId, 'FAILED');
            throw new Error('No campaign found');
        }

        if (channel) {
            await channel.send(t(getGuildLocale(channel.guild.id), 'publish.transcriptionDone'));
        }

        let activeStep: SessionPipelineStep | null = null;
        try {
            // Only the Discord post is left and there is still nowhere to post
            // it: park now. Going on would re-run the name normalization below
            // — embeddings and AI confirmations, uncached — on every wake of an
            // indefinite retry, for a result nothing downstream still needs.
            if (!channel
                && sessionLifecycleRepository.isComplete(sessionId, 'TRANSCRIPTS_ARCHIVED')
                && !sessionLifecycleRepository.isComplete(sessionId, 'DISCORD_PUBLISHED')) {
                throw new DiscordPublicationUnavailableError(sessionId);
            }

            // 📍 PHASE: SUMMARIZING
            sessionPhaseManager.setPhase(sessionId, 'SUMMARIZING');
            activeStep = 'SUMMARY_READY';
            /*
             * The result the steps below consume, kept with the step itself.
             *
             * The summary has its own cache, but the name normalization on top
             * of it does not: embeddings and AI confirmations, bought again on
             * every resume. And bought against a database the domain step may
             * already have changed, so a resumed run could publish names that
             * differ from the ones it wrote. Written once, read back after.
             */
            const summaryStep = sessionLifecycleRepository.getStep(sessionId, activeStep);
            let result: any = summaryStep?.status === 'COMPLETED' ? summaryStep.metadata?.result : undefined;
            if (!result) {
                if (!summaryStep || summaryStep.status !== 'COMPLETED') {
                    sessionLifecycleRepository.beginStep(sessionId, activeStep);
                }
                result = await pipelineService.generateSessionSummary(sessionId, campaignId);
                sessionLifecycleRepository.completeStep(sessionId, activeStep, { result });
            }

            // No transcript and no notes: nothing to ingest, nothing to
            // announce, and — the part that used to go wrong — nothing to
            // number. Every recording ended up unprocessed, so this session is
            // already invisible to `getAvailableSessions`; assigning it a
            // `session_number` anyway (publishToDiscord's job, further down)
            // only burned a number forever, leaving a permanent gap between
            // the sidebar's count and the journal's highest label.
            if (result.isEmpty) {
                console.warn(`[Monitor] ⚠️ Sessione ${sessionId} senza trascrizione e senza note: nessuna pubblicazione, nessun numero assegnato.`);
                // Everything below used to run before DONE was written, so a
                // crash in between told the table a second time that its evening
                // was empty. Saying it once is the whole job here.
                if (channel && !sessionLifecycleRepository.isComplete(sessionId, 'DONE')) {
                    await channel.send(t(getGuildLocale(channel.guild.id), 'publish.emptySession'));
                }
                await monitor.endSession();
                recordSessionCostSummary(sessionId, 'COMPLETED');
                sessionPhaseManager.setPhase(sessionId, 'DONE');
                sessionLifecycleRepository.completeStep(sessionId, 'DONE', { empty: true });
                await releaseSessionCard(sessionId);
                await requestRemoteWhisperShutdown(sessionId);
                return;
            }

            // 📍 PHASE: INGESTING (RAG base ingestion & DB Sync)
            sessionPhaseManager.setPhase(sessionId, 'INGESTING');

            // First process and validate all batch events (Loot, NPCs, Monsters, Atlas, etc.)
            // and sync them to RAG
            if (activeCampaign) {
                activeStep = 'DOMAIN_APPLIED';
                if (!sessionLifecycleRepository.isComplete(sessionId, activeStep)) {
                    sessionLifecycleRepository.beginStep(sessionId, activeStep);
                    await ingestionService.processBatchEventsForFinalization(campaignId, sessionId, result, channel);
                    sessionLifecycleRepository.completeStep(sessionId, activeStep);
                }
            }

            // Then ingest the final narrative summary into RAG
            // This ensures entity references (like new NPC IDs) are valid in DB
            activeStep = 'RAG_SYNCED';
            if (!sessionLifecycleRepository.isComplete(sessionId, activeStep)) {
                sessionLifecycleRepository.beginStep(sessionId, activeStep);
                await ingestionService.syncRag(campaignId, sessionId, result, channel);
                ingestionService.updateSessionTitle(sessionId, result.title);
                sessionLifecycleRepository.completeStep(sessionId, activeStep);
            }

            // Archive is part of publication correctness. Email uses the same
            // generated files but remains best-effort and never changes DONE.
            activeStep = 'TRANSCRIPTS_ARCHIVED';
            if (!sessionLifecycleRepository.isComplete(sessionId, activeStep)) {
                sessionLifecycleRepository.beginStep(sessionId, activeStep);
                // The email reads the number from the session row. Publication
                // used to assign it only afterwards, so a healthy new session
                // reached Discord as #20 but its already-sent email said #?.
                // Reserve it atomically here; publishSummary() is idempotent and
                // will reuse the same value a few lines below.
                sessionLifecycleRepository.assignSessionNumber(sessionId, campaignId);
                // Marked before the send, not after: the step is called
                // EMAIL_ATTEMPTED because an attempt is what can be promised.
                // Completing it afterwards meant a crash between delivery and
                // that write sent the table a second copy of the same recap,
                // and a recap arriving twice is worse than one that never
                // arrives — the archive upload is judged separately below.
                // And read back on the way in: a run killed mid-send, or one whose
                // archive failed after the email left, resumes here and must
                // only archive.
                const emailAttempted = sessionLifecycleRepository.isComplete(sessionId, 'EMAIL_ATTEMPTED');
                if (!emailAttempted) {
                    sessionLifecycleRepository.completeStep(sessionId, 'EMAIL_ATTEMPTED', { status: 'sending' });
                }
                const delivery = await notificationService.sendEmailRecap(sessionId, campaignId, result, emailAttempted);
                // The outcome, written over the placeholder: completing a step
                // again keeps it COMPLETED and only refreshes what it says, so
                // the ledger still records whether the recap actually left.
                if (!emailAttempted) {
                    sessionLifecycleRepository.completeStep(sessionId, 'EMAIL_ATTEMPTED', { status: delivery.email });
                }
                sessionLifecycleRepository.completeStep(sessionId, activeStep, { archived: delivery.archived });
            }

            // 📍 PHASE: PUBLISHING
            sessionPhaseManager.setPhase(sessionId, 'PUBLISHING');
            activeStep = 'DISCORD_PUBLISHED';
            if (!sessionLifecycleRepository.isComplete(sessionId, activeStep)) {
                // Inside the gate: once the post is out, a missing channel must
                // not stop the steps after it forever.
                if (!channel) throw new DiscordPublicationUnavailableError(sessionId);
                sessionLifecycleRepository.beginStep(sessionId, activeStep);
                await notificationService.publishToDiscord(client, sessionId, result, channel);
                sessionLifecycleRepository.completeStep(sessionId, activeStep);
            }

            // The operator's report is a paid action like any other — a model
            // call, an email and an upload — so it is written down like any
            // other. Being the last step to carry an `activeStep` also matters:
            // the catch below reports against whatever this variable holds, and
            // while this work belonged to no step a failure here was recorded
            // against the publish that had already succeeded.
            activeStep = 'METRICS_REPORTED';
            if (!sessionLifecycleRepository.isComplete(sessionId, activeStep)) {
                sessionLifecycleRepository.beginStep(sessionId, activeStep);
                await notificationService.reportMetrics();
                recordSessionCostSummary(sessionId, 'COMPLETED');
                sessionLifecycleRepository.completeStep(sessionId, activeStep);
            }

            // Test session notification
            if (sessionId.startsWith("test-") && channel) {
                await channel.send(t(getGuildLocale(channel.guild.id), 'publish.testReportSent'));
            }

            // 📍 PHASE: DONE
            sessionPhaseManager.setPhase(sessionId, 'DONE');
            sessionLifecycleRepository.completeStep(sessionId, 'DONE');
            console.log(`[Monitor] ✅ Sessione ${sessionId} conclusa con successo.`);
            await releaseSessionCard(sessionId);
            await requestRemoteWhisperShutdown(sessionId);
            return; // Success exit

        } catch (err: any) {
            console.error(`[Monitor] ❌ Errore fase finale riassunto:`, err);
            // A session that fails still has to give the card back. It would
            // expire on its own, but leaving it held means everything queued
            // behind waits out the whole TTL for a session that is already over.
            await releaseSessionCard(sessionId);
            const failedPhase = sessionPhaseManager.getPhase(sessionId)?.phase;
            // One predicate for the ledger and for the throw, and it is the
            // worker's own: an exhausted quota is not `retryable` on the
            // classification, yet the worker parks it (with a deadline) until
            // the table's key recovers, and the act checkpoints make the rerun
            // free. Deciding the two separately recorded it as retryable, marked
            // ERROR here anyway, and woke the parked job into «marked ERROR
            // during wait». Only while SUMMARIZING: replaying ingestion or
            // publication could duplicate DB history, Discord posts or email.
            const willRetry = isIndefinitelyRetryableFinalizationError(err)
                && (failedPhase === 'SUMMARIZING' || 'finalizationRetry' in err);
            if (activeStep) {
                sessionLifecycleRepository.failStep(sessionId, activeStep, err, willRetry);
            }
            if (willRetry) throw err;
            await monitor.endSession();
            recordSessionCostSummary(sessionId, 'FAILED');
            sessionPhaseManager.markFailed(sessionId, err.message);
            if (channel) {
                await channel.send(t(getGuildLocale(channel.guild.id), 'publish.summaryError', { error: err.message }));
            }
            throw err;
        }
    }
}
