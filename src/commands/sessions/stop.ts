import { Command, CommandContext } from '../types';
import { disconnect } from '../../services/recorder';
import { getActiveSession, releaseOrphanedRecordingCapacity } from '../../state/sessionState';
import { clearSessionHardCap } from '../../services/sessionHardCap';
import { t } from '../../i18n';
import { terminateRecordingSession } from '../../services/sessionTermination';
import { assertSessionWrite } from '../utils/sessionScope';
import { communityLine } from '../utils/communityLine';

export const stopCommand: Command = {
    name: 'stop',
    category: 'sessione',
    descriptionKey: 'help.cmd.stop',
    aliases: ['termina', 'stoplistening'],
    // Flushes the recorder and hands the session to the pipeline.
    deferReply: true,
    requiresCampaign: false, // Can stop even if campaign context is loose? Probably requires session check.

    async execute(ctx: CommandContext): Promise<void> {
        const { message } = ctx;

        const sessionId = await getActiveSession(message.guild!.id);

        if (!sessionId) {
            // Disconnect anyway if requested, just to be safe
            try {
                await disconnect(message.guild!.id);
            } finally {
                // A stale voice connection can outlive its Redis session after a
                // partial crash/reset. Releasing is idempotent and prevents that
                // stale admission slot from blocking another guild.
                await releaseOrphanedRecordingCapacity(message.guild!.id);
            }
            await message.reply(t(ctx.locale, 'session.noActiveButDisconnected'));
            return;
        }

        if (!await assertSessionWrite(ctx, sessionId)) return;

        clearSessionHardCap(message.guild!.id);
        await terminateRecordingSession({
            guildId: message.guild!.id,
            sessionId,
            channelId: message.channel.id,
            source: 'command',
        });

        const stopMsg = t(ctx.locale, 'session.stopped', { id: sessionId })
            + communityLine(ctx.guildId, ctx.locale);
        if (ctx.interaction?.isMessageComponent() && !ctx.interaction.replied && !ctx.interaction.deferred) {
            await ctx.interaction.update({ content: stopMsg, components: [], embeds: [] });
        } else {
            await message.reply(stopMsg);
        }

        console.log(`[Flow] Sessione terminata. I worker elaboreranno i file accumulati...`);
    }
};
