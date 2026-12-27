
import { CommandDispatcher } from '../../../src/commands/index';
import { Client, Message, Collection } from 'discord.js';
import { fakeInteraction, MANAGE_GUILD } from '../../helpers/interaction';
import { listenCommand } from '../../../src/commands/sessions/listen';
import { stopCommand } from '../../../src/commands/sessions/stop';
import { pauseCommand } from '../../../src/commands/sessions/pause';

// Mock sessionState — commands use async setActiveSession/getActiveSession/deleteActiveSession
jest.mock('../../../src/state/sessionState', () => {
    const map = new Map<string, string>();
    return {
        guildSessions: map,
        getActiveSession: jest.fn().mockImplementation((id: string) => Promise.resolve(map.get(id))),
        hasActiveSession: jest.fn().mockImplementation((id: string) => Promise.resolve(map.has(id))),
        setActiveSession: jest.fn().mockImplementation((id: string, s: string) => { map.set(id, s); return Promise.resolve(); }),
        deleteActiveSession: jest.fn().mockImplementation((id: string) => { map.delete(id); return Promise.resolve(); }),
        autoLeaveTimers: new Map(),
        acquireRecordingCapacity: jest.fn().mockResolvedValue({ acquired: true, active: 1, limit: 2, pendingForGuild: 0 }),
        claimRecordingSession: jest.fn().mockImplementation((id: string, sessionId: string) => {
            if (map.has(id)) return Promise.resolve({ acquired: false, reason: 'already_active', active: 1, limit: 2, pendingForGuild: 0 });
            map.set(id, sessionId);
            return Promise.resolve({ acquired: true, active: 1, limit: 2, pendingForGuild: 0 });
        }),
        releaseRecordingSession: jest.fn().mockImplementation((id: string, sessionId: string) => {
            if (map.get(id) === sessionId) map.delete(id);
            return Promise.resolve(true);
        }),
        releaseOrphanedRecordingCapacity: jest.fn().mockResolvedValue(true),
        releaseRecordingCapacity: jest.fn().mockResolvedValue(undefined),
        getRecordingCapacityLimit: jest.fn().mockReturnValue(2),
        resetRecordingState: jest.fn().mockResolvedValue(undefined),
    };
});

// @ts-ignore — guildSessions is injected via mock above
import { guildSessions } from '../../../src/state/sessionState';
const mockGuildSessions = guildSessions as Map<string, string>;

// Mock Modules
jest.mock('../../../src/db');
jest.mock('../../../src/monitor');
jest.mock('../../../src/services/queue', () => ({
    audioQueue: {
        pause: jest.fn(),
        resume: jest.fn()
    }
}));
jest.mock('../../../src/services/recorder');
jest.mock('../../../src/publisher');
jest.mock('../../../src/services/sessionProcessing', () => ({
    launchSessionProcessing: jest.fn(),
    enqueueSessionProcessing: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../src/services/SessionPhaseManager', () => ({
    sessionPhaseManager: { setPhase: jest.fn() }
}));
jest.mock('../../../src/commands/utils/worldConfig', () => ({
    startWorldConfigurationFlow: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../src/commands/sessions/listenInteractive', () => ({
    startInteractiveLocationSelection: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../src/bootstrap/voiceState', () => ({
    checkAutoLeave: jest.fn(),
}));
jest.mock('../../../src/commands/utils/campaignWrite', () => ({
    assertCampaignWrite: jest.fn().mockResolvedValue(true),
}));
// Session ownership/membership is covered by the sessionScope unit tests. This
// lifecycle E2E mocks the DB barrel, while campaignAccess deliberately imports
// its repository directly, so keep that separate concern out of this fixture.
jest.mock('../../../src/commands/utils/sessionScope', () => ({
    assertSessionWrite: jest.fn().mockResolvedValue(true),
}));
// The test table has its own keys: what is verified here is the session's
// lifecycle, not the BYOK gate — that has its own dedicated cases.
jest.mock('../../../src/commands/utils/aiConfigured', () => ({
    assertAiConfigured: jest.fn().mockResolvedValue(true),
}));
// This test's fake guild has no `members.me`, so the `[REC]` marker
// could not be set and the session would refuse to start —
// which is exactly the intended behaviour, and has its own dedicated tests.
jest.mock('../../../src/services/recordingNotice', () => ({
    markRecording: jest.fn().mockResolvedValue(true),
    clearRecording: jest.fn().mockResolvedValue(undefined),
    announceRecording: jest.fn().mockResolvedValue(true),
}));

// The age gate has its own cases, in the dispatcher's test.
jest.mock('../../../src/services/legalAcceptance', () => ({
    hasDeclaredAdult: jest.fn().mockReturnValue(true),
}));

import { announceRecording, clearRecording } from '../../../src/services/recordingNotice';
import * as db from '../../../src/db';
import * as recorder from '../../../src/services/recorder';

