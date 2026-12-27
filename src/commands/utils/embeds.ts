/**
 * Standard embeds and replies for every Discord command.
 *
 * One place for the colour palette, the layout of entity cards and the error
 * messages with usage hints: each command used to build its own EmbedBuilder
 * by hand (27 files) and replied to errors in its own way.
 */

import { EmbedBuilder, ColorResolvable } from 'discord.js';
import { Command, CommandContext } from '../types';
import { t, Locale } from '../../i18n';
import { localizedName, localizeCommandNames } from '../localizedNames';

/** The bot's official palette (the gold D4AF37 is the Bardo's historical colour). */
export const COLORS = {
    primary: '#D4AF37' as ColorResolvable,
    success: '#3BA55D' as ColorResolvable,
    error: '#ED4245' as ColorResolvable,
    warn: '#FAA61A' as ColorResolvable,
} as const;

/** Base embed in the Bardo's colour. */
export function baseEmbed(title: string, opts: { color?: ColorResolvable; footer?: string } = {}): EmbedBuilder {
    const embed = new EmbedBuilder()
        .setColor(opts.color || COLORS.primary)
        .setTitle(title);
    if (opts.footer) embed.setFooter({ text: opts.footer });
    return embed;
}

/** "`$usage` — description" lines from the command's metadata, in `locale`. */
export function formatUsage(cmd: Command, locale: Locale): string {
    return (cmd.usage || [])
        .map(u => `\`${localizeCommandNames(u.usage, locale)}\` — ${t(locale, u.descriptionKey)}`)
        .join('\n');
}

/**
 * Standard error reply: a red embed with the message and, when the command has
 * `usage` metadata, the usage examples; otherwise it points to $help.
 */
export async function errorReply(ctx: CommandContext, msg: string, cmd?: Command): Promise<void> {
    const embed = baseEmbed(t(ctx.locale, 'common.errorTitle'), { color: COLORS.error })
        .setDescription(msg);

    const usageText = cmd ? formatUsage(cmd, ctx.locale) : '';
    if (usageText) {
        embed.addFields({ name: t(ctx.locale, 'common.usageTitle'), value: usageText.substring(0, 1024) });
    } else {
        embed.setFooter({ text: t(ctx.locale, 'common.helpFooter', { cmd: cmd ? localizedName(cmd.name, ctx.locale) : '' }).trim() });
    }

    await ctx.message.reply({ embeds: [embed] });
}
