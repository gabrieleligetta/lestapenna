import {
    ActionRowBuilder, ButtonBuilder, ButtonInteraction, ButtonStyle, GuildMember, MessageFlags,
} from 'discord.js';
import { getGuildLocale, t, type Locale } from '../i18n';
import { hasDeclaredAdult, recordLegalAcceptance } from '../services/legalAcceptance';
import { acceptRecording, recordingAnswer, refuseRecording } from '../services/recordingConsent';
import { CONSENT_NO, CONSENT_YES, consentFingerprint, noticeMessage } from '../services/recordingNotice';
import { guildAccess, isGuildServed } from '../utils/guildAccess';

/**
 * The buttons that write in the register of consents.
 *
 * Handled globally and not by a collector on the message: a consent can be withdrawn weeks
 * later, from a notice this process has never seen.
 */
const ADULT_YES = 'adult:yes';

export function adultPrompt(locale: Locale) {
    return {
        content: t(locale, 'adult.ask'),
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId(ADULT_YES).setLabel(t(locale, 'adult.button')).setStyle(ButtonStyle.Primary),
        )],
    };
}

export async function handleConsentButton(interaction: ButtonInteraction): Promise<void> {
    const { customId, guildId, user } = interaction;
    if (!guildId || !(customId === ADULT_YES || customId === CONSENT_NO || customId.startsWith(CONSENT_YES))) return;

    // Another instance on the same token answers there.
    if (guildAccess(guildId) === 'elsewhere') return;

    const locale = getGuildLocale(guildId, interaction.locale);
    const answer = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

    // Withdrawing works anywhere and at any time, whatever else has changed since.
    // The refusal first: a reply Discord turns down (late, or taken) must not lose it.
    if (customId === CONSENT_NO) {
        const refused = refuseRecording(guildId, user.id);
        await Promise.all([refused, interaction.deferReply({ flags: MessageFlags.Ephemeral })]);
        await interaction.editReply(t(locale, 'recording.refused'));
        return;
    }
    if (!isGuildServed(guildId)) return;

    if (customId === ADULT_YES) {
        if (!hasDeclaredAdult(user.id)) recordLegalAcceptance(user.id, ['adult']);
        await answer(t(locale, 'adult.done'));
        return;
    }

    if (customId !== CONSENT_YES + consentFingerprint(guildId)) {
        // The message they pressed names providers this table no longer uses.
        const channelName = interaction.channel && 'name' in interaction.channel ? interaction.channel.name ?? '' : '';
        await interaction.reply({
            ...noticeMessage(guildId, channelName, locale, [user.id]),
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    const isNew = recordingAnswer(guildId, user.id) !== 'accepted';
    acceptRecording(guildId, user.id);
    // Loaded here and not above: the dispatcher needs this file, and must not need the voice stack.
    const { hearNowIfPresent } = await import('../services/recorder');
    hearNowIfPresent(guildId, interaction.member as GuildMember);
    // In the open, once: the table sees who is being recorded. A «no» stays between them and the bot.
    if (isNew) await interaction.reply(`${user} ${t(locale, 'recording.accepted')}`);
    else await answer(t(locale, 'recording.accepted'));
}
