/**
 * Finalization is a resumable ledger, not a straight line.
 *
 * A crash between two side effects used to restart the whole tail from
 * SUMMARIZING: the domain events were applied twice, the recap was posted
 * twice, and the session got a second number. These tests pin the three rules
 * that replaced that: a completed step is never re-run, publication is only
 * reached once the transcripts are durably archived, and a failed email — which
 * nobody can retry into correctness — never holds the session short of DONE.
 */

const generateSessionSummary = jest.fn();
const unloadModels = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../src/publisher/services/PipelineService', () => ({
    PipelineService: jest.fn().mockImplementation(() => ({
        generateSessionSummary: (...args: unknown[]) => generateSessionSummary(...args),
        unloadModels: () => unloadModels(),
    })),
}));

const processBatchEvents = jest.fn().mockResolvedValue(undefined);
const ingestSummary = jest.fn().mockResolvedValue(undefined);
const updateSessionTitle = jest.fn();
jest.mock('../../../src/publisher/services/IngestionService', () => ({
    IngestionService: jest.fn().mockImplementation(() => ({
        processBatchEvents: (...args: unknown[]) => processBatchEvents(...args),
        processBatchEventsForFinalization: (...args: unknown[]) => processBatchEvents(...args),
        ingestSummary: (...args: unknown[]) => ingestSummary(...args),
        syncRag: (...args: unknown[]) => ingestSummary(...args),
        updateSessionTitle: (...args: unknown[]) => updateSessionTitle(...args),
    })),
}));

const publishToDiscord = jest.fn().mockResolvedValue(undefined);
const sendEmailRecap = jest.fn();
const reportMetrics = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../src/publisher/services/NotificationService', () => ({
    NotificationService: jest.fn().mockImplementation(() => ({
        publishToDiscord: (...args: unknown[]) => publishToDiscord(...args),
        sendEmailRecap: (...args: unknown[]) => sendEmailRecap(...args),
        reportMetrics: () => reportMetrics(),
    })),
}));

