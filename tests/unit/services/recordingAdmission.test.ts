const processingJobs = jest.fn().mockResolvedValue([]);
const finalizationJobs = jest.fn().mockResolvedValue([]);

jest.mock('../../../src/services/queue', () => ({
    sessionProcessingQueue: { getJobs: (...args: unknown[]) => processingJobs(...args) },
    sessionFinalizationQueue: { getJobs: (...args: unknown[]) => finalizationJobs(...args) },
}));

jest.mock('ioredis', () => ({
    __esModule: true,
    default: class RedisMock {
        connect() { return Promise.resolve(); }
        get() { return Promise.resolve(null); }
        set() { return Promise.resolve(); }
        del() { return Promise.resolve(); }
        exists() { return Promise.resolve(0); }
        srem() { return Promise.resolve(0); }
        scard() { return Promise.resolve(0); }
        hdel() { return Promise.resolve(0); }
        hlen() { return Promise.resolve(0); }
        hvals() { return Promise.resolve([]); }
    },
}));

describe('recording admission on a free instance', () => {
    let state: typeof import('../../../src/state/sessionState');
    const oldDisabled = process.env.DISABLE_REDIS;

    beforeAll(() => {
        process.env.DISABLE_REDIS = 'true';
        state = require('../../../src/state/sessionState');
    });

    beforeEach(async () => {
        processingJobs.mockResolvedValue([]);
        finalizationJobs.mockResolvedValue([]);
        await state.resetRecordingState();
    });

    afterAll(() => {
        process.env.DISABLE_REDIS = oldDisabled;
    });

    it('admits two guilds, refuses the third, and recovers the released slot', async () => {
        await expect(state.acquireRecordingCapacity('guild-1')).resolves.toMatchObject({ acquired: true });
        await expect(state.acquireRecordingCapacity('guild-2')).resolves.toMatchObject({ acquired: true });
        await expect(state.acquireRecordingCapacity('guild-3')).resolves.toMatchObject({
            acquired: false,
            reason: 'recording_capacity',
            active: 2,
            limit: 2,
        });

        await state.releaseRecordingCapacity('guild-1');
        await expect(state.acquireRecordingCapacity('guild-3')).resolves.toMatchObject({ acquired: true });
    });

    it('does not let one guild build an unbounded processing backlog', async () => {
        processingJobs.mockResolvedValue([
            { data: { guildId: 'guild-1', sessionId: 'session-a' } },
            { data: { guildId: 'guild-1', sessionId: 'session-b' } },
        ]);

        await expect(state.acquireRecordingCapacity('guild-1')).resolves.toMatchObject({
            acquired: false,
            reason: 'guild_backlog',
            pendingForGuild: 2,
        });
    });

    it('atomically admits only one of two concurrent starts in the same guild', async () => {
        const [first, second] = await Promise.all([
            state.claimRecordingSession('guild-race', 'session-a'),
            state.claimRecordingSession('guild-race', 'session-b'),
        ]);

        expect([first, second].filter(result => result.acquired)).toHaveLength(1);
        expect([first, second].filter(result => result.reason === 'already_active')).toHaveLength(1);
    });

    it('releases a slot only for its owning session', async () => {
        await state.claimRecordingSession('guild-owner', 'session-current');

        await expect(state.releaseRecordingSession('guild-owner', 'session-old')).resolves.toBe(false);
        await expect(state.claimRecordingSession('guild-owner', 'session-next')).resolves.toMatchObject({
            acquired: false, reason: 'already_active',
        });
        await expect(state.releaseRecordingSession('guild-owner', 'session-current')).resolves.toBe(true);
        await expect(state.claimRecordingSession('guild-owner', 'session-next')).resolves.toMatchObject({ acquired: true });
    });

    it('does not clean capacity as orphaned while a session owns it', async () => {
        await state.claimRecordingSession('guild-owner', 'session-current');

        await expect(state.releaseOrphanedRecordingCapacity('guild-owner')).resolves.toBe(false);
        await expect(state.claimRecordingSession('guild-owner', 'session-next')).resolves.toMatchObject({
            acquired: false, reason: 'already_active',
        });
    });

});
