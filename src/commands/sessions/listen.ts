import {
    TextChannel,
    VoiceChannel,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ComponentType
} from 'discord.js';
import { Command, CommandContext } from '../types';
import {
    getCampaigns,
    setActiveCampaign,
    getCampaignLocation,
    createSession,
    factionRepository,
    getGuildConfig,
    campaignMemberRepository,
    deleteEmptySession,
} from '../../db';
import { monitor } from '../../monitor';
import { connectToChannel } from '../../services/recorder';
import { randomUUID as uuidv4 } from 'crypto';
import { sessionPhaseManager } from '../../services/SessionPhaseManager';
import { checkAutoLeave } from '../../bootstrap/voiceState';
import {
    getActiveSession,
    getRecordingCapacityLimit,
    claimRecordingSession,
    releaseRecordingSession,
} from '../../state/sessionState';
import { isRecordingPaused } from '../../services/recorder';
import { startWorldConfigurationFlow } from '../utils/worldConfig';
import { campaignSpeakerName, countNarrators, isWorldConfigured } from '../../services/worldReadiness';
import { startInteractiveLocationSelection } from './listenInteractive';
import { scheduleSessionHardCap } from '../../services/sessionHardCap';
import { t } from '../../i18n';
import { assertCampaignWrite } from '../utils/campaignWrite';
import { assertAiConfigured } from '../utils/aiConfigured';
import { sessionCostLine } from '../utils/sessionCostLine';
import { communityLine } from '../utils/communityLine';
import { announceRecording, clearRecording, markRecording } from '../../services/recordingNotice';
import { config } from '../../config';
import { arriveAt } from '../../services/atlasEntries';

