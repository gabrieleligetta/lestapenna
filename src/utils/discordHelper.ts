/**
 * Discord Helper Utilities
 */

import { TextChannel, Message, ChannelType, type Client, type Guild } from 'discord.js';

/**
 * Splits a long text into chunks that fit within Discord's 2000 character limit.
 * Tries to split at newlines first, then spaces, to avoid breaking words.
 */
export function splitMessage(text: string, maxLength: number = 2000): string[] {
    if (text.length <= maxLength) return [text];

    const chunks: string[] = [];
    let currentChunk = '';

    const lines = text.split('\n');

    for (const line of lines) {
        if (currentChunk.length + line.length + 1 > maxLength) {
            // Check if adding this line would exceed logic
            if (currentChunk.length > 0) {
                chunks.push(currentChunk);
                currentChunk = '';
            }

            // If the line itself is too long, we must soft split it
            if (line.length > maxLength) {
                let remainingLine = line;
                while (remainingLine.length > 0) {
                    // Try to split at space
                    let splitIndex = remainingLine.lastIndexOf(' ', maxLength);
                    if (splitIndex === -1) splitIndex = maxLength; // Force split if no space

                    chunks.push(remainingLine.substring(0, splitIndex));
                    remainingLine = remainingLine.substring(splitIndex).trim();
                }
            } else {
                currentChunk = line;
            }
        } else {
            if (currentChunk.length > 0) currentChunk += '\n';
            currentChunk += line;
        }
    }

    if (currentChunk.length > 0) {
        chunks.push(currentChunk);
    }

    return chunks;
}

/**
 * Safely sends a message to a channel, splitting it if necessary.
 */
export async function safeSend(channel: TextChannel, content: string): Promise<Message[]> {
    if (!content || content.trim().length === 0) return [];

    // Discord limit is 2000, we use 1950 to be safe
    const chunks = splitMessage(content, 1950);
    const sentMessages: Message[] = [];

    for (const chunk of chunks) {
        if (chunk.trim().length > 0) {
            const msg = await channel.send(chunk);
            sentMessages.push(msg);
        }
    }

    return sentMessages;
}

/**
 * Where a message addressed to a whole guild should go.
 *
 * The system channel if the server has one, otherwise the first text channel
 * the bot may actually both see and write in — checking both permissions,
 * because a channel it can see and not post in is the one that silently
 * swallows an onboarding message. `null` when there is no such channel, which
 * the caller must say out loud rather than treat as sent.
 *
 * Written out twice, in `bootstrap/guildJoin.ts` and `bootstrap/ready.ts`, for
 * the two halves of the same decision: the bot joining a server and the bot
 * finding an unconfigured one at boot.
 */
export function firstWritableChannel(guild: Guild, client: Client): TextChannel | null {
    if (guild.systemChannel) return guild.systemChannel;
    const writable = guild.channels.cache
        .filter(ch => ch.type === ChannelType.GuildText)
        .filter(ch => {
            const perms = ch.permissionsFor(client.user!);
            return perms?.has('SendMessages') && perms?.has('ViewChannel');
        });
    return writable.size > 0 ? writable.first() as TextChannel : null;
}
