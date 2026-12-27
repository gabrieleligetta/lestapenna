/**
 * A slash command, dressed as the message the commands already know how to
 * answer.
 *
 * Every command body says `ctx.message.reply(...)`, and about ninety of them
 * then hang a component collector off what comes back. Rewriting all of that to
 * speak `interaction.reply` / `editReply` / `followUp` would be a change in
 * three hundred places to say the same thing; wrapping the interaction is a
 * change in one.
 *
 * The wrapper answers only what the commands actually read from a message —
 * `reply`, `author`, `member`, `guild`, `channel`, `client` — and hands back the
 * **real** message Discord created for the reply, so a collector attaches to
 * something that exists rather than to the wrapper.
 */

import {
    ChatInputCommandInteraction,
    Guild,
    Message,
    MessageFlags,
    MessagePayload,
    MessageReplyOptions,
} from 'discord.js';

/** The single free-text option every generated slash command carries. */
export const ARGS_OPTION = 'args';

type ReplyOptions = string | MessagePayload | MessageReplyOptions;

/**
 * Sends `payload` through the interaction, whatever state it is in, and returns
 * the message it produced.
 *
 * The three cases are Discord's, not ours: an interaction that has not been
 * answered must be answered, one that was deferred must be edited, and one
 * that was already answered can only be followed up.
 */
async function replyThroughInteraction(
    interaction: ChatInputCommandInteraction,
    payload: ReplyOptions,
): Promise<Message> {
    const options = typeof payload === 'string' ? { content: payload } : payload;

    if (interaction.deferred && !interaction.replied) {
        return await interaction.editReply(options as never) as Message;
    }
    if (interaction.replied) {
        // Discord makes a follow-up public unless told otherwise, even after a private answer.
        return await interaction.followUp((interaction.ephemeral
            ? { ...options, flags: MessageFlags.Ephemeral }
            : options) as never) as Message;
    }
    await interaction.reply(options as never);
    return await interaction.fetchReply();
}

/**
 * Wraps an interaction in the shape of a `Message`.
 *
 * The cast is the point of the file: the object is not a message and never
 * pretends to be one beyond the handful of fields listed here. Anything else a
 * command reaches for is `undefined`, which is a bug in the command, not in the
 * wrapper — and the compiler will not catch it, so keep this list honest.
 */
export function messageFromInteraction(interaction: ChatInputCommandInteraction): Message {
    return {
        reply: (payload: ReplyOptions) => replyThroughInteraction(interaction, payload),
        author: interaction.user,
        member: interaction.member,
        guild: interaction.guild as Guild,
        guildId: interaction.guildId,
        channel: interaction.channel,
        channelId: interaction.channelId,
        client: interaction.client,
        // The typed line is gone with the prefix; commands that used to re-read
        // it now take `ctx.commandName`.
        content: '',
    } as unknown as Message;
}

/**
 * Splits the free-text option into the `args` / `rawArgs` the commands parse.
 *
 * Same rule as the prefix parser it replaces: split on any run of whitespace,
 * so a double space or a line break inside a pasted argument does not swallow
 * the next one.
 */
export function argsFromInteraction(
    interaction: ChatInputCommandInteraction,
): { args: string[]; rawArgs: string } {
    const raw = (interaction.options.getString(ARGS_OPTION) ?? '').trim();
    return { args: raw ? raw.split(/\s+/) : [], rawArgs: raw };
}