export const listenCommand: Command = {
    name: 'listen',
    category: 'sessione',
    descriptionKey: 'help.cmd.listen',
    aliases: ['ascolta'],
    deferReply: true,
    requiresCampaign: false, // Changed to false to allow test setup within the command
    // Recording is always allowed: the software is free and the table pays its own provider.

    async execute(ctx: CommandContext): Promise<void> {
        const { message, args, client } = ctx;

        // Guard: block if a session is already active for this guild
        const existingSession = await getActiveSession(message.guild!.id);
        if (existingSession) {
            const isPaused = isRecordingPaused(message.guild!.id);
            const hint = t(ctx.locale, isPaused ? 'session.hintPaused' : 'session.hintStop');
            await message.reply(t(ctx.locale, 'session.alreadyActive', {
                hint,
                limit: getRecordingCapacityLimit(),
            }));
            return;
        }

        // Checked here rather than by the dispatcher: this command used to have
        // a test mode that created the campaign it needed.
            if (!ctx.activeCampaign) {
                await message.reply(t(ctx.locale, 'dispatcher.noCampaign', { url: config.links.appUrl }));
                return;
            }
            if (!await assertCampaignWrite(ctx)) return;

        // --- AI KEY CHECK ---
        // Before anything else: without keys the table would record hours of
        // audio nobody can transcribe or summarize. Better a refusal now, with
        // the link to fix it, than a lost session later.
        if (!await assertAiConfigured(ctx)) return;

        // --- CHECK CONFIGURAZIONE MONDO (Interattivo) ---
        const camp = ctx.activeCampaign!;
        // The same three conditions the setup page reports on, asked of the same
        // function: two copies of this check is how a page comes to say «done»
        // about a campaign this command then refuses to record.
        if (!isWorldConfigured(camp)) {
            const row = new ActionRowBuilder<ButtonBuilder>()
                .addComponents(
                    new ButtonBuilder()
                        .setCustomId('btn_config_world')
                        .setLabel(t(ctx.locale, 'session.configureWorldButton'))
                        .setStyle(ButtonStyle.Primary)
                        .setEmoji('🌍')
                );

            const options = {
                content: t(ctx.locale, 'session.worldMissing'),
                components: [row]
            };

            const replyMsg = ctx.interaction?.isMessageComponent()
                ? await ctx.interaction.update({ ...options, withResponse: true }) && ctx.interaction.message
                : await message.reply(options);

            const collector = replyMsg.createMessageComponentCollector({
                componentType: ComponentType.Button,
                time: 60000,
                filter: (i) => i.customId === 'btn_config_world' && i.user.id === message.author.id
            });

            collector.on('collect', async (interaction) => {
                await startWorldConfigurationFlow(
                    interaction, camp.id, factionRepository.getPartyFaction(camp.id),
                );
            });
            return;
        }

        const member = message.member;
        if (!member?.voice.channel) {
            await message.reply(t(ctx.locale, 'session.needVoice'));
            return;
        }

        // --- LOCATION HANDLING ---
        const locationArg = args.join(' ');
        const sessionId = uuidv4();

        // Helper to proceed with session start after location is settled
        const proceedWithSessionStart = async (pendingLocation?: { macro: string | null; micro: string | null }) => {
            const voiceChannel = member!.voice.channel!; // We checked this earlier
            const humanMembers = voiceChannel.members.filter(m => !m.user.bot);
            // Not itself: after a restart it can still be sitting in the channel.
            const botMembers = voiceChannel.members.filter(m => m.user.bot && m.id !== client.user?.id);

            /**
             * 2b. ARE THESE THE PLAYERS OF THIS CAMPAIGN?
             *
             * A server with two tables has one `is_active` flag, and the wrong
             * one being set is not a rare accident — it is what happens when the
             * other table played last. The check below would then refuse for the
             * wrong reason: «these people have no character», said to a party
             * that has one, in another campaign, and is standing in the room.
             *
             * So: count how many of the voices in this channel have a name in
             * each campaign of the server. If another campaign knows more of them
             * than the one about to be recorded, say so and offer to switch —
             * because the alternative is a session filed under the wrong
             * chronicle, which is only discovered when the recap arrives.
             */
            const contenders = getCampaigns(message.guild!.id)
                .map((candidate) => ({
                    campaign: candidate,
                    known: humanMembers.filter((m) =>
                        Boolean(campaignSpeakerName(candidate.id, m.id))).size,
                }))
                .sort((a, b) => b.known - a.known);
            const best = contenders[0];
            const here = contenders.find((entry) => entry.campaign.id === ctx.activeCampaign!.id);

            if (best && here && best.campaign.id !== here.campaign.id && best.known > here.known) {
                const switchRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`btn_switch_campaign_${best.campaign.id}`)
                        .setLabel(t(ctx.locale, 'session.switchCampaign', { name: best.campaign.name }))
                        .setStyle(ButtonStyle.Primary)
                        .setEmoji('🎲'),
                );
                const asked = await message.reply({
                    content: t(ctx.locale, 'session.wrongCampaign', {
                        other: best.campaign.name,
                        active: here.campaign.name,
                        matched: String(best.known),
                        total: String(humanMembers.size),
                        activeMatched: String(here.known),
                    }),
                    components: [switchRow],
                });

                try {
                    const choice = await asked.awaitMessageComponent({
                        componentType: ComponentType.Button,
                        time: 60_000,
                        filter: (i) => i.customId === `btn_switch_campaign_${best.campaign.id}`
                            && i.user.id === message.author.id,
                    });
                    setActiveCampaign(message.guild!.id, best.campaign.id);
                    // Deliberately not carrying on into the recording: every check
                    // above this one — the world, the keys, the names — was made
                    // against the other campaign. Running them again is what a
                    // second `/ascolta` does, and it is one word to type.
                    await choice.update({
                        content: t(ctx.locale, 'session.switchedCampaign', { name: best.campaign.name }),
                        components: [],
                    });
                } catch {
                    // Nobody pressed: they know their table better than we do.
                    await asked.edit({ components: [] }).catch(() => { });
                }
                return;
            }

            // 3. CHECK REQUIRED NAMES
            const missingNames: string[] = [];
            humanMembers.forEach(m => {
                if (!campaignSpeakerName(ctx.activeCampaign!.id, m.id)) {
                    missingNames.push(m.displayName);
                }
            });

            if (missingNames.length > 0) {
                await message.reply(t(ctx.locale, 'session.missingNames', {
                    campaign: ctx.activeCampaign!.name,
                    list: missingNames.map(n => t(ctx.locale, 'session.missingNameEntry', { name: n })).join('\n'),
                }));
                return;
            }

            /**
             * One narrator, and exactly one.
             *
             * The campaign-scoped MASTER seat is the only source of truth. None
             * means every voice is a player with nobody describing the room; the
             * database prevents two, while this guard keeps legacy damage visible.
             */
            const masters = countNarrators(ctx.activeCampaign!.id);

            if (masters === 0) {
                await message.reply(t(ctx.locale, 'session.noMaster', {
                    campaign: ctx.activeCampaign!.name,
                    url: config.links.appUrl,
                }));
                return;
            }
            if (masters > 1) {
                await message.reply(t(ctx.locale, 'session.tooManyMasters', {
                    campaign: ctx.activeCampaign!.name,
                    count: String(masters),
                    url: config.links.appUrl,
                }));
                return;
            }

            if (botMembers.size > 0) {
                const botNames = botMembers.map(b => b.displayName).join(', ');
                await (message.channel as TextChannel).send(t(ctx.locale, 'session.botsIgnored', { names: botNames }));
            }

            // --- CHECK EMAIL (Reminder) ---
            const guildEmail = getGuildConfig(message.guild!.id, 'report_recipients');
            const membersWithoutEmail: string[] = [];
            humanMembers.forEach(m => {
                const member = campaignMemberRepository.get(ctx.activeCampaign!.id, m.id);
                if (!member?.recap_email) {
                    membersWithoutEmail.push(m.displayName);
                }
            });

            if (!guildEmail && membersWithoutEmail.length > 0) {
                await (message.channel as TextChannel).send(
                    t(ctx.locale, 'session.emailReminder', { names: membersWithoutEmail.join(', ') })
                );
            }

            const admission = await claimRecordingSession(message.guild!.id, sessionId);
            if (!admission.acquired) {
                if (admission.reason === 'already_active') {
                    await message.reply(t(ctx.locale, 'session.alreadyActive', {
                        hint: t(ctx.locale, 'session.hintStop'),
                        limit: getRecordingCapacityLimit(),
                    }));
                    return;
                }
                const capacityMessage = t(
                    ctx.locale,
                    admission.reason === 'guild_backlog'
                        ? 'session.capacityGuildBacklog'
                        : 'session.capacityFull',
                    {
                        active: admission.active,
                        limit: admission.limit,
                        pending: admission.pendingForGuild,
                        repo: config.links.repoUrl,
                    },
                );
                const supportMessage = config.links.nudgesEnabled
                    ? `\n\n${t(ctx.locale, 'session.capacitySupport')}`
                    : '';
                await message.reply(`${capacityMessage}${supportMessage}`);
                return;
            }

            try {
                // Before anything else: if the visible indicator cannot be shown, we do
                // not record. An indicator that can be switched off is not an
                // indicator.
                if (!await markRecording(message.guild!)) {
                    await releaseRecordingSession(message.guild!.id, sessionId);
                    await message.reply(t(ctx.locale, 'recording.needNickname'));
                    return;
                }
                // The same rule for the notice: nobody can agree to one they never saw.
                if (!await announceRecording(
                    message.guild!,
                    message.channel as TextChannel,
                    voiceChannel as VoiceChannel,
                    ctx.locale,
                )) {
                    await releaseRecordingSession(message.guild!.id, sessionId);
                    await clearRecording(message.guild!);
                    await message.reply(t(ctx.locale, 'recording.needNotice'));
                    return;
                }

                createSession(sessionId, message.guild!.id, ctx.activeCampaign!.id);
                if (pendingLocation) {
                    arriveAt(ctx.activeCampaign!.id, pendingLocation.macro, pendingLocation.micro, { sessionId, skipHistory: true });
                    await message.reply(t(ctx.locale, 'session.locationTracked', {
                        macro: pendingLocation.macro || '-',
                        micro: pendingLocation.micro || '-',
                    }));
                }
                sessionPhaseManager.setPhase(sessionId, 'RECORDING');
                monitor.startSession(sessionId);
                monitor.logRecordingStarted(sessionId, humanMembers.size, admission.active);
                await connectToChannel(voiceChannel, sessionId);
            } catch (error) {
                await releaseRecordingSession(message.guild!.id, sessionId);
                await clearRecording(message.guild!).catch(() => undefined);
                if (!deleteEmptySession(sessionId)) {
                    sessionPhaseManager.markFailed(sessionId, `Recorder start: ${(error as Error).message}`);
                }
                monitor.discardSession(sessionId);
                throw error;
            }
            scheduleSessionHardCap(message.guild!.id, sessionId, client);
            const startedMsg = t(ctx.locale, 'session.started', {
                campaign: ctx.activeCampaign!.name,
                id: sessionId,
                count: humanMembers.size,
            }) + await sessionCostLine(ctx) + communityLine(ctx.guildId, ctx.locale);
            if (ctx.interaction?.isMessageComponent() && !ctx.interaction.replied && !ctx.interaction.deferred) {
                await ctx.interaction.update({ content: startedMsg, components: [], embeds: [] });
            } else {
                await message.reply(startedMsg);
            }

            if (checkAutoLeave) checkAutoLeave(voiceChannel, client);
        };

        if (locationArg) {
            // CASE 1: Explicit Argument (High Priority)
            let newMacro = null;
            let newMicro = null;

            if (locationArg.includes('|')) {
                const parts = locationArg.split('|').map(s => s.trim());
                newMacro = parts[0];
                newMicro = parts[1];
            } else {
                newMicro = locationArg.trim();
            }

            await proceedWithSessionStart({ macro: newMacro, micro: newMicro });

        } else {
            // CASE 2: No Argument -> Check Current or Interactive
            const currentLoc = getCampaignLocation(message.guild!.id);
            if (currentLoc && (currentLoc.macro || currentLoc.micro)) {
                // Location exists, use it
                const resumedMsg = t(ctx.locale, 'session.locationResumed', { macro: currentLoc.macro || '-', micro: currentLoc.micro || '-' });
                if (ctx.interaction?.isMessageComponent() && !ctx.interaction.replied && !ctx.interaction.deferred) {
                    await ctx.interaction.update({ content: resumedMsg, components: [], embeds: [] });
                } else {
                    await message.reply(resumedMsg);
                }
                await proceedWithSessionStart();
            } else {
                // Location missing, start interactive
                await startInteractiveLocationSelection(ctx, async (macro, micro) => {
                    await proceedWithSessionStart({ macro, micro });
                });
            }
        }
    }
};
