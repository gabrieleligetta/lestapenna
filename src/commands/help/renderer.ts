/**
 * Single renderer for $help (guild locale) and $aiuto (IT).
 *
 * This used to be ~680 lines of hand-curated prose, six copies of it — one per
 * locale — listing command names as literal strings. Predictably it drifted: it
 * advertised `$resetpg` and `$clearchara`, which are not registered anywhere,
 * while never mentioning `$members`, `$artifact`, `$travels`, `$download` or
 * `$session`. Roughly half the command table was missing, and adding a command
 * meant remembering to edit six blocks.
 *
 * Now the pages are built from the registry itself (`ctx.dispatcher`), so a
 * command appears in the help because it exists, and its description is an i18n
 * key like every other user-facing string. The guard in
 * `tests/unit/commands/helpCoverage.test.ts` is what keeps it that way.
 */

import {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    MessageComponentInteraction,
} from 'discord.js';
import { Command, CommandContext, CommandCategory, CATEGORY_ORDER } from '../types';
import { baseEmbed, COLORS, formatUsage } from '../utils/embeds';
import { Locale, t } from '../../i18n';
import { config } from '../../config';
import { aiSetupHint } from '../utils/aiConfigured';
import { localizedName, canonicalCommandName } from '../localizedNames';

/** How long the buttons stay live. */
const COLLECTOR_MS = 5 * 60 * 1000;

/**
 * The commands shown on the normal pages.
 *
 * Everything destructive lives behind `$help dev`: it stays fully usable, but a
 * player browsing the guide should not meet `$rebuild` between `$party` and
 * `$timeline`.
 */
function visibleCommands(all: Command[]): Command[] {
    return all.filter(c => c.category && c.category !== 'dev' && !c.operatorOnly);
}

function commandsIn(all: Command[], category: CommandCategory): Command[] {
    return all
        .filter(c => c.category === category)
        .sort((a, b) => a.name.localeCompare(b.name));
}

/** The categories that actually have something to show, in CATEGORY_ORDER. */
function populatedCategories(all: Command[]): CommandCategory[] {
    return CATEGORY_ORDER.filter(cat => cat !== 'dev' && commandsIn(all, cat).length > 0);
}

/**
 * «`$name` — description», plus an `admin` badge where the gate applies.
 *
 * A command Discord publishes under more than one name is listed under all of them, because
 * the second name is not a footnote: `/pausa` and `/riprendi` are one file behaving two ways,
 * and the person who needs the second one is reading this list with a recording paused. The
 * description says «sospende o riprende» and stops short of the word to type, which is
 * exactly where somebody got stuck.
 *
 * Only `slashAliases`, as on the detail card: the rest of `aliases` still routes, but nobody
 * can type it any more, and a help that lists untypeable commands is the drift this page was
 * rebuilt to end.
 */
function commandLines(cmds: Command[], locale: Locale): string {
    return cmds.map(c => {
        const badge = c.adminOnly ? ` *(${t(locale, 'help.adminBadge')})*` : '';
        const desc = c.descriptionKey ? t(locale, c.descriptionKey) : '';
        const names = [c.name, ...(c.slashAliases ?? [])]
            .map(name => `\`/${localizedName(name, locale)}\``)
            .join(' · ');
        return `${names}${badge} — ${desc}`;
    }).join('\n');
}

/** The CTA line that closes every page. Empty when the instance configured none. */
function ctaLine(): string {
    const parts: string[] = [];
    if (config.links.webAppUrl) parts.push(`🌐 <${config.links.webAppUrl}>`);
    // Whichever channel is actually taking money — Ko-fi first, since it is the
    // one that clears onboarding early. Linking a page that cannot accept a
    // donation yet is worse than linking none.
    const donation = config.links.kofiActive && config.links.kofiUrl
        ? config.links.kofiUrl
        : config.links.donationActive ? config.links.donationUrl : '';
    if (donation) parts.push(`💛 <${donation}>`);
    return parts.join('  ·  ');
}

function categoryEmbed(
    ctx: CommandContext,
    locale: Locale,
    all: Command[],
    categories: CommandCategory[],
    page: number,
): EmbedBuilder {
    const category = categories[page];
    const cmds = commandsIn(all, category);

    const embed = baseEmbed(`${t(locale, 'help.title')} · ${t(locale, `help.cat.${category}` as never)}`)
        .setDescription(commandLines(cmds, locale))
        .setFooter({
            text: t(locale, 'help.pageFooter', {
                page: page + 1,
                total: categories.length,
                n: cmds.length,
            }),
        });

    const cta = ctaLine();
    if (cta) embed.addFields({ name: '​', value: cta });
    return embed;
}

function devEmbed(locale: Locale, all: Command[]): EmbedBuilder {
    const cmds = commandsIn(all, 'dev');
    return baseEmbed(t(locale, 'help.cat.dev'), { color: COLORS.warn })
        .setDescription(t(locale, 'help.dangerNote') + '\n\n' + commandLines(cmds, locale));
}

