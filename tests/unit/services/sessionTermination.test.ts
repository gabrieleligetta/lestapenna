const disconnect = jest.fn();
const enqueueSessionProcessing = jest.fn();
const getActiveSession = jest.fn();
const releaseRecordingSession = jest.fn();
const markFailed = jest.fn();

jest.mock('../../../src/services/recorder', () => ({
    disconnect: (...args: unknown[]) => disconnect(...args),
}));
jest.mock('../../../src/services/sessionProcessing', () => ({
    enqueueSessionProcessing: (...args: unknown[]) => enqueueSessionProcessing(...args),
}));
jest.mock('../../../src/state/sessionState', () => ({
    getActiveSession: (...args: unknown[]) => getActiveSession(...args),
    releaseRecordingSession: (...args: unknown[]) => releaseRecordingSession(...args),
}));
jest.mock('../../../src/services/SessionPhaseManager', () => ({
    sessionPhaseManager: { markFailed: (...args: unknown[]) => markFailed(...args) },
}));

import { terminateRecordingSession } from '../../../src/services/sessionTermination';

describe('session termination boundary', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        getActiveSession.mockResolvedValue('session-1');
        disconnect.mockResolvedValue(true);
        enqueueSessionProcessing.mockResolvedValue(undefined);
        releaseRecordingSession.mockResolvedValue(true);
    });

    it('shares one flush and one durable hand-off between concurrent callers', async () => {
        let finishFlush!: (value: boolean) => void;
        disconnect.mockReturnValue(new Promise(resolve => { finishFlush = resolve; }));
        const request = {
            guildId: 'guild-1', sessionId: 'session-1', channelId: 'channel-1', source: 'command' as const,
        };

        const first = terminateRecordingSession(request);
        const second = terminateRecordingSession({ ...request, source: 'hard_cap' });
        expect(first).toBe(second);
        finishFlush(true);

        await expect(Promise.all([first, second])).resolves.toEqual([
            { sessionId: 'session-1', disconnected: true, enqueued: true },
            { sessionId: 'session-1', disconnected: true, enqueued: true },
        ]);
        expect(disconnect).toHaveBeenCalledTimes(1);
        expect(enqueueSessionProcessing).toHaveBeenCalledTimes(1);
        expect(releaseRecordingSession).toHaveBeenCalledTimes(1);
    });

    it('still hands the session to recovery after a degraded recorder flush', async () => {
        disconnect.mockRejectedValue(new Error('container close failed'));

        await expect(terminateRecordingSession({
            guildId: 'guild-1', sessionId: 'session-1', source: 'auto_leave',
        })).resolves.toEqual({ sessionId: 'session-1', disconnected: false, enqueued: true });

        expect(enqueueSessionProcessing).toHaveBeenCalledWith('session-1', 'guild-1', undefined);
        expect(releaseRecordingSession).toHaveBeenCalledWith('guild-1', 'session-1');
    });

    it('releases ownership and marks the phase when queue hand-off fails', async () => {
        enqueueSessionProcessing.mockRejectedValue(new Error('redis unavailable'));

        await expect(terminateRecordingSession({
            guildId: 'guild-1', sessionId: 'session-1', source: 'command',
        })).rejects.toThrow('redis unavailable');

        expect(markFailed).toHaveBeenCalledWith('session-1', 'Queue hand-off: redis unavailable');
        expect(releaseRecordingSession).toHaveBeenCalledWith('guild-1', 'session-1');
    });

    it('rejects a different session id while the guild termination is in flight', async () => {
        let finishFlush!: (value: boolean) => void;
        disconnect.mockReturnValue(new Promise(resolve => { finishFlush = resolve; }));
        const first = terminateRecordingSession({
            guildId: 'guild-1', sessionId: 'session-1', source: 'command',
        });

        await expect(terminateRecordingSession({
            guildId: 'guild-1', sessionId: 'session-2', source: 'safety',
        })).rejects.toThrow('Termination ownership changed');
        finishFlush(true);
        await first;
    });
});
