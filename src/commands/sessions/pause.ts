import { Command, CommandContext } from '../types';
import { isRecordingPaused, pauseRecording, resumeRecording } from '../../services/recorder';
import { getActiveSession } from '../../state/sessionState';
import { t } from '../../i18n';
import { assertSessionWrite } from '../utils/sessionScope';

export const pauseCommand: Command = {
    name: 'pause',
    category: 'sessione',
    descriptionKey: 'help.cmd.pause',
    aliases: ['pausa', 'riprendi', 'resume'],
    // Two commands, not one with a hidden mode: what the alias used to decide.
    slashAliases: ['resume'],
    requiresCampaign: false,

    async execute(ctx: CommandContext): Promise<void> {
        const { message } = ctx;
        const commandName = ctx.commandName;

        const sessionId = await getActiveSession(message.guild!.id);
        if (!sessionId) {
            await message.reply(t(ctx.locale, 'session.noActive'));
            return;
        }
        if (!await assertSessionWrite(ctx, sessionId)) return;

        if (commandName === 'pausa' || commandName === 'pause') {
            if (isRecordingPaused(message.guild!.id)) {
                await message.reply(t(ctx.locale, 'session.alreadyPaused'));
                return;
            }

            pauseRecording(message.guild!.id);
            await message.reply(t(ctx.locale, 'session.paused'));
            return;
        }

        if (commandName === 'riprendi' || commandName === 'resume') {
            if (!isRecordingPaused(message.guild!.id)) {
                await message.reply(t(ctx.locale, 'session.alreadyRecording'));
                return;
            }

            resumeRecording(message.guild!.id);
            await message.reply(t(ctx.locale, 'session.resumed'));
            return;
        }
    }
};
