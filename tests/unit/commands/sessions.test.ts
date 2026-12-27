import { cronacaCommand } from '../../../src/commands/characters/../sessions/cronaca';
import { CommandContext } from '../../../src/commands/types';

// Mock sessionState providing a guildSessions Map backed by async functions
jest.mock('../../../src/state/sessionState', () => {
    const map = new Map<string, string>();
    return {
        guildSessions: map,
        getActiveSession: jest.fn().mockImplementation((id: string) => Promise.resolve(map.get(id))),
        hasActiveSession: jest.fn().mockImplementation((id: string) => Promise.resolve(map.has(id))),
        setActiveSession: jest.fn().mockImplementation((id: string, s: string) => { map.set(id, s); return Promise.resolve(); }),
        deleteActiveSession: jest.fn().mockImplementation((id: string) => { map.delete(id); return Promise.resolve(); }),
        autoLeaveTimers: new Map(),
        resetRecordingState: jest.fn().mockResolvedValue(undefined),
    };
});

// @ts-ignore — guildSessions is injected via mock above
import { guildSessions } from '../../../src/state/sessionState';

// Mock DB and Repositories
jest.mock('../../../src/db', () => ({
    getAvailableSessions: jest.fn().mockReturnValue([
        { session_id: 'sess-1', start_time: Date.now(), title: 'Test Session', fragments: 10 }
    ]),
    getSessionAIOutput: jest.fn().mockReturnValue({
        summaryData: { narrativeBrief: 'This is a test summary.' }
    }),
    addSessionNote: jest.fn(),
    setSessionNumber: jest.fn(),
    db: {
        prepare: jest.fn(),
        run: jest.fn()
    },
    factionRepository: {
        getPartyFaction: jest.fn()
    },
    getUserProfile: jest.fn()
}));

jest.mock('../../../src/services/backup', () => ({
    getPresignedUrl: jest.fn().mockResolvedValue('https://storage.example.test')
}));

// Mock Commands to avoid side effects like Redis
jest.mock('../../../src/commands/sessions/stop', () => ({
    stopCommand: { execute: jest.fn() }
}));
jest.mock('../../../src/commands/sessions/listen', () => ({
    listenCommand: { execute: jest.fn() }
}));

import * as db from '../../../src/db';

describe('Session Dashboard (Unified $session)', () => {
    let mockContext: CommandContext;
    let replyMock: jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();
        guildSessions.clear();
        replyMock = jest.fn().mockResolvedValue({
            createMessageComponentCollector: jest.fn().mockReturnValue({
                on: jest.fn(),
                stop: jest.fn()
            })
        });

        mockContext = {
            locale: 'it' as const,
            commandName: 'session',
            message: {
                reply: replyMock,
                author: { id: 'user-123' },
                guild: { id: 'guild-456' },
            } as any,
            args: [],
            guildId: 'guild-456',
            activeCampaign: { id: 1, name: 'Test Campaign' } as any,
            client: {} as any,
        };
    });

    it('should show active session dashboard when a session is running', async () => {
        guildSessions.set('guild-456', 'active-sess-id');

        await cronacaCommand.execute(mockContext);

        expect(replyMock).toHaveBeenCalledWith(expect.objectContaining({
            embeds: [expect.objectContaining({
                data: expect.objectContaining({ title: '🎙️ Sessione in Corso' })
            })],
            components: expect.any(Array)
        }));
    });

    it('should show archive dashboard when no session is running', async () => {
        await cronacaCommand.execute(mockContext);

        expect(replyMock).toHaveBeenCalledWith(expect.objectContaining({
            embeds: [expect.objectContaining({
                data: expect.objectContaining({ title: '📜 Archivio Cronache' })
            })],
            components: expect.any(Array)
        }));
    });

    // The archive lives inside the SPA, which Caddy serves under `/app`. Built
    // off the site root instead, the button handed the reader the landing
    // page's 404 — which is what it did in production.
    it('points the history button inside the app, not at the site root', async () => {
        await cronacaCommand.execute(mockContext);

        const row = replyMock.mock.calls[0][0].components[0];
        const link = row.components.find((c: any) => c.data.url);
        expect(link.data.url).toContain('/app/guilds/guild-456/campaigns/1/sessions');
    });
});
