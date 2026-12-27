import {
    Client, Guild, TextChannel, EmbedBuilder,
    ActionRowBuilder, StringSelectMenuBuilder, StringSelectMenuOptionBuilder,
    PermissionFlagsBits,
} from 'discord.js';
import { config } from '../config';
import { firstWritableChannel } from '../utils/discordHelper';
import { guildAccess } from '../utils/guildAccess';
import { tenantRepository } from '../db/repositories/TenantRepository';
import {
    Locale, DEFAULT_LOCALE, SUPPORTED_LOCALES, LANGUAGE_NAMES,
    getGuildLocale, setGuildLocale, normalizeLocale, t,
} from '../i18n';
import { aiSetupHint, campaignSetupUrl, campaignsUrl, guildSetupUrl } from '../commands/utils/aiConfigured';

// Track guilds that have already received welcome message (prevents duplicates)
const welcomedGuilds = new Set<string>();

// Clear welcomed status after 5 minutes (allows re-sending if needed after restart)
const WELCOME_DEBOUNCE_MS = 5 * 60 * 1000;

export function markGuildAsWelcomed(guildId: string): void {
    welcomedGuilds.add(guildId);
    setTimeout(() => welcomedGuilds.delete(guildId), WELCOME_DEBOUNCE_MS);
}

export function hasBeenWelcomed(guildId: string): boolean {
    return welcomedGuilds.has(guildId);
}

export function buildWelcomeEmbed(locale: Locale = DEFAULT_LOCALE, guildId?: string): EmbedBuilder {
    const embed = new EmbedBuilder()
        .setTitle(t(locale, 'welcome.title'))
        .setColor("#9B59B6")
        .setDescription(t(locale, 'welcome.desc'));

    // Right at the top, before the numbered steps: without this the first two
    // steps still work (channels, campaign), but nobody would find out a key
    // is missing until $ascolta refuses to start a session.
    const hint = guildId ? aiSetupHint(guildId, locale) : null;
    if (hint) embed.addFields({ name: t(locale, 'welcome.aiName'), value: hint, inline: false });

    // The guided form when we know which server is being welcomed; the app's own
    // door when we do not, because a `/guilds/undefined/setup` link is worse than
    // one more click.
    const setupUrl = guildId ? guildSetupUrl(guildId) : config.links.appUrl;
    // Steps three and four are a campaign's, and they live on the campaign's own
    // page: the first one is made at `.../campaigns/new/setup`, and afterwards
    // every card on the deck leads to its own. Without a guild id there is
    // nothing to point at but the front door.
    const campaignUrl = guildId ? campaignSetupUrl(guildId) : config.links.appUrl;
    const deckUrl = guildId ? campaignsUrl(guildId) : config.links.appUrl;

    return embed
        .addFields(
            { name: t(locale, 'welcome.channelsName'), value: t(locale, 'welcome.channelsValue'), inline: false },
            // Second, and a step of its own rather than the warning above it: the
            // key and the bucket are not a detail of the campaign, they are what
            // there is to record with. The banner only appears while the table is
            // still missing something, and a table that reads this before
            // installing anything would otherwise meet «create the campaign» first
            // and find out at `$ascolta` that none of it can run.
            { name: t(locale, 'welcome.keysName'), value: t(locale, 'welcome.keysValue', { url: setupUrl }), inline: false },
            { name: t(locale, 'welcome.campaignName'), value: t(locale, 'welcome.campaignValue', { url: campaignUrl }), inline: false },
            { name: t(locale, 'welcome.charactersName'), value: t(locale, 'welcome.charactersValue', { url: deckUrl }), inline: false },
            { name: t(locale, 'welcome.sessionName'), value: t(locale, 'welcome.sessionValue'), inline: false }
        )
        .setFooter({ text: t(locale, 'welcome.footer') });
}

// Pre-language-selection prompt: deliberately multilingual and NOT routed
// through t(), because at this point the guild has not picked a language yet.
const LANGUAGE_SELECT_PROMPT =
    '🌍 **Choose your language · Scegli la lingua · Elige tu idioma · Choisis ta langue · Wähle deine Sprache · Escolha seu idioma**';