describe('Session E2E Flow', () => {
    let clientMock: Client;
    let dispatcher: CommandDispatcher;
    let messageMock: Message;
    let replyMock: jest.Mock;
    let spyOnExecute: jest.SpyInstance;

    // DB State
    let activeSessionId: string | null = null;

    beforeEach(() => {
        jest.clearAllMocks();
        mockGuildSessions.clear();
        activeSessionId = null;

        // Clear Env
        process.env.DISCORD_COMMAND_AND_RESPONSE_CHANNEL_ID = '';

        // DB Mocks
        // The guild's campaigns, for the check that the voices in the channel are
        // this campaign's party and not another table's.
        (db.getCampaigns as jest.Mock).mockReturnValue([
            { id: 1, name: 'Campaign 1', guild_id: 'guild-1' },
        ]);
        (db.getActiveCampaign as jest.Mock).mockReturnValue({
            id: 1, name: 'Campaign 1', current_year: 100,
            // The world check reads the place off the campaign row it is already
            // holding, the same row `getCampaignLocation` used to re-read.
            current_macro_location: 'Forgotten Realms', current_micro_location: 'Phandalin',
        });
        (db.getGuildConfig as jest.Mock).mockReturnValue('channel-1');
        (db.getUserProfile as jest.Mock).mockReturnValue({ character_name: 'Hero' });
        (db.createSession as jest.Mock).mockImplementation((id) => { activeSessionId = id; });
        (db.deleteEmptySession as jest.Mock).mockReturnValue(true);
        (db.sessionRepository.getSessionGuildId as jest.Mock).mockReturnValue('guild-1');
        (db.sessionRepository.getSessionCampaignId as jest.Mock).mockReturnValue(1);
        (db.addSessionNote as jest.Mock).mockImplementation(() => { });
        // World config guards in listen command
        (db.getCampaignLocation as jest.Mock).mockReturnValue({ macro: 'Forgotten Realms', micro: 'Phandalin' });
        // One person runs this table — the MASTER seat, without a fake sheet.
        // `$listen` refuses a table with no narrator, and refuses one with two.
        (db.characterRepository as any) = {
            getCampaignCharacters: jest.fn().mockReturnValue([
                { user_id: 'user-1', character_name: 'Hero' },
            ]),
            getUserProfile: jest.fn((_userId: string) => ({ character_name: 'Hero' })),
        };
        (db.campaignMemberRepository as any) = {
            list: jest.fn().mockReturnValue([
                { campaign_id: 1, user_id: 'dm-1', role: 'MASTER', added_at: 1 },
                { campaign_id: 1, user_id: 'user-1', role: 'PLAYER', added_at: 1 },
            ]),
            getRole: jest.fn((_campaignId: number, userId: string) => userId === 'dm-1' ? 'MASTER' : 'PLAYER'),
            get: jest.fn((_campaignId: number, userId: string) => ({
                campaign_id: 1, user_id: userId, role: userId === 'dm-1' ? 'MASTER' : 'PLAYER',
                recap_email: null,
            })),
        };
        (db.factionRepository as any) = {
            getPartyFaction: jest.fn().mockReturnValue({ id: 1, name: 'Gli Avventurieri' }),
            createPartyFaction: jest.fn().mockReturnValue({ id: 1, name: 'Gli Avventurieri' }),
            ensurePartyMembership: jest.fn(),
        };

        // Setup Dispatcher
        clientMock = { user: { id: 'bot-id' } } as any;
        dispatcher = new CommandDispatcher(clientMock);

        dispatcher.register(listenCommand);
        dispatcher.register(stopCommand);
        dispatcher.register(pauseCommand);

        // Setup Message Mock
        replyMock = jest.fn();
        messageMock = {
            author: { id: 'user-1', bot: false },
            guild: { id: 'guild-1' },
            channelId: 'channel-1',
            channel: { send: jest.fn() },
            content: '',
            reply: replyMock,
            member: {
                voice: {
                    channel: {
                        id: 'vc-1',
                        members: new Collection()
                    }
                },
                displayName: 'Hero'
            }
        } as unknown as Message;

        spyOnExecute = jest.spyOn(listenCommand, 'execute');

        // Add member to voice
        (messageMock.member!.voice.channel!.members as Collection<any, any>).set('user-1', { user: { bot: false }, displayName: 'Hero', id: 'user-1' });
    });

    /** The same caller, with the voice state the session commands read. */
    function call(name: string, args = '') {
        return fakeInteraction({
            name, args, userId: 'user-1', guildId: 'guild-1', channelId: 'channel-1',
            permissions: [MANAGE_GUILD], reply: replyMock, member: messageMock.member,
        }).interaction;
    }

    it('does not record when the notice could not be delivered', async () => {
        (announceRecording as jest.Mock).mockResolvedValueOnce(false);

        await dispatcher.dispatchInteraction(call('listen'));

        expect(db.createSession).not.toHaveBeenCalled();
        expect(recorder.connectToChannel).not.toHaveBeenCalled();
        expect(clearRecording).toHaveBeenCalled();
    });

    it('should handle full session lifecycle', async () => {
        // 1. Start Session
        await dispatcher.dispatchInteraction(call('ascolta'));

        if ((recorder.connectToChannel as jest.Mock).mock.calls.length === 0) {
            console.log('Listen Failed. Reply calls:', replyMock.mock.calls);
            console.log('Execute called:', spyOnExecute.mock.calls.length);
        }
        expect(recorder.connectToChannel).toHaveBeenCalled();
        expect(mockGuildSessions.has('guild-1')).toBe(true);
        expect(activeSessionId).toBeDefined();

        // 3. Pause
        (recorder.isRecordingPaused as jest.Mock).mockReturnValue(false);
        await dispatcher.dispatchInteraction(call('pausa'));

        expect(recorder.pauseRecording).toHaveBeenCalled();

        // 4. Resume
        (recorder.isRecordingPaused as jest.Mock).mockReturnValue(true);
        await dispatcher.dispatchInteraction(call('riprendi'));

        expect(recorder.resumeRecording).toHaveBeenCalled();

        // 5. Stop Session
        await dispatcher.dispatchInteraction(call('stop'));

        expect(recorder.disconnect).toHaveBeenCalled();
        expect(mockGuildSessions.has('guild-1')).toBe(false);
    });
});
