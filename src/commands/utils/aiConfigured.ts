import { CommandContext } from '../types';
import { checkAiReadiness } from '../../bard/ai/readiness';
import { config } from '../../config';
import { Locale, t } from '../../i18n';

/**
 * The guided path, not the settings page: whoever needs this link has
 * nothing configured, and the six sections of `/ai` are exactly what they
 * could not get through on their own. `/setup` walks the same endpoints in
 * the order they depend on, and links back to `/ai` from every step.
 */
export function guildSetupUrl(guildId: string): string {
    return `${config.links.appUrl}/guilds/${guildId}/setup`;
}

/**
 * Where a campaign is made, and where its own two steps are asked.
 *
 * The setup is split the way the things it configures are: `/setup` is the
 * server's — channels, a key, a bucket, once for the whole server — and this is
 * one campaign's world and the names at its table. `new` is the first one.
 */
export function campaignSetupUrl(guildId: string, campaignId: number | 'new' = 'new'): string {
    return `${config.links.appUrl}/guilds/${guildId}/campaigns/${campaignId}/setup`;
}

/** The server's campaigns, where each card leads to its own setup. */
export function campaignsUrl(guildId: string): string {
    return `${config.links.appUrl}/guilds/${guildId}/campaigns`;
}

/**
 * Does the table have its own AI keys?
 *
 * Lestapenna is BYOK: nobody pays for anyone else, so a table that has not
 * configured its own keys simply cannot use AI. The point is **to say so
 * beforehand**: a recording started without keys becomes audio nobody will
 * transcribe, and at that point the session really is lost.
 *
 * Returns `true` when it is safe to proceed; otherwise it has already replied
 * and the command must stop — same shape as `assertCampaignWrite`.
 */
export async function assertAiConfigured(ctx: CommandContext): Promise<boolean> {
    const readiness = checkAiReadiness({
        guildId: ctx.guildId,
        campaignId: ctx.activeCampaign?.id,
    });
    if (readiness.ready) return true;

    const settingsUrl = guildSetupUrl(ctx.guildId);

    // Two different gaps, two different remedies: without a transcription engine
    // there is no point getting just any key, you have to choose between your own
    // PC and a cloud model. Saying it generically would send the user looking for
    // the wrong thing.
    if (!readiness.canTranscribe) {
        await ctx.message.reply(t(ctx.locale, 'ai.transcriptionNotConfigured', { url: settingsUrl }));
        return false;
    }

    // A third gap with a third remedy: no bucket is not a key to go and fetch,
    // it is an account to open. Sending someone to the providers page for it
    // would be sending them to the wrong shop.
    if (!readiness.canStore) {
        await ctx.message.reply(t(ctx.locale, 'ai.storageNotConfigured', { url: settingsUrl }));
        return false;
    }

    // A fourth and a fifth gap, on the same argument. A key that is present and
    // rejected is not a key to go and fetch, and a key that is present, correct
    // and out of credit is not a configuration problem at all — there is nothing
    // on that page for them to change. Sending either one to the setup wizard
    // asks somebody to re-enter a key that was never the problem.
    const spent = readiness.missing.filter(item => item.reason === 'spent');
    const rejected = readiness.missing.filter(item => item.reason === 'rejected');
    const absent = readiness.missing.filter(item => item.reason === 'absent');
    const names = (items: typeof readiness.missing) =>
        [...new Set(items.map(item => item.provider))].join(', ');

    const [key, providers] = absent.length > 0 ? ['ai.notConfigured', names(absent)] as const
        : spent.length > 0 ? ['ai.keySpent', names(spent)] as const
            : rejected.length > 0 ? ['ai.keyRejected', names(rejected)] as const
                : ['ai.notConfigured', readiness.providers.join(', ')] as const;

    await ctx.message.reply(t(ctx.locale, key, { providers, url: settingsUrl }));
    return false;
}

/**
 * A short nudge to configure AI, or `null` when the table is already ready.
 *
 * Shared by the welcome message, `$creacampagna` and `$help`: the same
 * question — "does this table have working AI yet?" — asked from three
 * different places should not drift into three different answers.
 */
export function aiSetupHint(guildId: string, locale: Locale): string | null {
    if (checkAiReadiness({ guildId }).ready) return null;
    return t(locale, 'ai.setupHint', { url: guildSetupUrl(guildId) });
}
