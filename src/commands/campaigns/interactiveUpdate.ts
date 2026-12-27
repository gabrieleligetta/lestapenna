import {
    ActionRowBuilder,
    ComponentType,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder
} from 'discord.js';
import { CommandContext } from '../types';
import {
    getCampaigns,
    setActiveCampaign
} from '../../db';
import { t } from '../../i18n';
import { config } from '../../config';

export async function startInteractiveCampaignSelect(ctx: CommandContext) {
    const campaigns = getCampaigns(ctx.guildId);

    if (campaigns.length === 0) {
        await ctx.message.reply(t(ctx.locale, 'campaign.noneInteractive', { url: config.links.appUrl }));
        return;
    }

    const options = campaigns.map(c =>
        new StringSelectMenuOptionBuilder()
            .setLabel(c.name)
            .setValue(c.id.toString())
            .setDescription(`ID: ${c.id}`)
            .setEmoji('📜')
    );

    const select = new StringSelectMenuBuilder()
        .setCustomId('select_campaign_active')
        .setPlaceholder(t(ctx.locale, 'campaign.selectActive'))
        .addOptions(options);

    const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);

    const reply = await ctx.message.reply({
        content: t(ctx.locale, 'campaign.selectPrompt'),
        components: [row]
    });

    const collector = reply.createMessageComponentCollector({
        componentType: ComponentType.StringSelect,
        time: 60000,
        filter: (i) => i.customId === 'select_campaign_active' && i.user.id === ctx.message.author.id
    });

    collector.on('collect', async (interaction) => {
        const campaignId = parseInt(interaction.values[0]);
        const campaign = campaigns.find(c => c.id === campaignId);

        if (campaign) {
            setActiveCampaign(ctx.guildId, campaign.id);
            await interaction.update({
                content: t(ctx.locale, 'campaign.activeSetReady', { name: campaign.name }),
                components: []
            });
        }
    });
}
