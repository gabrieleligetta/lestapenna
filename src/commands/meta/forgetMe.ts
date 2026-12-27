/**
 * $dimenticami — a person asks for their own data to be erased.
 *
 * Discord's Developer Terms §5(b) require deleting API Data when «the applicable
 * user requests you delete it», and — separately — require giving users «an
 * easily accessible way» to ask. An address in a privacy policy that nobody at
 * the table will ever open is not an accessible way. The people whose voices end
 * up in this database are in a voice channel on Discord, so the way out has to
 * be on Discord too, next to the notice that told them they were being recorded.
 *
 * The confirmation step is not ceremony. This is irreversible and it is
 * self-service: someone must not be able to destroy their own session history by
 * mistyping a command name.
 */

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type ColorResolvable, EmbedBuilder } from 'discord.js';
import { Command, CommandContext } from '../types';
import { eraseUserData } from '../../services/dataErasure';
import { baseEmbed, COLORS } from '../utils/embeds';
import { t, type MessageKey } from '../../i18n';

const CONFIRM_ID = 'forgetme:confirm';

export const forgetMeCommand: Command = {
    name: 'forgetme',
    category: 'meta',
    descriptionKey: 'help.cmd.forgetme',
    aliases: ['dimenticami', 'olvidame', 'oubliemoi', 'vergissmich', 'esquecame'],
    // Walks every table this person appears in, and deletes.
    deferReply: true,
    requiresCampaign: false,

    async execute(ctx: CommandContext): Promise<void> {
        const { message } = ctx;

        const screen = (key: MessageKey, color: ColorResolvable, params?: Record<string, string>) =>
            baseEmbed(t(ctx.locale, 'privacy.forgetMeTitle'), { color }).setDescription(t(ctx.locale, key, params));

        const prompt = await message.reply({
            embeds: [screen('privacy.forgetMeConfirm', COLORS.warn)],
            components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                    .setCustomId(CONFIRM_ID)
                    .setLabel(t(ctx.locale, 'privacy.forgetMeButton'))
                    .setStyle(ButtonStyle.Danger),
            )],
        });

        // A button and not a typed word: since the commands became slash commands the bot does
        // not receive messages, and a confirmation nobody could give made this one impossible.
        const choice = await prompt.awaitMessageComponent({
            filter: component => component.user.id === message.author.id && component.customId === CONFIRM_ID,
            time: 60_000,
        }).catch(() => null);
        if (!choice) {
            await message.reply(t(ctx.locale, 'privacy.forgetMeTimeout'));
            return;
        }
        await choice.deferUpdate();
        const show = (embed: EmbedBuilder) => choice.editReply({ embeds: [embed], components: [] });

        try {
            const result = await eraseUserData(ctx.guildId, message.author.id);
            // Saying «done» when part of it survives would be the one failure
            // mode this whole command exists to prevent.
            await show(result.failedPrefixes.length > 0
                ? screen('privacy.forgetMePartial', COLORS.error)
                : screen('privacy.forgetMeDone', COLORS.success, {
                    rows: String(Object.values(result.rows).reduce((sum, n) => sum + n, 0)),
                    files: String(result.objects + result.localFiles),
                }));
        } catch (error) {
            console.error('[ForgetMe] Erasure failed:', error);
            await show(screen('privacy.forgetMeError', COLORS.error));
        }
    },
};
