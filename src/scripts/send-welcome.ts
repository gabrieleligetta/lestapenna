/**
 * Posts the welcome embed into a server, without waiting to be re-invited.
 *
 * The message is normally sent once, on `guildCreate`, and the copy in it is the
 * only onboarding a table ever reads — so the only way to see a change to that
 * copy in Discord used to be kicking the bot and adding it back, which also
 * throws away the guild's configuration. This sends the same embed the join
 * handler builds, in the guild's own language, to its command channel.
 *
 * It posts over REST and never opens a gateway session, so it is safe to run
 * while the bot itself is up.
 *
 *   npx ts-node src/scripts/send-welcome.ts <guildId> [channelId]
 *
 * Without a channel the configured command channel is used; there is no
 * fallback, because guessing a channel is how a test message lands in #general
 * in front of everyone.
 */
import { REST, Routes } from 'discord.js';
import { config } from '../config';
import { getGuildConfig } from '../db';
import { getGuildLocale } from '../i18n';
import { buildWelcomeEmbed } from '../bootstrap/guildJoin';

async function main(): Promise<void> {
    const guildId = process.argv[2];
    const channelId = process.argv[3] ?? getGuildConfig(guildId, 'cmd_channel_id');

    if (!guildId) {
        console.error('Usage: send-welcome.ts <guildId> [channelId]');
        process.exit(1);
    }
    if (!channelId) {
        console.error(`No command channel configured for ${guildId}: pass one explicitly.`);
        process.exit(1);
    }

    const locale = getGuildLocale(guildId);
    const embed = buildWelcomeEmbed(locale, guildId).toJSON();

    const rest = new REST({ version: '10' }).setToken(config.discord.token);
    await rest.post(Routes.channelMessages(channelId), { body: { embeds: [embed] } });

    console.log(`Welcome sent to channel ${channelId} of guild ${guildId} (${locale}).`);
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error('Failed to send the welcome message:', error);
        process.exit(1);
    });
