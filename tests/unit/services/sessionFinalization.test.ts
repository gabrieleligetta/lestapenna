const mockWaitForCompletionAndSummarize = jest.fn();
const mockGetPhase = jest.fn();
const mockStartSession = jest.fn();
const mockSetRuntimePhase = jest.fn();
const mockSnapshotSession = jest.fn();
const mockDiscardSession = jest.fn();
const mockGetGuildConfig = jest.fn();
const mockGetSessionCampaignId = jest.fn();
const mockGetCampaignById = jest.fn();

jest.mock('../../../src/db', () => ({
    getGuildConfig: (...args: unknown[]) => mockGetGuildConfig(...args),
    getSessionCampaignId: (...args: unknown[]) => mockGetSessionCampaignId(...args),
    getCampaignById: (...args: unknown[]) => mockGetCampaignById(...args),
}));
class MockDiscordUnavailable extends Error {
    readonly finalizationRetry = { provider: 'discord', model: 'channel', kind: 'UNAVAILABLE' };
}
jest.mock('../../../src/publisher', () => ({
    waitForCompletionAndSummarize: (...args: unknown[]) => mockWaitForCompletionAndSummarize(...args),
    DiscordPublicationUnavailableError: MockDiscordUnavailable,
}));
jest.mock('../../../src/monitor', () => ({
    monitor: {
        startSession: (...args: unknown[]) => mockStartSession(...args),
        setRuntimePhase: (...args: unknown[]) => mockSetRuntimePhase(...args),
        snapshotSession: (...args: unknown[]) => mockSnapshotSession(...args),
        discardSession: (...args: unknown[]) => mockDiscardSession(...args),
    },
}));
jest.mock('../../../src/services/queue', () => ({
    queueConnection: { host: 'localhost', port: 6379 },
}));
const mockMarkFailed = jest.fn();
jest.mock('../../../src/services/SessionPhaseManager', () => ({
    sessionPhaseManager: {
        getPhase: (...args: unknown[]) => mockGetPhase(...args),
        markFailed: (...args: unknown[]) => mockMarkFailed(...args),
    },
}));
const mockOpenIncidents = jest.fn().mockReturnValue([]);
jest.mock('../../../src/services/resourceProtection', () => {
    const actual = jest.requireActual('../../../src/services/resourceProtection');
    return {
        ...actual,
        recordCredentialIncident: jest.fn(),
        resourceProtection: { ...actual.resourceProtection, openIncidents: (...a: unknown[]) => mockOpenIncidents(...a) },
    };
});

import { DelayedError } from 'bullmq';
import { runSessionFinalization } from '../../../src/services/sessionFinalization';
import { classifyProviderError, ProviderCallError } from '../../../src/bard/ai/providerErrors';

function providerError(status: number): ProviderCallError {
    const original = Object.assign(new Error('provider unavailable'), { status });
    return new ProviderCallError(classifyProviderError('gemini', original), 'gemini-3.7-flash', original);
}

function fakeJob() {
    return {
        data: { sessionId: 'session-1', guildId: 'guild-1' },
        updateData: jest.fn().mockResolvedValue(undefined),
        moveToDelayed: jest.fn().mockResolvedValue(undefined),
    } as any;
}

