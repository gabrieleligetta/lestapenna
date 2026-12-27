import { Command, CommandContext } from '../types';
import { setGuildConfig, getGuildConfig, getCampaigns, setCampaignChannel } from '../../db';
import { t } from '../../i18n';

/**
 * The three settings that only Discord can express.
 *
 * They were one command, `/set`, with the work hidden in three aliases: the
 * name the help listed had no branch of its own and replied nothing, so Discord
 * timed it out with «the application did not respond», while the three that did
 * the work appeared in the picker and in no page of the help. Three commands
 * now, because that is what a table actually does — and «make *this* channel
 * the one» is a sentence a dropdown on a settings page cannot say.
 *
 * Open to the table, like everything else the bot still does. They used to ask
 * for a Discord permission — and per branch at that: ManageChannels for the two
 * channels, ManageGuild for the addresses, which refused administrators who did
 * not hold the first. Nothing here spends or deletes anything, and the recap
 * these three route is already published in a channel the whole table reads.
 */
export const setCmdChannelCommand: Command = {
    category: 'admin',
    requiresCampaign: false,
    name: 'setcmd',
    descriptionKey: 'help.cmd.setcmd',
    aliases: [],

    async execute(ctx: CommandContext): Promise<void> {
        await bindChannel(ctx, 'cmd');
    },
};

/**
 * Names a channel — for the server, and for a campaign when there is more than one.
 *
 * With a single campaign nothing changes: the guild key is written and the reply
 * is the one it has always been. A server that plays two campaigns gets the
 * choice that matters to it — this channel is where THIS table talks and where
 * ITS recaps land — without anybody having to learn a new command.
 *
 * The guild key is written whenever it is empty, so a server that separates its
 * channels still has a default for everything resolved without a campaign in
 * hand: the welcome, the recovery on boot, the auto-leave notice.
 *
 * No exclusivity is enforced. Two campaigns sharing a channel is the ordinary
 * case — the same friends, the same room — and there the channel simply stops
 * identifying one of them, which the dispatcher already handles by falling back
 * to the active campaign.
 */
async function bindChannel(ctx: CommandContext, kind: 'cmd' | 'summary'): Promise<void> {
    const { message } = ctx;
    const guildId = message.guild!.id;
    const key = kind === 'cmd' ? 'cmd_channel_id' : 'summary_channel_id';
    const campaign = ctx.activeCampaign;
    const several = getCampaigns(guildId).length > 1;

    if (!getGuildConfig(guildId, key)) setGuildConfig(guildId, key, message.channelId);
    if (several && campaign) setCampaignChannel(campaign.id, kind, message.channelId);

    const settled = kind === 'cmd' ? 'config.commandChannelSet' : 'config.summaryChannelSet';
    const forCampaign = kind === 'cmd' ? 'config.commandChannelForCampaign' : 'config.summaryChannelForCampaign';
    await message.reply(several && campaign
        ? t(ctx.locale, forCampaign, { channel: message.channelId, campaign: campaign.name })
        : t(ctx.locale, settled, { channel: message.channelId }));
}

export const setSummaryChannelCommand: Command = {
    category: 'admin',
    requiresCampaign: false,
    name: 'setsummary',
    descriptionKey: 'help.cmd.setsummary',
    aliases: [],

    async execute(ctx: CommandContext): Promise<void> {
        await bindChannel(ctx, 'summary');
    },
};

export const setEmailCommand: Command = {
    category: 'admin',
    requiresCampaign: false,
    name: 'setemail',
    descriptionKey: 'help.cmd.setemail',
    aliases: [],
    usage: [{ usage: '/setemail a@example.com, b@example.com', descriptionKey: 'help.usage.setemail' }],

    async execute(ctx: CommandContext): Promise<void> {
        const { message } = ctx;
        const emails = ctx.args.join(' ').trim();

        // No argument reads rather than writes: the addresses leave Discord with
        // the recap, so being able to ask who is on the list matters.
        if (!emails) {
            const current = getGuildConfig(message.guild!.id, 'report_recipients');
            await message.reply(current
                ? t(ctx.locale, 'config.currentEmails', { emails: current })
                : t(ctx.locale, 'config.noEmails'));
            return;
        }

        const emailList = emails.split(',').map(e => e.trim()).filter(Boolean);
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        const invalid = emailList.filter(e => !emailRegex.test(e));

        if (invalid.length > 0) {
            await message.reply(t(ctx.locale, 'config.invalidEmails', { emails: invalid.join(', ') }));
            return;
        }

        setGuildConfig(message.guild!.id, 'report_recipients', emailList.join(','));
        await message.reply(t(ctx.locale, 'config.emailsSet', { emails: emailList.join(', ') }));
    },
};
