import { TextChannel } from 'discord.js';
import { Command, CommandContext } from '../types';
import { sessionMasterExists } from '../../services/backup';
import { config } from '../../config';
import { sessionRepository } from '../../db/repositories/SessionRepository';
import { mixSessionAudio } from '../../services/sessionMixer';
import { audioQueue } from '../../services/queue';
import * as fs from 'fs';
import { hasActiveSession } from '../../state/sessionState';
import { t } from '../../i18n';
import { assertSessionInGuild } from '../utils/sessionScope';

/**
 * The session's page in the web app, or null when it has no campaign to sit under.
 *
 * A session without a campaign predates them; there is no page for it, and the
 * caller says so rather than posting a link to a 404.
 */
function sessionPageUrl(guildId: string, sessionId: string): string | null {
    const campaignId = sessionRepository.getSessionCampaignId(sessionId);
    if (!campaignId) return null;
    return `${config.links.appUrl}/guilds/${guildId}/campaigns/${campaignId}/sessions/${sessionId}`;
}

export const downloadCommand: Command = {
    name: 'download',
    category: 'sessione',
    descriptionKey: 'help.cmd.download',
    aliases: ['scarica'],
    // Mixing a whole session with ffmpeg can outlast even the deferred
    // fifteen minutes, which is why the file is delivered with channel.send
    // rather than as the answer to this command.
    deferReply: true,
    requiresCampaign: false,
    // Rebuilds the whole session's master audio and points at the page that
    // plays it: this is the recorded voices of the entire table, not a lookup
    // command. Open to the table anyway — those are the voices of the people
    // who were in the room, and they are the ones who ask for the recording.

    async execute(ctx: CommandContext): Promise<void> {
        const { message, args } = ctx;

        const isActiveSession = await hasActiveSession(message.guild!.id);
        const queueCounts = await audioQueue.getJobCounts();
        const isProcessing = queueCounts.active > 0 || queueCounts.waiting > 0;

        if (isActiveSession || isProcessing) {
            await message.reply(t(ctx.locale, 'session.dlBusy', {
                active: t(ctx.locale, isActiveSession ? 'common.yes' : 'common.no'),
                processing: t(ctx.locale, isProcessing ? 'common.yes' : 'common.no'),
                queued: queueCounts.waiting,
            }));
            return;
        }

        let targetSessionId = args[0];
        let force = false;
        let keep = false;

        // Parse arguments
        for (const arg of args) {
            if (arg === 'force' || arg === '--force') force = true;
            else if (arg === 'keep' || arg === '--keep') keep = true;
            else if (!targetSessionId) targetSessionId = arg;
        }

        if (!targetSessionId) {
            // No active session (checked above) → the user has to give the ID.
            await message.reply(t(ctx.locale, 'session.dlSpecifyId'));
            return;
        }

        // The id comes from the user and from here on becomes a bucket key and
        // a signed link valid for 24 hours: without this check, knowing another
        // table's id was enough to download its audio.
        if (!await assertSessionInGuild(ctx, targetSessionId)) return;

        // Check if already exists in cloud
        // Where the recording is listened to and downloaded: the session's own page.
        //
        // This used to hand out a signed URL, valid for a day, straight at the
        // bucket. Two things were wrong with it. The link opened for whoever it
        // was forwarded to, table or not — and once a table's bucket was somewhere
        // its players' browsers cannot reach (a self-hosted store on a private
        // network), the link was perfectly valid and perfectly useless. The page
        // is behind the same login as everything else and streams the audio
        // through the API, so it works wherever the bucket is.
        const pageUrl = sessionPageUrl(message.guild!.id, targetSessionId);

        // If not force, check if exists
        if (!force) {
            if (await sessionMasterExists(targetSessionId, message.guild!.id)) {
                if (!pageUrl) {
                    await (message.channel as TextChannel).send(t(ctx.locale, 'session.dlNoLink', { size: '?' }));
                    return;
                }
                await (message.channel as TextChannel).send(t(ctx.locale, 'session.dlAlready', { url: pageUrl, id: targetSessionId }));
                return;
            }
        }

        await message.reply(t(ctx.locale, 'session.dlProcessing', { id: targetSessionId }));

        try {
            const filePath = await mixSessionAudio(targetSessionId, keep);

            const stats = fs.statSync(filePath);
            const sizeMB = stats.size / (1024 * 1024);

            if (sizeMB < 25) {
                await (message.channel as TextChannel).send({
                    content: t(ctx.locale, 'session.dlReady', { size: sizeMB.toFixed(2) }),
                    files: [filePath]
                });
            } else {
                if (pageUrl) {
                    await (message.channel as TextChannel).send(t(ctx.locale, 'session.dlBig', { size: sizeMB.toFixed(2), url: pageUrl }));
                } else {
                    await (message.channel as TextChannel).send(t(ctx.locale, 'session.dlNoLink', { size: sizeMB.toFixed(2) }));
                }

                // The local master is a temporary artifact of this command (distinct from the
                // per-user source files, handled by `keep` inside mixSessionAudio) — it must be
                // cleaned up regardless once the presigned link has been uploaded.
                try { fs.unlinkSync(filePath); } catch (e) { }
            }

        } catch (err: any) {
            console.error(err);
            await (message.channel as TextChannel).send(t(ctx.locale, 'session.dlError', { message: err.message }));
        }
    }
};