describe('session finalization worker', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockGetPhase.mockReturnValue({ phase: 'SUMMARIZING' });
        mockSnapshotSession.mockReturnValue({ sessionId: 'session-1', totalTokensUsed: 123 });
        mockGetGuildConfig.mockReturnValue(undefined);
        mockGetSessionCampaignId.mockReturnValue(undefined);
        mockGetCampaignById.mockReturnValue(undefined);
        mockWaitForCompletionAndSummarize.mockResolvedValue(undefined);
    });

    it('gives up waiting for a Discord channel after the owner deadline', async () => {
        mockWaitForCompletionAndSummarize.mockRejectedValue(new MockDiscordUnavailable('no channel'));
        const job = fakeJob();
        job.data.blockedSince = Date.now() - 8 * 86_400_000;

        await expect(runSessionFinalization({ channels: { fetch: jest.fn() } } as any, job, 'lock-token'))
            .rejects.toBeInstanceOf(MockDiscordUnavailable);
        expect(mockMarkFailed).toHaveBeenCalledWith('session-1', expect.stringContaining('DISCORD_CHANNEL_UNAVAILABLE'));
        expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('keeps waiting for a Discord channel inside the deadline', async () => {
        mockWaitForCompletionAndSummarize.mockRejectedValue(new MockDiscordUnavailable('no channel'));
        const job = fakeJob();

        await expect(runSessionFinalization({ channels: { fetch: jest.fn() } } as any, job, 'lock-token'))
            .rejects.toBeInstanceOf(DelayedError);
        expect(job.data.blockedSince).toEqual(expect.any(Number));
    });

    it('does not park a session the orchestrator already gave up', async () => {
        // A transient failure after the summary: replaying ingestion is not
        // safe, so the orchestrator marks ERROR. Parking anyway only woke into
        // «marked ERROR during wait» and a second, wrong message to the table.
        const error = providerError(503);
        mockWaitForCompletionAndSummarize.mockImplementation(async () => {
            mockGetPhase.mockReturnValue({ phase: 'ERROR' });
            throw error;
        });
        const job = fakeJob();

        await expect(runSessionFinalization({ channels: { fetch: jest.fn() } } as any, job, 'lock-token'))
            .rejects.toBe(error);
        expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('parks transient provider failures durably', async () => {
        mockWaitForCompletionAndSummarize.mockRejectedValue(providerError(503));
        const job = fakeJob();

        await expect(runSessionFinalization({ channels: { fetch: jest.fn() } } as any, job, 'lock-token'))
            .rejects.toBeInstanceOf(DelayedError);

        expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({
            transientFinalizationRetryCount: 1,
            metrics: expect.objectContaining({ totalTokensUsed: 123 }),
        }));
        expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'lock-token');
        expect(mockDiscardSession).toHaveBeenCalledWith('session-1');
    });

    it('does not endlessly retry permanent provider failures', async () => {
        const error = providerError(400);
        mockWaitForCompletionAndSummarize.mockRejectedValue(error);
        const job = fakeJob();

        await expect(runSessionFinalization({ channels: { fetch: jest.fn() } } as any, job, 'lock-token'))
            .rejects.toBe(error);
        expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('does not replay a session already marked done', async () => {
        mockGetPhase.mockReturnValue({ phase: 'DONE' });
        const result = await runSessionFinalization({ channels: { fetch: jest.fn() } } as any, fakeJob(), 'lock-token');

        expect(result).toEqual({ status: 'already_done' });
        expect(mockWaitForCompletionAndSummarize).not.toHaveBeenCalled();
    });

    it('falls back after an inaccessible campaign publication channel', async () => {
        mockGetSessionCampaignId.mockReturnValue(42);
        mockGetCampaignById.mockReturnValue({ id: 42, summary_channel_id: 'campaign-summary' });
        const fallbackChannel = {
            id: 'original-command',
            guild: { id: 'guild-1' },
            isTextBased: () => true,
        };
        const fetch = jest.fn()
            .mockRejectedValueOnce(new Error('missing access'))
            .mockResolvedValueOnce(fallbackChannel);
        const job = fakeJob();
        job.data.channelId = 'original-command';

        await expect(runSessionFinalization({ channels: { fetch } } as any, job, 'lock-token'))
            .resolves.toEqual({ status: 'done' });

        expect(fetch.mock.calls.map(call => call[0])).toEqual(['campaign-summary', 'original-command']);
        expect(mockWaitForCompletionAndSummarize).toHaveBeenCalledWith(
            expect.anything(), 'session-1', fallbackChannel,
        );
    });
});

/**
 * A cloud provider outage ends by itself, so it is waited out without a limit.
 * A computer that is off ends when somebody walks over and switches it on — and
 * a job left circling for days is not patience, it is a session nobody is told
 * about. This wait has a deadline, and the table hears when it runs out.
 */
describe('waiting for the table\'s own computer', () => {
    const machineBlocked = () => {
        const { ResourceDependencyBlockedError } = jest.requireActual('../../../src/services/resourceProtection');
        return new ResourceDependencyBlockedError('guild-1', 'ollama');
    };

    beforeEach(() => {
        jest.clearAllMocks();
        mockGetPhase.mockReturnValue({ phase: 'SUMMARIZING' });
        mockSnapshotSession.mockReturnValue({ sessionId: 'session-1' });
        mockGetGuildConfig.mockReturnValue(undefined);
        mockGetSessionCampaignId.mockReturnValue(undefined);
        mockGetCampaignById.mockReturnValue(undefined);
        mockOpenIncidents.mockReturnValue([{ resource: 'ai:ollama', reason: 'MACHINE_OFFLINE_NO_WOL' }]);
    });

    it('parks and stamps the moment the machine was first found off', async () => {
        mockWaitForCompletionAndSummarize.mockRejectedValue(machineBlocked());
        const job = fakeJob();

        await expect(runSessionFinalization({} as any, job, 'token')).rejects.toBeInstanceOf(DelayedError);

        expect(job.data.machineOfflineSince).toEqual(expect.any(Number));
        expect(mockMarkFailed).not.toHaveBeenCalled();
    });

    it('stops once the wait has run out, and says so where the table is waiting', async () => {
        const send = jest.fn().mockResolvedValue(undefined);
        mockGetGuildConfig.mockReturnValue('channel-1');
        const fetch = jest.fn().mockResolvedValue({ id: 'channel-1', guild: { id: 'guild-1' }, isTextBased: () => true, send });
        mockWaitForCompletionAndSummarize.mockRejectedValue(machineBlocked());
        const job = fakeJob();
        job.data.machineOfflineSince = Date.now() - 7 * 60 * 60_000;

        await expect(runSessionFinalization({ channels: { fetch } } as any, job, 'token')).rejects.toBeInstanceOf(Error);

        expect(mockMarkFailed).toHaveBeenCalledWith('session-1', expect.stringContaining('Table machine'));
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0]).toMatch(/waited .* for the table's computer/i);
        expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('leaves a plain provider outage on its unlimited wait', async () => {
        mockOpenIncidents.mockReturnValue([]);
        mockWaitForCompletionAndSummarize.mockRejectedValue(providerError(503));
        const job = fakeJob();

        await expect(runSessionFinalization({} as any, job, 'token')).rejects.toBeInstanceOf(DelayedError);

        expect(job.data.machineOfflineSince).toBeUndefined();
        expect(mockMarkFailed).not.toHaveBeenCalled();
    });

    it('starts a fresh machine deadline after an intervening provider outage', async () => {
        const job = fakeJob();
        job.data.machineOfflineSince = Date.now() - 7 * 60 * 60_000;
        mockOpenIncidents.mockReturnValue([]);
        mockWaitForCompletionAndSummarize.mockRejectedValueOnce(providerError(503));

        await expect(runSessionFinalization({} as any, job, 'token')).rejects.toBeInstanceOf(DelayedError);
        expect(job.data.machineOfflineSince).toBeUndefined();
        expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({ machineOfflineSince: undefined }));

        mockOpenIncidents.mockReturnValue([{ resource: 'ai:ollama', reason: 'MACHINE_OFFLINE_NO_WOL' }]);
        mockWaitForCompletionAndSummarize.mockRejectedValueOnce(machineBlocked());
        await expect(runSessionFinalization({} as any, job, 'token')).rejects.toBeInstanceOf(DelayedError);
        expect(job.data.machineOfflineSince).toEqual(expect.any(Number));
        expect(mockMarkFailed).not.toHaveBeenCalled();
    });
});
