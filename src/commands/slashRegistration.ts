/**
 * The slash commands, built from the metadata the commands already carry.
 *
 * Not a second list to keep in step with the first: `name`, `descriptionKey`
 * and `usage` are what `$help` reads, and they are what Discord gets. A command
 * added to the registry appears in the client without anybody remembering to
 * add it here — which is the failure this file exists to prevent, because the
 * hand-written help list had drifted to advertising a command that did not
 * exist.
 */

import {
    ApplicationCommandOptionType,
    Client,
    PermissionFlagsBits,
    RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import { Command } from './types';
import { ARGS_OPTION } from './interactionContext';
import { SUPPORTED_LOCALES, Locale, t } from '../i18n';
import { LOCALIZED_COMMAND_NAMES } from './localizedNames';
import { config } from '../config';
import { logger } from '../utils/logger';

const log = logger('SlashCommands');

/**
 * Discord's own locale codes, for the locales the bot speaks.
 *
 * A user sees the description in the language of their client, which is
 * strictly better than what the aliases did: `$écouter` only helped a French
 * speaker who guessed it existed.
 */
const DISCORD_LOCALES: Record<Locale, string[]> = {
    en: ['en-US', 'en-GB'],
    it: ['it'],
    es: ['es-ES', 'es-419'],
    fr: ['fr'],
    de: ['de'],
    'pt-BR': ['pt-BR'],
};

/** Discord caps a command description at 100 characters. */
const DESCRIPTION_MAX = 100;

function describe(command: Command, locale: Locale): string {
    const text = command.descriptionKey ? t(locale, command.descriptionKey) : '';
    const trimmed = (text || command.name).trim();
    return trimmed.length > DESCRIPTION_MAX ? `${trimmed.slice(0, DESCRIPTION_MAX - 1)}…` : trimmed;
}

/**
 * The hint shown inside the free-text box, taken from the first usage example.
 *
 * `$npc #ID` was the syntax a user had to read in the help before typing; as a
 * placeholder it is in front of them while they type.
 */
function argsHint(command: Command, locale: Locale): string {
    const example = command.usage?.[0];
    if (!example) return t(locale, 'help.argsOptional');
    return example.usage.replace(/^[/$]\S+\s*/, '') || t(locale, 'help.argsOptional');
}

function localizations(command: Command, render: (locale: Locale) => string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const locale of SUPPORTED_LOCALES) {
        for (const code of DISCORD_LOCALES[locale]) out[code] = render(locale);
    }
    return out;
}

/**
 * What this command is called in each language Discord knows.
 *
 * `undefined` for a name with no translation, which leaves the English name in
 * every client. `helpCoverage` asserts no published name is in that state.
 */
function nameLocalizations(name: string): Record<string, string> | undefined {
    const translated = LOCALIZED_COMMAND_NAMES[name];
    if (!translated) return undefined;

    const out: Record<string, string> = {};
    for (const locale of SUPPORTED_LOCALES) {
        if (locale === 'en') continue;
        for (const code of DISCORD_LOCALES[locale]) out[code] = translated[locale];
    }
    return out;
}

/**
 * One command per registered name.
 *
 * Arguments stay a single free-text box on purpose. The commands parse their
 * own line — subcommands, ids, free prose, all of it — and turning that into
 * typed options would mean rewriting thirty parsers to gain a nicer form for
 * the handful that take more than a name.
 *
 * ponytail: one `args` string per command. Give a command real typed options
 * the day its arguments are worth picking from a list.
 */
export function slashBodies(commands: Command[]): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
    return commands.flatMap(command => [command.name, ...(command.slashAliases ?? [])].map(name => ({
            name: name.toLowerCase(),
            // The name a table actually types, in its own language: an Italian
            // client sees `/ascolta`, not `/listen`.
            name_localizations: nameLocalizations(name.toLowerCase()),
            description: describe(command, 'en'),
            description_localizations: localizations(command, locale => describe(command, locale)),
            // The gate is still the dispatcher's — this only hides the command
            // from people who could never run it.
            default_member_permissions: command.adminOnly || command.operatorOnly
                ? String(PermissionFlagsBits.ManageGuild)
                : undefined,
            // Guild-only: every command reads the guild's configuration.
            dm_permission: false,
            options: [{
                type: ApplicationCommandOptionType.String,
                name: ARGS_OPTION,
                description: argsHint(command, 'en'),
                description_localizations: localizations(command, locale => argsHint(command, locale)),
                required: false,
            }],
        })));
}

/**
 * Publishes the commands to Discord.
 *
 * In development they go to `DEV_GUILD_ID`, where they appear at once; globally
 * they take up to an hour to propagate, which is unusable as a feedback loop.
 */
export async function registerSlashCommands(client: Client, commands: Command[]): Promise<void> {
    const bodies = slashBodies(commands);
    try {
        if (config.discord.devGuildId) {
            const guild = await client.guilds.fetch(config.discord.devGuildId);
            await guild.commands.set(bodies);
            log.info(`Registered ${bodies.length} slash commands on the dev guild`);
            return;
        }
        await client.application?.commands.set(bodies);
        log.info(`Registered ${bodies.length} slash commands globally`);
    } catch (error) {
        // Loud, and not fatal: a bot whose commands failed to publish still
        // records a session for whoever already has them.
        log.error('Could not publish the slash commands', error as Error);
    }
}
