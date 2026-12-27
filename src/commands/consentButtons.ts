import {
    ActionRowBuilder, ButtonBuilder, ButtonInteraction, ButtonStyle, GuildMember, MessageFlags,
} from 'discord.js';
import { getGuildLocale, t, type Locale } from '../i18n';
import { hasDeclaredAdult, recordLegalAcceptance } from '../services/legalAcceptance';
import { acceptRecording, refuseRecording } from '../services/recordingConsent';
import { CONSENT_NO, CONSENT_YES, consentFingerprint, noticeMessage } from '../services/recordingNotice';
import { isGuildServed } from '../utils/guildAccess';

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

    const locale = getGuildLocale(guildId, interaction.locale);
    const answer = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

    // Withdrawing works anywhere and at any time, whatever else has changed since.
    if (customId === CONSENT_NO) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await refuseRecording(guildId, user.id);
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

    acceptRecording(guildId, user.id);
    // Loaded here and not above: the dispatcher needs this file, and must not need the voice stack.
    const { hearNowIfPresent } = await import('../services/recorder');
    hearNowIfPresent(guildId, interaction.member as GuildMember);
    await answer(t(locale, 'recording.accepted'));
}
