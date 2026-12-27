/**
 * A slash-command interaction, faked well enough for the dispatcher.
 *
 * The tests used to hand the dispatcher a message with `content: '$cmd args'`.
 * There is no content any more: what a command was called by and what it was
 * given now arrive as the command name and one string option.
 */

import { ChatInputCommandInteraction, PermissionFlagsBits } from 'discord.js';

export interface FakeInteractionOptions {
    /** The command name, as Discord sends it (no prefix). */
    name: string;
    /** The text typed into the single `args` option. */
    args?: string;
    guildId?: string;
    channelId?: string;
    userId?: string;
    /** Discord permissions of the caller. Defaults to none. */
    permissions?: bigint[];
    /** The mock every reply lands in, so a test can assert on one function. */
    reply?: jest.Mock;
    /** A richer member than the default one — a voice state, for instance. */
    member?: unknown;
    /** The channel object, for commands that send into it themselves. */
    channel?: unknown;
}

export interface FakeInteraction {
    interaction: ChatInputCommandInteraction;
    reply: jest.Mock;
}

export function fakeInteraction(options: FakeInteractionOptions): FakeInteraction {
    const {
        name,
        args = '',
        guildId = 'guild-123',
        channelId = 'channel-123',
        userId = 'user-1',
        permissions = [],
        reply = jest.fn().mockResolvedValue({}),
        member,
        channel,
    } = options;

    const user = { id: userId, username: 'tester', bot: false };
    const held = new Set(permissions.map(String));

    const interaction = {
        commandName: name,
        options: { getString: (key: string) => (key === 'args' ? args : null) },
        user,
        member: member ?? { id: userId, permissions: { has: (p: bigint) => held.has(String(p)) } },
        memberPermissions: { has: (p: bigint) => held.has(String(p)) },
        guild: { id: guildId, preferredLocale: undefined },
        guildId,
        channel: channel ?? { id: channelId, send: jest.fn().mockResolvedValue({}) },
        channelId,
        client: {} as never,
        replied: false,
        deferred: false,
        isMessageComponent: () => false,
        isChatInputCommand: () => true,
        // The dispatcher's own refusals go through `interaction.reply`; a
        // command's answer goes through the message adapter, which calls the
        // same function. One mock covers both, which is what the tests assert
        // on.
        reply,
        followUp: reply,
        editReply: reply,
        deferReply: jest.fn().mockResolvedValue({}),
        fetchReply: jest.fn().mockResolvedValue({
            createMessageComponentCollector: jest.fn().mockReturnValue({ on: jest.fn(), stop: jest.fn() }),
            edit: jest.fn(),
        }),
    } as unknown as ChatInputCommandInteraction;

    return { interaction, reply };
}

/** The permission the dispatcher checks for `adminOnly` and `operatorOnly`. */
export const MANAGE_GUILD = PermissionFlagsBits.ManageGuild;
