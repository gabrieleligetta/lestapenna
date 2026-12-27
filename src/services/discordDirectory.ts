/**
 * Readable names for Discord ids.
 *
 * The database stores who sits at a table as a snowflake and nothing else: the
 * bot always had a `GuildMember` at hand and never needed to write the name
 * down. The web has no such luxury — a members list printing
 * `100000000000000004` tells nobody who that is.
 *
 * The names are asked of Discord and never persisted: they are the user's data,
 * they change (nickname, global name), and a stale copy in our database would be
 * both wrong and one more thing to erase on request.
 */

import { getDiscordClient } from '../discordClient';
import { logger } from '../utils/logger';

const log = logger('DiscordDirectory');

export interface DiscordDisplayName {
    /** Guild nickname, else the global name, else the username. Null when Discord cannot be reached. */
    displayName: string | null;
    /** The @handle, when known. */
    username: string | null;
}

/**
 * Short-lived cache: a members list is re-fetched on every visit to the
 * settings page, and each miss is a REST round trip to Discord.
 */
const TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { value: DiscordDisplayName; expiresAt: number }>();

async function resolveOne(guildId: string, userId: string): Promise<DiscordDisplayName> {
    const client = getDiscordClient();
    // No Discord connection (standalone web preview, or the process is still
    // booting): the caller falls back to the character name.
    if (!client) return { displayName: null, username: null };

    const guild = client.guilds.cache.get(guildId);
    if (guild) {
        const cached = guild.members.cache.get(userId);
        const member = cached ?? await guild.members.fetch(userId).catch(() => null);
        if (member) {
            return {
                displayName: member.nickname ?? member.user.globalName ?? member.user.username,
                username: member.user.username,
            };
        }
    }

    // Left the server, or the bot cannot see them: the account may still exist.
    const user = await client.users.fetch(userId).catch(() => null);
    if (!user) return { displayName: null, username: null };
    return { displayName: user.globalName ?? user.username, username: user.username };
}

/**
 * Resolves several ids at once, best effort: an id Discord will not answer for
 * comes back with null names rather than failing the whole list.
 */
export async function resolveGuildDisplayNames(
    guildId: string,
    userIds: readonly string[],
): Promise<Map<string, DiscordDisplayName>> {
    const now = Date.now();
    const result = new Map<string, DiscordDisplayName>();
    const missing: string[] = [];

    for (const userId of new Set(userIds)) {
        const hit = cache.get(`${guildId}:${userId}`);
        if (hit && hit.expiresAt > now) result.set(userId, hit.value);
        else missing.push(userId);
    }

    const resolved = await Promise.all(missing.map(async (userId) => {
        try {
            return [userId, await resolveOne(guildId, userId)] as const;
        } catch (error) {
            log.warn(`Could not resolve ${userId} on guild ${guildId}: ${String(error)}`);
            return [userId, { displayName: null, username: null }] as const;
        }
    }));

    for (const [userId, value] of resolved) {
        cache.set(`${guildId}:${userId}`, { value, expiresAt: now + TTL_MS });
        result.set(userId, value);
    }

    return result;
}

/** Somebody sitting in a voice channel of this server right now. */
export interface VoicePresence {
    userId: string;
    displayName: string | null;
    channelName: string;
}

/**
 * Who is in voice, at this instant.
 *
 * The setup page asks it for one reason: `$listen` records the people in the
 * channel and refuses the ones it cannot put a name to, so «who is here» and
 * «who has a character» is the difference between a session recorded and a
 * session half recorded. Read from the gateway's own cache — voice state is one
 * of the few things a bot always knows without asking.
 *
 * Bots are left out, this one included: the point is the people.
 */
export function guildVoiceMembers(guildId: string): VoicePresence[] {
    const client = getDiscordClient();
    if (!client) return [];

    const guild = client.guilds.cache.get(guildId);
    if (!guild) return [];

    return [...guild.voiceStates.cache.values()]
        .filter((state) => state.channel && !state.member?.user.bot)
        .map((state) => ({
            userId: state.id,
            displayName: state.member
                ? state.member.nickname ?? state.member.user.globalName ?? state.member.user.username
                : null,
            channelName: state.channel!.name,
        }));
}

/** Whether this bot is itself sitting in a voice channel of the server. */
export function botIsInVoice(guildId: string): boolean {
    const client = getDiscordClient();
    const guild = client?.guilds.cache.get(guildId);
    if (!client?.user || !guild) return false;
    return guild.voiceStates.cache.get(client.user.id)?.channelId != null;
}

/**
 * A joinable link to this server, when the bot is allowed to mint one.
 *
 * The web app has no accounts of its own — it is Discord OAuth and nothing else
 * — and a voice a session records has to belong to somebody in this guild. So
 * an invitation is not an account to create or a token to redeem: it is this
 * link, plus the address of the page where a sheet gets filled in.
 *
 * **Null is an answer, not a failure.** The bot may lack `CreateInstantInvite`,
 * the process may be running without a Discord connection at all, or every
 * channel may refuse. The caller says «copy your own server invite» in that
 * case, which is a thing every master already has.
 *
 * `unique: false` on purpose: Discord hands back an equivalent existing invite
 * instead of minting one per press, so a master clicking twice does not litter
 * the server's invite list.
 */
export async function createGuildInvite(
    guildId: string,
    preferredChannelId: string | null,
): Promise<string | null> {
    const client = getDiscordClient();
    if (!client) return null;

    const guild = client.guilds.cache.get(guildId);
    if (!guild) return null;

    const preferred = preferredChannelId
        ? await guild.channels.fetch(preferredChannelId).catch(() => null)
        : null;
    const candidates = [
        preferred,
        guild.rulesChannel,
        guild.systemChannel,
        ...guild.channels.cache.values(),
    ];

    for (const channel of candidates) {
        if (!channel || !('createInvite' in channel) || typeof channel.createInvite !== 'function') continue;
        try {
            const invite = await channel.createInvite({
                maxAge: 7 * 24 * 60 * 60,
                unique: false,
                reason: 'Lestapenna: inviting a player to a campaign',
            });
            return invite.url;
        } catch {
            // This channel refuses; another may not.
            continue;
        }
    }

    log.warn(`No channel in guild ${guildId} would mint an invite`);
    return null;
}