jest.mock('../../../src/bard', () => ({
    prepareCleanText: jest.fn(),
    generateSummary: jest.fn(),
}));
jest.mock('../../../src/workers', () => ({ unloadTranscriptionModels: jest.fn() }));
jest.mock('../../../src/services/queue', () => ({ audioQueue: { getJobs: jest.fn().mockResolvedValue([]) } }));
jest.mock('../../../src/reporter', () => ({
    processSessionReport: jest.fn(),
    sendSessionRecap: jest.fn(),
}));
jest.mock('../../../src/monitor', () => ({
    monitor: { endSession: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../../src/services/sessionCostSummary', () => ({ recordSessionCostSummary: jest.fn() }));
const releaseGpuLease = jest.fn().mockResolvedValue(undefined);
const acquireGpuLease = jest.fn().mockResolvedValue(true);
const renewGpuLease = jest.fn().mockResolvedValue(true);
jest.mock('../../../src/bard/ai/gpuLease', () => ({
    acquireGpuLease: (...args: unknown[]) => acquireGpuLease(...args),
    renewGpuLease: (...args: unknown[]) => renewGpuLease(...args),
    releaseGpuLease: (...args: unknown[]) => releaseGpuLease(...args),
    runWithGpuLease: <T>(_sessionId: string, fn: () => T) => fn(),
}));
const requestRemoteWhisperShutdown = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../src/services/remoteWhisperPower', () => ({
    requestRemoteWhisperShutdown: (...args: unknown[]) => requestRemoteWhisperShutdown(...args),
}));

import { db, campaignRepository, sessionRepository, sessionLifecycleRepository } from '../../../src/db';
import { sessionPhaseManager } from '../../../src/services/SessionPhaseManager';
import { DiscordPublicationUnavailableError, waitForCompletionAndSummarize } from '../../../src/publisher/orchestrator';
import { TranscriptArchiveUnavailableError } from '../../../src/reporter/archives';
import { ProviderCallError } from '../../../src/bard/ai/providerErrors';
import { config } from '../../../src/config';

const client = {} as never;
const send = jest.fn().mockResolvedValue(undefined);
const channel = { id: 'channel-1', guild: { id: 'guild-steps' }, send } as never;

describe('resumable session finalization', () => {
    const guildId = `steps-guild-${process.pid}`;
    let campaignId: number;
    let sessionId: string;
    let counter = 0;

    beforeAll(() => {
        campaignId = campaignRepository.createCampaign(guildId, 'Finalization ledger');
    });

    beforeEach(() => {
        jest.clearAllMocks();
        sessionId = `steps-session-${process.pid}-${counter++}`;
        sessionRepository.createSession(sessionId, guildId, campaignId);
        generateSessionSummary.mockResolvedValue({ title: 'The bridge', isEmpty: false, log: [] });
        sendEmailRecap.mockResolvedValue({ archived: true, email: 'sent' });
    });

    afterAll(() => {
        // Recordings first: a session that still has audio is never deleted under it.
        db.prepare('DELETE FROM recordings WHERE session_id IN (SELECT session_id FROM sessions WHERE guild_id = ?)').run(guildId);
        db.prepare('DELETE FROM sessions WHERE guild_id = ?').run(guildId);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    const stepStatus = (step: Parameters<typeof sessionLifecycleRepository.getStep>[1]) =>
        sessionLifecycleRepository.getStep(sessionId, step)?.status;

    /**
     * The chronicle is written once, from the transcript as it stands.
     *
     * A fragment no engine could read no longer kills the run — it is marked
     * ERROR and the rest of the evening carries on — but passing straight
     * through would spend the table's money on material known to be incomplete,
     * and the words they type afterwards would arrive too late to be in any of
     * it. So the run stops here and waits for a person.
     */
    describe('a fragment nobody could read', () => {
        function seedHole(status = 'ERROR') {
            db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, error_log)
                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
                sessionId, `${sessionId}-hole.ogg`, '/tmp/hole.ogg', 'u1', 1, status,
                'GEMINI_BATCH_UNRECOVERED_RESULT',
            );
        }

        it('stops before the chronicle instead of writing one with a hole in it', async () => {
            seedHole();

            await waitForCompletionAndSummarize(client, sessionId, channel);

            expect(generateSessionSummary).not.toHaveBeenCalled();
            expect(publishToDiscord).not.toHaveBeenCalled();
            expect(sendEmailRecap).not.toHaveBeenCalled();
            const phase = sessionPhaseManager.getPhase(sessionId);
            expect(phase?.phase).toBe('ERROR');
            expect(phase?.lastError).toContain('TRANSCRIPTION_HOLES');
        });

        it('gives the card back when a hole stops the evening', async () => {
            seedHole();

            await waitForCompletionAndSummarize(client, sessionId, channel);

            expect(releaseGpuLease).toHaveBeenCalledTimes(1);
        });

        it('carries on once the hole has been written out by hand', async () => {
            // What the transcript page does when somebody types the words in.
            seedHole('PROCESSED');
            db.prepare("UPDATE recordings SET transcription_text = ?, is_manual = 1 WHERE session_id = ?")
                .run('Aspetta. Senti anche tu?', sessionId);

            await waitForCompletionAndSummarize(client, sessionId, channel);

            expect(generateSessionSummary).toHaveBeenCalledTimes(1);
            expect(sessionPhaseManager.getPhase(sessionId)?.phase).toBe('DONE');
        });
    });

    it('runs every step once and marks the session done', async () => {
        await waitForCompletionAndSummarize(client, sessionId, channel);

        expect(processBatchEvents).toHaveBeenCalledTimes(1);
        expect(ingestSummary).toHaveBeenCalledTimes(1);
        expect(sendEmailRecap).toHaveBeenCalledTimes(1);
        expect(publishToDiscord).toHaveBeenCalledTimes(1);
        expect(stepStatus('DONE')).toBe('COMPLETED');
        expect(sessionPhaseManager.getPhase(sessionId)?.phase).toBe('DONE');
    });

    /**
     * The card has to stay the session's for as long as the chronicle takes.
     *
     * The lease was renewed only inside the transcription loop, which ends with
     * the last fragment: on 2026-09-10 the agentic pass that follows ran 53
     * minutes against a 10-minute TTL, so the lock read free while the model sat
     * on the card. The second half matters just as much — a heartbeat outliving
     * the release would take the card straight back and never return it.
     */
    it('holds the card for the whole finalization and stops renewing once it is back', async () => {
        const ttlMs = config.sessionLifecycle.gpuLeaseTtlMs;
        jest.useFakeTimers();
        try {
            let finishSummary!: () => void;
            generateSessionSummary.mockReturnValue(new Promise(resolve => {
                finishSummary = () => resolve({ title: 'The bridge', isEmpty: false, log: [] });
            }));

            const run = waitForCompletionAndSummarize(client, sessionId, channel);
            await jest.advanceTimersByTimeAsync(ttlMs);

            expect(acquireGpuLease).toHaveBeenCalledWith(guildId, sessionId, ttlMs);
            expect(renewGpuLease).toHaveBeenCalledWith(guildId, sessionId);

            finishSummary();
            await run;

            expect(releaseGpuLease).toHaveBeenCalledTimes(1);
            renewGpuLease.mockClear();
            await jest.advanceTimersByTimeAsync(ttlMs * 3);
            expect(renewGpuLease).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });

    it('assigns the durable session number before rendering the email', async () => {
        let numberSeenByEmail: number | null = null;
        sendEmailRecap.mockImplementationOnce(async () => {
            numberSeenByEmail = (db.prepare(
                'SELECT session_number FROM sessions WHERE session_id = ?',
            ).get(sessionId) as { session_number: number | null }).session_number;
            return { archived: true, email: 'sent' };
        });

        await waitForCompletionAndSummarize(client, sessionId, channel);

        expect(numberSeenByEmail).not.toBeNull();
        expect((db.prepare(
            'SELECT session_number FROM sessions WHERE session_id = ?',
        ).get(sessionId) as { session_number: number | null }).session_number).toBe(numberSeenByEmail);
        expect(sendEmailRecap).toHaveBeenCalledTimes(1);
        expect(publishToDiscord).toHaveBeenCalledTimes(1);
    });

    it('replays nothing that already completed before the crash', async () => {
        for (const step of ['DOMAIN_APPLIED', 'RAG_SYNCED', 'TRANSCRIPTS_ARCHIVED', 'DISCORD_PUBLISHED'] as const) {
            sessionLifecycleRepository.completeStep(sessionId, step);
        }

        await waitForCompletionAndSummarize(client, sessionId, channel);

        expect(processBatchEvents).not.toHaveBeenCalled();
        expect(ingestSummary).not.toHaveBeenCalled();
        expect(sendEmailRecap).not.toHaveBeenCalled();
        expect(publishToDiscord).not.toHaveBeenCalled();
        expect(stepStatus('DONE')).toBe('COMPLETED');
    });

    it('never publishes a session whose transcripts could not be archived', async () => {
        sendEmailRecap.mockRejectedValue(new TranscriptArchiveUnavailableError(sessionId, 'transcript_cleaned.txt'));

        await expect(waitForCompletionAndSummarize(client, sessionId, channel))
            .rejects.toBeInstanceOf(TranscriptArchiveUnavailableError);

        expect(publishToDiscord).not.toHaveBeenCalled();
        expect(stepStatus('TRANSCRIPTS_ARCHIVED')).toBe('RETRYABLE_FAILED');
        expect(stepStatus('DONE')).toBeUndefined();
        expect(stepStatus('DISCORD_PUBLISHED')).toBeUndefined();
    });

    it('completes the session even when the email could not be delivered', async () => {
        sendEmailRecap.mockResolvedValue({ archived: true, email: 'failed' });

        await waitForCompletionAndSummarize(client, sessionId, channel);

        expect(publishToDiscord).toHaveBeenCalledTimes(1);
        expect(stepStatus('DONE')).toBe('COMPLETED');
        expect(sessionLifecycleRepository.getStep(sessionId, 'EMAIL_ATTEMPTED')).toMatchObject({
            status: 'COMPLETED', metadata: { status: 'failed' },
        });
    });

    it('records an exhausted quota as retryable, because the queue will come back for it', async () => {
        // Found on a real run against a free-tier key: nothing about the call
        // was transient, so `classification.retryable` is false, and the ledger
        // used to write TERMINAL_FAILED about a session the finalization worker
        // retries indefinitely and for free.
        generateSessionSummary.mockRejectedValue(new ProviderCallError(
            { provider: 'gemini', kind: 'QUOTA_EXHAUSTED', retryable: false, actionableByUser: true, raw: '429' } as never,
            'provider-operation',
        ));

        await expect(waitForCompletionAndSummarize(client, sessionId, channel))
            .rejects.toBeInstanceOf(ProviderCallError);

        expect(stepStatus('SUMMARY_READY')).toBe('RETRYABLE_FAILED');
        expect(publishToDiscord).not.toHaveBeenCalled();
        expect(stepStatus('DONE')).toBeUndefined();
        // Parked, not failed: an ERROR here made the worker's wake-up find the
        // session given up and tell the table its mix had failed.
        expect(sessionPhaseManager.getPhase(sessionId)?.phase).not.toBe('ERROR');
    });

    it('never sends the recap twice when the archive step is resumed', async () => {
        sessionLifecycleRepository.completeStep(sessionId, 'EMAIL_ATTEMPTED', { status: 'sending' });

        await waitForCompletionAndSummarize(client, sessionId, channel);

        expect(sendEmailRecap).toHaveBeenCalledWith(sessionId, campaignId, expect.anything(), true);
        expect(sessionLifecycleRepository.getStep(sessionId, 'EMAIL_ATTEMPTED')?.metadata)
            .toEqual({ status: 'sending' });
        expect(stepStatus('DONE')).toBe('COMPLETED');
    });

    it('parks the session for retry when no Discord channel is reachable', async () => {
        await expect(waitForCompletionAndSummarize(client, sessionId, undefined))
            .rejects.toBeInstanceOf(DiscordPublicationUnavailableError);

        expect(stepStatus('DONE')).toBeUndefined();
        expect(sessionPhaseManager.getPhase(sessionId)?.phase).not.toBe('ERROR');
    });

    it('parks before any paid work when only the Discord post is left', async () => {
        for (const step of ['SUMMARY_READY', 'DOMAIN_APPLIED', 'RAG_SYNCED', 'TRANSCRIPTS_ARCHIVED'] as const) {
            sessionLifecycleRepository.completeStep(sessionId, step);
        }

        await expect(waitForCompletionAndSummarize(client, sessionId, undefined))
            .rejects.toBeInstanceOf(DiscordPublicationUnavailableError);

        // The summary read and the name normalization behind it would otherwise
        // run on every wake of an indefinite retry.
        expect(generateSessionSummary).not.toHaveBeenCalled();
        expect(releaseGpuLease).toHaveBeenCalledTimes(1);
    });

    it('finishes the steps after the post even when the channel is gone', async () => {
        for (const step of ['SUMMARY_READY', 'DOMAIN_APPLIED', 'RAG_SYNCED', 'TRANSCRIPTS_ARCHIVED', 'DISCORD_PUBLISHED'] as const) {
            sessionLifecycleRepository.completeStep(sessionId, step);
        }

        await waitForCompletionAndSummarize(client, sessionId, undefined);

        expect(stepStatus('DONE')).toBe('COMPLETED');
    });

    it('keeps the normalized result with the summary step and reads it back on resume', async () => {
        const stored = { title: 'The ford', isEmpty: false, log: ['crossed'], npc_events: [{ name: 'Vierre' }] };
        sessionLifecycleRepository.completeStep(sessionId, 'SUMMARY_READY', { result: stored });

        await waitForCompletionAndSummarize(client, sessionId, channel);

        // No summary read and no name normalization bought a second time.
        expect(generateSessionSummary).not.toHaveBeenCalled();
        expect(processBatchEvents).toHaveBeenCalledWith(campaignId, sessionId, stored, channel);
        expect(publishToDiscord).toHaveBeenCalledWith(client, sessionId, stored, channel);
    });

    it('writes the result down the first time it is produced', async () => {
        await waitForCompletionAndSummarize(client, sessionId, channel);

        expect(sessionLifecycleRepository.getStep(sessionId, 'SUMMARY_READY')?.metadata)
            .toEqual({ result: { title: 'The bridge', isEmpty: false, log: [] } });
    });
});
