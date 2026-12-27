/**
 * Who may govern a server, which is now two people and not four.
 *
 * There used to be a third mechanism between the Discord permission and the
 * instance developer: `admin_user_id`, a single appointed user per guild, set
 * with `/setadmin`. It is gone. By the time every heavy operation had moved to
 * the web — which never read that key, and gates on the Discord permission like
 * everything else — it granted exactly one thing in the world: letting one
 * person without «Manage Server» run `/recover` in chat. A whole parallel
 * notion of «admin», with its own single slot, for that. Worse, the site's
 * «Admin» badge means the Discord permission, so the same word named two
 * different powers.
 *
 * What is left is what was always true: whoever administers the Discord server
 * administers the bot there, and the maintainer of the instance can step in
 * anywhere. Everything about a single table is a campaign role — MASTER or
 * PLAYER, in `campaign_members` — which is the only per-table permission that
 * both interfaces actually read.
 */

import { GuildMember, PermissionFlagsBits } from 'discord.js';
import { config } from '../config';

/**
 * The instance developer: administrator of **every** guild served.
 *
 * It is real power, which is why it has no default value: `undefined` when
 * `DISCORD_DEVELOPER_ID` is unset. The comparison must always go through this
 * function and never through an empty string — `userId === ''` is false by
 * construction, but relying on that means the day something returns `''` as an
 * identity, global access opens by itself.
 */
function developerId(): string | undefined {
    return config.discord.developerId || undefined;
}

/** True only when the developer is configured and is this very user. */
export function isInstanceDeveloper(userId: string): boolean {
    const developer = developerId();
    return developer !== undefined && userId === developer;
}

/**
 * Who governs this server: whoever manages it on Discord, and the maintainer.
 *
 * The maintainer stays because they answer for the instance everywhere on it.
 * Everyone else is judged by the permission Discord already knows about, so
 * there is one place to grant it and it is the place people look.
 */
export function isGuildOperator(
    userId: string,
    _guildId: string,
    member?: GuildMember | null,
): boolean {
    if (isInstanceDeveloper(userId)) return true;
    // `permissions` is always present on a real GuildMember, but the message
    // can arrive with an unresolved member (and tests mock it partially): when
    // in doubt deny, do not blow up.
    const permissions = member?.permissions;
    if (!permissions?.has) return false;
    return permissions.has(PermissionFlagsBits.ManageGuild)
        || permissions.has(PermissionFlagsBits.Administrator);
}
