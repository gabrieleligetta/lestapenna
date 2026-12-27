import { TextChannel } from 'discord.js';
import { Command, CommandContext } from '../types';
import { sessionPhaseManager } from '../../services/SessionPhaseManager';
import { recoverSession } from '../../services/sessionRecovery';
import { t } from '../../i18n';
import { assertSessionInGuild } from '../utils/sessionScope';

export const recoverCommand: Command = {
    name: 'recover',
    category: 'dev',
    descriptionKey: 'help.cmd.recover',
    // `resume` is gone: pauseCommand registers it too and, being registered
    // later, won. So `$resume` has always meant «resume the recording», never
    // «recover a session».
    aliases: ['ripristina'],
    //
    // What is left here re-queues a session that got stuck, which is a repair
    // and costs nothing beyond finishing the work already paid for — so anyone
    // at the table may run it. `regenerate-all` used to live here too and does
    // not any more: it rewrote every bio, dossier and atlas entry with one AI
    // call each, on the table's own key, with no estimate, no confirmation and
    // (because this file never passed the cost callback) not even a row in
    // `ai_usage_log`. That belongs on the web, where all four of those exist.
    requiresCampaign: false,
    async execute(ctx: CommandContext) {
        const { message, args } = ctx;

        const sessionId = args[0];
        if (!sessionId) {
            await message.reply(t(ctx.locale, 'admin.recoverSpecifySession'));
            return;
        }

        if (!await assertSessionInGuild(ctx, sessionId)) return;

        const phaseInfo = sessionPhaseManager.getPhase(sessionId);
        if (!phaseInfo) {
            await message.reply(t(ctx.locale, 'admin.sessionNotFound', { id: sessionId }));
            return;
        }

        const recoveryPhase = sessionPhaseManager.getRecoveryStartPhase(sessionId, phaseInfo.phase);
        if (!recoveryPhase) {
            if (phaseInfo.phase === 'DONE' || phaseInfo.phase === 'IDLE') {
                await message.reply(t(ctx.locale, 'admin.recoverAlreadyState', { id: sessionId, phase: phaseInfo.phase }));
                return;
            }
            await message.reply(t(ctx.locale, 'admin.recoverPhaseUnsupported', { phase: phaseInfo.phase }));
            return;
        }

        await message.reply(t(ctx.locale, 'admin.recoverStarted', { id: sessionId, phase: phaseInfo.phase, recovery: recoveryPhase }));

        try {
            const outcome = await recoverSession(sessionId, message.channel.id);
            if (outcome.from === 'TRANSCRIBING') {
                await (message.channel as TextChannel).send(t(ctx.locale, 'admin.recoverRequeued', { count: outcome.requeued }));
            }
        } catch (err: any) {
            console.error(`[Recover] Error:`, err);
            await message.reply(t(ctx.locale, 'admin.recoverError', { message: err.message }));
        }
    }
};