const LANGUAGE_FLAGS: Record<Locale, string> = {
    en: '🇬🇧', it: '🇮🇹', es: '🇪🇸', fr: '🇫🇷', de: '🇩🇪', 'pt-BR': '🇧🇷',
};

// Only server managers may choose: within 15 minutes, after which we fall back
// to the guessed language (Discord preferredLocale) and show the welcome anyway.
const LANGUAGE_SELECT_TIMEOUT_MS = 15 * 60_000;

/**
 * Onboarding flow: FIRST ask for the language with a select, THEN show the
 * welcome message in the chosen language. On timeout, use the guessed language.
 */
export async function sendLanguageSelectThenWelcome(channel: TextChannel, guild: Guild): Promise<void> {
    const select = new StringSelectMenuBuilder()
        .setCustomId('setup_language')
        .setPlaceholder('Language / Lingua / Idioma / Langue / Sprache')
        .addOptions(SUPPORTED_LOCALES.map(l =>
            new StringSelectMenuOptionBuilder()
                .setLabel(LANGUAGE_NAMES[l])
                .setValue(l)
                .setEmoji(LANGUAGE_FLAGS[l])
        ));
    const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);

    const prompt = await channel.send({ content: LANGUAGE_SELECT_PROMPT, components: [row] });

    let locale: Locale = getGuildLocale(guild.id, guild.preferredLocale);
    try {
        const choice = await prompt.awaitMessageComponent({
            time: LANGUAGE_SELECT_TIMEOUT_MS,
            filter: (i) =>
                i.customId === 'setup_language' &&
                (i.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false),
        });
        await choice.deferUpdate();
        if (choice.isStringSelectMenu()) {
            const chosen = normalizeLocale(choice.values[0]);
            if (chosen) {
                locale = chosen;
                setGuildLocale(guild.id, chosen);
            }
        }
    } catch {
        // Timed out with no choice: carry on with the guessed language.
    }

    try { await prompt.edit({ components: [] }); } catch { }
    await channel.send({ embeds: [buildWelcomeEmbed(locale, guild.id)] });
}

export function registerGuildJoinHandler(client: Client) {
    client.on('guildCreate', async (guild) => {
        console.log(`[GuildJoin] Bot aggiunto al server: ${guild.name} (${guild.id})`);

        const access = guildAccess(guild.id);
        if (access !== 'served') {
            console.log(`[GuildJoin] Server ${guild.name} non servito (${access})`);
            if (access === 'unauthorised') {
                await firstWritableChannel(guild, client)
                    ?.send(t(getGuildLocale(guild.id, guild.preferredLocale), 'dispatcher.guildNotAllowed'))
                    .catch(e => console.warn(`[GuildJoin] Avviso non recapitato a ${guild.name}:`, e));
            }
            return;
        }

        // Guild record: written on join, idempotent on re-join.
        // There are no plans or quotas — this only tracks who administers it.
        try {
            const existing = tenantRepository.getTenant(guild.id);
            if (!existing) {
                tenantRepository.createTenant(guild.id, guild.ownerId);
                console.log(`[GuildJoin] Gilda registrata: ${guild.name} (${guild.id})`);
            }
        } catch (e) {
            console.error(`[GuildJoin] Registrazione gilda fallita per ${guild.id}:`, e);
        }

        // Check debounce to prevent duplicate messages
        if (hasBeenWelcomed(guild.id)) {
            console.log(`[GuildJoin] Server ${guild.name} già notificato di recente, skip.`);
            return;
        }

        const targetChannel = firstWritableChannel(guild, client);

        if (targetChannel) {
            try {
                markGuildAsWelcomed(guild.id);
                console.log(`[GuildJoin] Avvio onboarding (select lingua) in #${targetChannel.name}`);
                // Fire-and-forget: the select waits up to 15 min, it must not block the handler.
                sendLanguageSelectThenWelcome(targetChannel, guild)
                    .catch(e => console.error(`[GuildJoin] Onboarding fallito per ${guild.name}:`, e));
            } catch (e) {
                console.error(`[GuildJoin] Impossibile avviare l'onboarding:`, e);
            }
        } else {
            console.warn(`[GuildJoin] Nessun canale disponibile per il messaggio di benvenuto in ${guild.name}`);
        }
    });
}
