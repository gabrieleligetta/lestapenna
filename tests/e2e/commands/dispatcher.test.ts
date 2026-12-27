import { CommandDispatcher } from '../../../src/commands/index';
import { Command } from '../../../src/commands/types';
import { Client } from 'discord.js';
import { fakeInteraction } from '../../helpers/interaction';

// Mock DB
jest.mock('../../../src/db', () => ({
    getActiveCampaign: jest.fn(),
    getGuildConfig: jest.fn(),
    // Nothing bound to this channel: the dispatcher falls back to the guild's
    // active campaign, which is what every one-campaign server does.
    getCampaignByChannel: jest.fn().mockReturnValue(null),
    factionRepository: {
        getPartyFaction: jest.fn().mockReturnValue({ id: 1 }),
        createPartyFaction: jest.fn(),
        ensurePartyMembership: jest.fn(),
    },
}));

const mockDeclaredAdult = jest.fn().mockReturnValue(true);
jest.mock('../../../src/services/legalAcceptance', () => ({
    hasDeclaredAdult: (userId: string) => mockDeclaredAdult(userId),
}));

import { getActiveCampaign, getGuildConfig } from '../../../src/db';
import { config } from '../../../src/config';

/** What a reply was actually told to say, whichever shape it was sent in. */
function said(reply: jest.Mock): string {
    const payload = reply.mock.calls[0][0];
    return typeof payload === 'string' ? payload : payload.content ?? '';
}

describe('CommandDispatcher Integration', () => {
    let clientMock: Client;
    let dispatcher: CommandDispatcher;
    let testCommand: Command;

    beforeEach(() => {
        jest.clearAllMocks();
        clientMock = {} as Client;

        (getActiveCampaign as jest.Mock).mockReturnValue(null);
        (getGuildConfig as jest.Mock).mockReturnValue('channel-123'); // Default: channel configured

        dispatcher = new CommandDispatcher(clientMock);
        testCommand = {
            name: 'test',
            aliases: ['t'],
            requiresCampaign: false,
            execute: jest.fn(),
        };
        dispatcher.register(testCommand);
    });

    it('runs the command the interaction names, with what was typed into it', async () => {
        const { interaction } = fakeInteraction({ name: 'test', args: 'arg1' });

        const result = await dispatcher.dispatchInteraction(interaction);

        expect(result).toBe(true);
        expect(testCommand.execute).toHaveBeenCalled();
        const ctx = (testCommand.execute as jest.Mock).mock.calls[0][0];
        expect(ctx.args).toEqual(['arg1']);
        expect(ctx.guildId).toBe('guild-123');
        expect(ctx.commandName).toBe('test');
    });

    it('asks for the age first, and leaves the exits open', async () => {
        mockDeclaredAdult.mockReturnValue(false);
        const stop: Command = { ...testCommand, name: 'stop', aliases: [], execute: jest.fn() };
        dispatcher.register(stop);
        try {
            const asked = fakeInteraction({ name: 'test' });
            await dispatcher.dispatchInteraction(asked.interaction);
            expect(testCommand.execute).not.toHaveBeenCalled();
            expect(said(asked.reply)).toContain('18');

            await dispatcher.dispatchInteraction(fakeInteraction({ name: 'stop' }).interaction);
            expect(stop.execute).toHaveBeenCalled();
        } finally {
            mockDeclaredAdult.mockReturnValue(true);
        }
    });

    it('serves only the authorised servers, except for a person\'s own data', async () => {
        config.discord.allowedGuildIds = ['some-other-guild'];
        const forget: Command = { ...testCommand, name: 'forgetme', aliases: [], execute: jest.fn() };
        dispatcher.register(forget);
        try {
            const refused = fakeInteraction({ name: 'test' });
            await dispatcher.dispatchInteraction(refused.interaction);
            expect(testCommand.execute).not.toHaveBeenCalled();
            expect(refused.reply).toHaveBeenCalledTimes(1);

            await dispatcher.dispatchInteraction(fakeInteraction({ name: 'forgetme' }).interaction);
            expect(forget.execute).toHaveBeenCalled();
        } finally {
            config.discord.allowedGuildIds = [];
        }
    });

    it('reaches the same command through an alias', async () => {
        const { interaction } = fakeInteraction({ name: 't' });

        await dispatcher.dispatchInteraction(interaction);

        expect(testCommand.execute).toHaveBeenCalled();
        expect((testCommand.execute as jest.Mock).mock.calls[0][0].commandName).toBe('t');
    });

    it('refuses in the wrong channel, and says where to go', async () => {
        // A message could simply be ignored. An interaction cannot: unanswered,
        // it shows the user "the application did not respond".
        (getGuildConfig as jest.Mock).mockReturnValue('channel-999');
        const { interaction, reply } = fakeInteraction({ name: 'test', channelId: 'channel-123' });

        const result = await dispatcher.dispatchInteraction(interaction);

        expect(result).toBe(true);
        expect(testCommand.execute).not.toHaveBeenCalled();
        expect(said(reply)).toContain('channel-999');
    });

    it('lets the command through in the channel the server chose', async () => {
        (getGuildConfig as jest.Mock).mockReturnValue('channel-123');
        const { interaction } = fakeInteraction({ name: 'test', channelId: 'channel-123' });

        const result = await dispatcher.dispatchInteraction(interaction);

        expect(result).toBe(true);
        expect(testCommand.execute).toHaveBeenCalled();
    });

    it('lets a server that has no channel yet configure itself anywhere', async () => {
        (getGuildConfig as jest.Mock).mockReturnValue(null);
        const { interaction } = fakeInteraction({ name: 'test', channelId: 'anywhere' });

        await dispatcher.dispatchInteraction(interaction);

        expect(testCommand.execute).toHaveBeenCalled();
    });

    it('blocks a command that needs a campaign when none is active', async () => {
        testCommand.requiresCampaign = true;
        (getActiveCampaign as jest.Mock).mockReturnValue(null);
        const { interaction, reply } = fakeInteraction({ name: 'test' });

        const result = await dispatcher.dispatchInteraction(interaction);

        expect(result).toBe(true); // Handled (by sending the refusal)
        expect(testCommand.execute).not.toHaveBeenCalled();
        // The refusal points at where a campaign is made — the web app, since
        // creation moved there — and at the one command that still fixes this
        // from Discord.
        expect(said(reply)).toContain('selectcampaign');
        expect(said(reply)).toContain(config.links.webAppUrl);
    });

    it('answers an unknown command instead of leaving it hanging', async () => {
        const { interaction, reply } = fakeInteraction({ name: 'ghost' });

        const result = await dispatcher.dispatchInteraction(interaction);

        expect(result).toBe(true);
        expect(reply).toHaveBeenCalled();
    });
});
