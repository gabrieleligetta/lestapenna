import { Client, VoiceBasedChannel, TextChannel } from 'discord.js';
import {
    getActiveSession,
    autoLeaveTimers,
} from '../state/sessionState';
import { activeRecordingSession, disconnect, resubscribeMemberOnRejoin } from '../services/recorder';
import { reportActivity } from '../services/sessionActivity';
import { getGuildConfig } from '../db';
import { clearSessionHardCap } from '../services/sessionHardCap';
import { config } from '../config';
import { isGuildServed } from '../utils/guildAccess';
import { terminateRecordingSession } from '../services/sessionTermination';
import { getGuildLocale, t } from '../i18n';

export function registerVoiceStateHandler(client: Client) {
    client.on('voiceStateUpdate', (oldState, newState) => {
        const guild = newState.guild || oldState.guild;
        if (!guild) return;

        if (!isGuildServed(guild.id)) return;

        // 🆕 Deafened: Discord lets a server switch off what a bot hears, and the
        // recording then produces a perfectly healthy file with nothing in it. There
        // is no signal anywhere else in the pipeline — the encoders keep running, the
        // silence injector keeps the timeline honest, and the table finds out from a
        // recap that says nothing happened. Checked before the channel guard below,
        // because a deafened bot is exactly the case worth catching.
        if (newState.member?.id === client.user!.id) {
            const sessionId = activeRecordingSession(guild.id);
            if (sessionId && newState.serverDeaf !== oldState.serverDeaf) {
                reportActivity(guild.id, sessionId, newState.serverDeaf ? 'deafened' : 'undeafened');
            }
        }

        const botMember = guild.members.cache.get(client.user!.id);
        if (!botMember?.voice.channel) return;

        // 🆕 LEAVE/REJOIN: if a (non-bot) member joins or rejoins THE bot's channel, we
        // resubscribe immediately. On rejoin Discord assigns a new SSRC and `speaking
        // start` often does not fire → without this, post-rejoin audio would be lost.
        const botChannelId = botMember.voice.channel.id;
        const joinedBotChannel = newState.channelId === botChannelId && oldState.channelId !== newState.channelId;
        if (joinedBotChannel && newState.member && !newState.member.user.bot) {
            resubscribeMemberOnRejoin(guild.id, newState.member.id);
        }

        void checkAutoLeave(botMember.voice.channel, client).catch(error => {
            console.warn(`[VoiceState] Controllo auto-leave fallito per ${guild.id}:`, error);
        });
    });
}

// Export as checkAutoLeave for compatibility/external usage
export async function checkAutoLeave(channel: VoiceBasedChannel, client: Client) {
    const humans = channel.members.filter(member => !member.user.bot).size;

    const guildId = channel.guild.id;

    if (humans === 0) {
        // Clear any existing timer before starting a new one (debounce rapid leave/join)
        const existingTimer = autoLeaveTimers.get(guildId);
        if (existingTimer) {
            clearTimeout(existingTimer);
            autoLeaveTimers.delete(guildId);
        }

        {
            console.log(`👻 Empty channel in ${guildId}. Timer ${config.sessionLifecycle.autoLeaveMs / 1000}s...`);
            const timer = setTimeout(async () => {
                try {
                    const sessionId = await getActiveSession(guildId);
                    if (sessionId) {
                        clearSessionHardCap(guildId);
                        const commandChannelId = getGuildConfig(guildId, 'cmd_channel_id');
                        await terminateRecordingSession({
                            guildId, sessionId, channelId: commandChannelId || undefined, source: 'auto_leave',
                        });

                        // Try to get command channel for notifications (optional)
                        let ch: TextChannel | undefined;
                        if (commandChannelId) {
                            try {
                                ch = await client.channels.fetch(commandChannelId) as TextChannel;
                                if (ch) {
                                    await ch.send(t(getGuildLocale(guildId), 'session.autoLeft', {
                                        channel: `<#${channel.id}>`,
                                    }));
                                }
                            } catch (e) {
                                console.warn(`⚠️ Command channel ${commandChannelId} is not reachable`);
                            }
                        }
                    } else {
                        await disconnect(guildId);
                    }
                } catch (error) {
                    console.error(`❌ Auto-leave failed for ${guildId}:`, error);
                } finally {
                    autoLeaveTimers.delete(guildId);
                }
            }, config.sessionLifecycle.autoLeaveMs);
            autoLeaveTimers.set(guildId, timer);
        }
    } else {
        // User rejoined — cancel pending auto-leave
        const timer = autoLeaveTimers.get(guildId);
        if (timer) {
            clearTimeout(timer);
            autoLeaveTimers.delete(guildId);
        }
    }
}