/** The detail card for a single command, built from its own metadata. */
function commandEmbed(locale: Locale, cmd: Command): EmbedBuilder {
    const embed = baseEmbed(`\`/${localizedName(cmd.name, locale)}\``)
        .setDescription(cmd.descriptionKey ? t(locale, cmd.descriptionKey) : '');

    const usage = formatUsage(cmd, locale);
    if (usage) embed.addFields({ name: t(locale, 'common.usageTitle'), value: usage.substring(0, 1024) });

    // Only the names Discord actually publishes. The rest of `aliases` still
    // routes — it is what the registry looks up — but nobody can type it any
    // more, and a help that lists untypeable commands is the drift this page
    // was rebuilt to end.
    if (cmd.slashAliases?.length) {
        embed.addFields({
            name: t(locale, 'help.aliasesLabel'),
            value: cmd.slashAliases.map(a => `\`/${localizedName(a, locale)}\``).join(', '),
        });
    }

    const permission = cmd.operatorOnly
        ? t(locale, 'help.permOperator')
        : cmd.adminOnly ? t(locale, 'help.permAdmin') : t(locale, 'help.permEveryone');
    embed.addFields({ name: t(locale, 'help.permLabel'), value: permission });

    return embed;
}

function buildComponents(
    locale: Locale,
    categories: CommandCategory[],
    page: number,
): ActionRowBuilder<any>[] {
    const nav = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId('help_prev')
            .setLabel(t(locale, 'common.prevButton'))
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page === 0),
        new ButtonBuilder()
            .setCustomId('help_next')
            .setLabel(t(locale, 'common.nextButton'))
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page === categories.length - 1),
    );

    const select = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId('help_category')
            .setPlaceholder(t(locale, 'help.selectCategory'))
            .addOptions(categories.map((cat, i) =>
                new StringSelectMenuOptionBuilder()
                    .setLabel(t(locale, `help.cat.${cat}` as never))
                    .setValue(String(i))
                    .setDefault(i === page),
            )),
    );

    return [nav, select];
}

/**
 * Renders the help for the given locale: a single command, the danger zone, or
 * the browsable category pages.
 */
export async function renderHelp(ctx: CommandContext, locale: Locale): Promise<void> {
    const all = ctx.dispatcher?.getCommands() ?? [];
    const arg = ctx.args[0]?.toLowerCase();

    // --- DANGER ZONE ---
    if (arg === 'dev') {
        await ctx.message.reply({ embeds: [devEmbed(locale, all)] });
        return;
    }

    const visible = visibleCommands(all);
    const categories = populatedCategories(visible);

    // --- A SINGLE COMMAND, OR A CATEGORY BY NAME ---
    if (arg) {
        const byCategory = categories.indexOf(arg as CommandCategory);
        if (byCategory === -1) {
            // `/aiuto ascolta`: the name the table can type is the one it looks up with.
            const wanted = canonicalCommandName(arg);
            const cmd = all.find(c => c.name === wanted || c.aliases.includes(wanted));
            if (!cmd) {
                await ctx.message.reply(t(locale, 'help.notFound', { arg }));
                return;
            }
            await ctx.message.reply({ embeds: [commandEmbed(locale, cmd)] });
            return;
        }
        await sendBrowser(ctx, locale, visible, categories, byCategory);
        return;
    }

    await sendBrowser(ctx, locale, visible, categories, 0);
}

/** The paginated view, with its collector. */
async function sendBrowser(
    ctx: CommandContext,
    locale: Locale,
    visible: Command[],
    categories: CommandCategory[],
    initialPage: number,
): Promise<void> {
    const pageCategories = categories;
    let page = initialPage;

    const intro = baseEmbed(t(locale, 'help.title'))
        .setDescription(`${t(locale, 'help.intro')}\n\n${t(locale, 'help.devHint')}`);

    // The one banner every page shares, so whoever opens $help while the table
    // is not ready yet sees it here rather than only after $ascolta refuses.
    const hint = aiSetupHint(ctx.guildId, locale);
    if (hint) intro.addFields({ name: t(locale, 'welcome.aiName'), value: hint });

    const reply = await ctx.message.reply({
        embeds: [intro, categoryEmbed(ctx, locale, visible, pageCategories, page)],
        components: buildComponents(locale, pageCategories, page),
    });

    const collector = reply.createMessageComponentCollector({ time: COLLECTOR_MS });

    collector.on('collect', async (interaction: MessageComponentInteraction) => {
        // The buttons belong to whoever asked for the help: otherwise anyone
        // passing by could flip the page from under them.
        if (interaction.user.id !== ctx.message.author.id) {
            await interaction.reply({ content: t(locale, 'common.onlyInvoker'), ephemeral: true });
            return;
        }

        if (interaction.isButton()) {
            page = interaction.customId === 'help_prev'
                ? Math.max(0, page - 1)
                : Math.min(pageCategories.length - 1, page + 1);
        } else if (interaction.isStringSelectMenu()) {
            page = parseInt(interaction.values[0], 10);
        }

        await interaction.update({
            embeds: [intro, categoryEmbed(ctx, locale, visible, pageCategories, page)],
            components: buildComponents(locale, pageCategories, page),
        });
    });

    collector.on('end', async () => {
        // Buttons that no longer answer are worse than no buttons.
        try {
            await reply.edit({ components: [] });
        } catch { /* message deleted, nothing to do */ }
    });
}
