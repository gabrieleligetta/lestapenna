import { config } from '../config';

/**
 * Whether this instance serves a server.
 *
 *  - `elsewhere` — another instance answers there (`DEV_GUILD_ID`, `IGNORE_GUILD_IDS`): say
 *    nothing, or the two would talk over each other;
 *  - `unauthorised` — nobody does. The bot stays, because leaving a server is what erases its
 *    data, but it says so and does nothing else.
 *
 * An empty `ALLOWED_GUILD_IDS` means every server, which is what a self-host expects.
 */
export function guildAccess(guildId: string): 'served' | 'elsewhere' | 'unauthorised' {
    const { devGuildId, ignoreGuildIds, allowedGuildIds } = config.discord;
    if (devGuildId && guildId !== devGuildId) return 'elsewhere';
    if (ignoreGuildIds.includes(guildId)) return 'elsewhere';
    return allowedGuildIds.length === 0 || allowedGuildIds.includes(guildId) ? 'served' : 'unauthorised';
}

/**
 * Whether what a reader corrects or deletes here is also kept to train the model that spots
 * invented lines. Off unless the operator names the server: everybody else is told their voice
 * trains nothing, and the recording notice says otherwise only where this is true.
 */
export const isStudyGuild = (guildId: string | null | undefined): boolean =>
    Boolean(guildId) && (config.discord.studyGuildIds ?? []).includes(guildId!);

export const isGuildServed = (guildId: string): boolean => guildAccess(guildId) === 'served';
