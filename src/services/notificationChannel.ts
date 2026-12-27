/**
 * Where a message meant for a table actually goes.
 *
 * Six places in this codebase resolved a guild's channel on their own, in three
 * different orders, and the two that matter most disagreed: the finalization
 * worker walked campaign → session → guild recap → commands, while the incident
 * notifier only ever tried the command channel. So a table waiting for its
 * chronicle in the recap channel was told nothing about the thing that had
 * stopped it, unless somebody happened to be watching a different room.
 *
 * One order, then, and this is it — most specific first, because two tables on
 * one server want their chronicles in two places:
 *
 *   the campaign's own recap channel → the channel this piece of work came from
 *   → the guild's recap channel → the guild's command channel
 *
 * A candidate that does not resolve, is not a text channel, or belongs to
 * another guild is skipped rather than trusted: a channel id outlives the
 * channel, and posting a table's session into somebody else's server because a
 * stale id happened to resolve is not a failure anyone would catch.
 */

import { Client, TextChannel } from 'discord.js';
import { getCampaignById, getGuildConfig } from '../db';
import { logger } from '../utils/logger';

const log = logger('NotificationChannel');

export interface NotificationTarget {
    guildId: string;
    /** The campaign whose recap channel wins, when the work belongs to one. */
    campaignId?: number | null;
    /** Where this piece of work was asked for, when it came from a channel. */
    channelId?: string | null;
}

export async function resolveGuildNotificationChannel(
    client: Client,
    target: NotificationTarget,
): Promise<TextChannel | undefined> {
    const campaign = target.campaignId ? getCampaignById(target.campaignId) : undefined;
    const candidates = [...new Set([
        campaign?.summary_channel_id,
        target.channelId,
        getGuildConfig(target.guildId, 'summary_channel_id'),
        getGuildConfig(target.guildId, 'cmd_channel_id'),
    ].filter((value): value is string => Boolean(value)))];

    for (const channelId of candidates) {
        try {
            const channel = await client.channels.fetch(channelId);
            if (channel?.isTextBased() && 'guild' in channel && channel.guild.id === target.guildId) {
                return channel as TextChannel;
            }
        } catch {
            log.warn(`Channel ${channelId} is not reachable; trying the next fallback`, { guildId: target.guildId });
        }
    }
    return undefined;
}
