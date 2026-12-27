/**
 * Command Dispatcher - Central command routing system
 */

import { ChatInputCommandInteraction, Client, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { Command, CommandContext } from './types';
import { getActiveCampaign, getCampaignByChannel, getGuildConfig, factionRepository } from '../db';
import { config } from '../config';
import { localizedName } from './localizedNames';
import { errorReply } from './utils/embeds';
import { getGuildLocale, t } from '../i18n';
import { isGuildOperator } from '../utils/permissions';
import { runWithAiScope } from '../bard/ai/ambientScope';
import { guildAccess } from '../utils/guildAccess';
import { hasDeclaredAdult } from '../services/legalAcceptance';
import { adultPrompt } from './consentButtons';
import { argsFromInteraction, messageFromInteraction } from './interactionContext';

/** A person's own data: always answered in private, and never refused. */
const DATA_RIGHTS_COMMANDS = new Set(['mydata', 'forgetme']);

/** Open to somebody who has not declared their age. Stopping a recording is one of these. */
const AGE_EXEMPT_COMMANDS = new Set([...DATA_RIGHTS_COMMANDS, 'help', 'stop', 'pause']);

export class CommandDispatcher {
    private commands = new Map<string, Command>();
    private client: Client;

    constructor(client: Client) {
        this.client = client;
    }

    /**
     * Register a command with all its aliases
     */
    register(command: Command): void {
        this.commands.set(command.name.toLowerCase(), command);
        for (const alias of command.aliases) {
            this.commands.set(alias.toLowerCase(), command);
        }
    }

    /**
     * Register multiple commands at once
     */
    registerAll(commands: Command[]): void {
        for (const cmd of commands) {
            this.register(cmd);
        }
    }

    /**
     * Get the command channel ID for a guild (no fallback - each server must configure its own)
     */
    getCmdChannelId(guildId: string): string | null {
        return getGuildConfig(guildId, 'cmd_channel_id') || null;
    }

    /**
     * Routes a slash command.
     *
     * Every path out of here answers the interaction. A message could be
     * ignored — and a command in the wrong channel used to be, silently — but
     * an unanswered interaction shows the user "the application did not
     * respond", so a refusal has to be said out loud.
     */
    async dispatchInteraction(interaction: ChatInputCommandInteraction): Promise<boolean> {
        if (!interaction.guild) return false;

        const access = guildAccess(interaction.guild.id);
        if (access === 'elsewhere') return false;

        const commandName = interaction.commandName.toLowerCase();
        const command = this.commands.get(commandName);
        // The user's own client locale, not the guild's: Discord reports en-US as
        // preferredLocale for every non-Community server, which is how an Italian
        // table that typed `/aiuto` was answered in English.
        const locale = getGuildLocale(interaction.guild.id, interaction.locale ?? interaction.guild.preferredLocale);

        if (!command) {
            // A command Discord knows and this build does not: a stale global
            // registration, or a rename that has not propagated yet.
            await interaction.reply({ content: t(locale, 'common.genericError'), flags: MessageFlags.Ephemeral });
            return true;
        }

        // A server without authorisation gets an answer and nothing else — except what a person
        // is owed on their own data, which does not depend on the server they are on.
        if (access === 'unauthorised' && !DATA_RIGHTS_COMMANDS.has(command.name)) {
            await interaction.reply({ content: t(locale, 'dispatcher.guildNotAllowed'), flags: MessageFlags.Ephemeral });
            return true;
        }

        if (!AGE_EXEMPT_COMMANDS.has(command.name) && !hasDeclaredAdult(interaction.user.id)) {
            await interaction.reply({ ...adultPrompt(locale), flags: MessageFlags.Ephemeral });
            return true;
        }

        /**
         * The campaign this channel speaks for, when it speaks for exactly one.
         *
         * A server with two tables can give each its own channel, and then the
         * channel is a better answer than `is_active`: it cannot be changed out
         * from under you by the other table. Shared channels identify nothing,
         * and there the active campaign decides, exactly as before — which is
         * also every server that never configured any of this.
         */
        const channelCampaign = getCampaignByChannel(interaction.guild.id, interaction.channelId);

        // Channel restriction. Config commands (setcmd, setsummary) are always
        // allowed: a fresh server cannot name its channel from inside the
        // channel it has not named yet. A campaign's own channel is allowed too:
        // it is a command channel, just not the server's default one.
        const allowedChannelId = this.getCmdChannelId(interaction.guild.id);
        const isConfigCommand = commandName === 'setcmd' || commandName === 'setsummary';
        if (allowedChannelId && interaction.channelId !== allowedChannelId
            && !isConfigCommand && !channelCampaign) {
            await interaction.reply({
                content: t(locale, 'dispatcher.wrongChannel', { channel: `<#${allowedChannelId}>` }),
                flags: MessageFlags.Ephemeral,
            });
            return true;
        }

        // Centralized admin gating: adminOnly commands require ManageGuild
        const permissions = interaction.memberPermissions;
        if (command.adminOnly && !permissions?.has(PermissionFlagsBits.ManageGuild)) {
            await interaction.reply({
                content: t(locale, 'dispatcher.adminOnly', { cmd: `/${localizedName(command.name, locale)}` }),
                flags: MessageFlags.Ephemeral,
            });
            return true;
        }

        // Heavy operations: maintainer or administrator. A single check and a
        // single reply, in place of the inline checks each command used to
        // write for itself.
        if (command.operatorOnly && !isGuildOperator(interaction.user.id, interaction.guild.id, interaction.member as never)) {
            await interaction.reply({
                content: t(locale, 'dispatcher.operatorOnly', { cmd: `/${localizedName(command.name, locale)}` }),
                flags: MessageFlags.Ephemeral,
            });
            return true;
        }

        // The channel wins when it names one campaign; otherwise the server's
        // own answer. Nothing is written: a command acting on B from B's channel
        // must not move the flag two tables are reading.
        const activeCampaign = channelCampaign ?? getActiveCampaign(interaction.guild.id);
        if (command.requiresCampaign && !activeCampaign) {
            await interaction.reply({
                content: t(locale, 'dispatcher.noCampaign', { url: config.links.appUrl }),
                flags: MessageFlags.Ephemeral,
            });
            return true;
        }

        // Ensure party faction exists for backward compatibility
        if (activeCampaign) {
            const party = factionRepository.getPartyFaction(activeCampaign.id)
                || factionRepository.createPartyFaction(activeCampaign.id);
            if (party) {
                factionRepository.ensurePartyMembership(activeCampaign.id, party.id);
            }
        }

        // An interaction token is good for three seconds unanswered. Commands
        // that join a voice channel, mix an hour of audio or walk a user's
        // whole footprint do not fit, so they say "working on it" first and
        // fill the answer in afterwards.
        if (command.deferReply) {
            await interaction.deferReply({
                flags: DATA_RIGHTS_COMMANDS.has(command.name) ? MessageFlags.Ephemeral : undefined,
            });
        }

        const { args, rawArgs } = argsFromInteraction(interaction);
        const ctx: CommandContext = {
            message: messageFromInteraction(interaction),
            commandName,
            args,
            rawArgs,
            guildId: interaction.guild.id,
            activeCampaign: activeCampaign || null,
            client: this.client,
            locale,
            dispatcher: this,
            interaction,
        };

        try {
            // Everything the command triggers — including the pipelines that keep
            // running after the reply — spends THIS guild's keys.
            await runWithAiScope(
                { guildId: interaction.guild.id, campaignId: activeCampaign?.id },
                () => command.execute(ctx),
            );
        } catch (error) {
            console.error(`[CommandDispatcher] Error executing ${commandName}:`, error);
            // Error with a usage hint: shows the usage metadata when the command has it
            try {
                await errorReply(ctx, t(locale, 'common.executionError', { cmd: `/${localizedName(command.name, locale)}` }), command);
            } catch {
                if (!interaction.replied && !interaction.deferred) {
                    await interaction.reply({ content: t(locale, 'common.genericError'), flags: MessageFlags.Ephemeral });
                }
            }
        }

        return true;
    }

    /**
     * Get all registered command names (for debugging)
     */
    getRegisteredCommands(): string[] {
        return Array.from(new Set(
            Array.from(this.commands.values()).map(cmd => cmd.name)
        ));
    }

    /** Every registered command (deduped over the aliases), for the data-driven help. */
    getCommands(): Command[] {
        return Array.from(new Set(this.commands.values()));
    }
}
