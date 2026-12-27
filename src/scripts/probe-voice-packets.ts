/**
 * Watches how Discord's voice packets actually arrive, and writes down nothing else.
 *
 * Every decision about the capture rests on assumptions about this stream: that a
 * packet is 20ms of audio, that they arrive on a steady cadence, that a gap in
 * arrival means a gap in speech. Those assumptions came from the RTP specification
 * and from reading other people's code — not from measuring this bot, on this
 * network, in this voice region.
 *
 * The open design question they decide is the timing metadata. Storing an arrival
 * time per packet is only worth its bytes if arrival times carry information; if
 * packets really do land every 20ms, the arrival time is derivable from the index
 * and the whole sidecar is redundant. This says which.
 *
 * It joins, listens, and prints. **No database, no Redis, no storage, no
 * recording** — it never writes audio anywhere, so it cannot disturb a session or
 * leave anything behind.
 *
 * Usage:
 *   npx ts-node src/scripts/probe-voice-packets.ts <voiceChannelId> [seconds]
 */

process.env.DISABLE_REDIS = 'true';

import 'dotenv/config';
import { Client, GatewayIntentBits, ChannelType } from 'discord.js';
import {
    joinVoiceChannel,
    EndBehaviorType,
    VoiceConnectionStatus,
    entersState,
} from '@discordjs/voice';

interface SpeakerStats {
    packets: number;
    bytes: number;
    /** Inter-arrival gaps in ms, monotonic — the distribution everything rests on. */
    gaps: number[];
    firstAt: number;
    lastAt: number;
    /** Packets whose payload is Discord's three-byte silence frame. */
    silenceFrames: number;
}

const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

async function main(): Promise<void> {
    const channelId = process.argv[2];
    const seconds = Number(process.argv[3] ?? 60);
    if (!channelId) {
        console.error('Uso: probe-voice-packets.ts <voiceChannelId> [secondi]');
        process.exit(1);
    }

    const token = process.env.DISCORD_BOT_TOKEN;
    if (!token) {
        console.error('DISCORD_BOT_TOKEN mancante.');
        process.exit(1);
    }

    const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
    await client.login(token);
    await new Promise<void>(resolve => client.once('clientReady', () => resolve()));

    const channel = await client.channels.fetch(channelId);
    if (!channel || channel.type !== ChannelType.GuildVoice) {
        console.error(`${channelId} non è un canale vocale.`);
        process.exit(1);
    }

    console.log(`\nEntro in «${channel.name}» per ${seconds}s. Parlate.\n`);

    const connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: channel.guild.id,
        adapterCreator: channel.guild.voiceAdapterCreator,
        selfDeaf: false,
        selfMute: true,
    });
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);

    const stats = new Map<string, SpeakerStats>();
    const subscribed = new Set<string>();

    const listen = (userId: string) => {
        if (subscribed.has(userId)) return;
        subscribed.add(userId);

        // The same subscription the recorder makes. `subscribe()` yields Opus
        // packets, one per push, in object mode — nothing is decoded here or there.
        const stream = connection.receiver.subscribe(userId, {
            end: { behavior: EndBehaviorType.AfterSilence, duration: 10_000 },
        });

        stream.on('data', (packet: Buffer) => {
            const now = performance.now();
            let s = stats.get(userId);
            if (!s) {
                s = { packets: 0, bytes: 0, gaps: [], firstAt: now, lastAt: now, silenceFrames: 0 };
                stats.set(userId, s);
            } else {
                s.gaps.push(now - s.lastAt);
            }
            s.packets++;
            s.bytes += packet.length;
            s.lastAt = now;
            if (packet.equals(SILENCE_FRAME)) s.silenceFrames++;
        });

        stream.on('end', () => subscribed.delete(userId));
    };

    connection.receiver.speaking.on('start', listen);
    for (const member of channel.members.values()) {
        if (!member.user.bot) listen(member.id);
    }

    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
    connection.destroy();

    console.log('utente            pacchetti  byte/pkt   gap p50   p90   p99   max  silenzi  durata');
    for (const [userId, s] of stats) {
        const sorted = [...s.gaps].sort((a, b) => a - b);
        const name = client.users.cache.get(userId)?.username ?? userId;
        console.log(
            name.slice(0, 16).padEnd(16),
            String(s.packets).padStart(10),
            (s.bytes / Math.max(s.packets, 1)).toFixed(0).padStart(9),
            percentile(sorted, 0.5).toFixed(1).padStart(9),
            percentile(sorted, 0.9).toFixed(1).padStart(5),
            percentile(sorted, 0.99).toFixed(1).padStart(5),
            (sorted[sorted.length - 1] ?? 0).toFixed(0).padStart(5),
            String(s.silenceFrames).padStart(8),
            ((s.lastAt - s.firstAt) / 1000).toFixed(1).padStart(7) + 's',
        );
    }

    if (stats.size === 0) {
        console.log('\nNessun pacchetto: nessuno ha parlato, o il bot non sente (assordato?).');
    } else {
        // The number the timing-metadata decision hangs on. If p99 sits on 20ms the
        // arrival time is derivable from the packet index and storing it per packet
        // buys nothing; if the tail is wide, it is the only place jitter is written
        // down, and replaying the injector needs it.
        const allGaps = [...stats.values()].flatMap(s => s.gaps).sort((a, b) => a - b);
        console.log(
            `\nSu ${allGaps.length} intervalli: mediana ${percentile(allGaps, 0.5).toFixed(1)}ms, `
            + `p99 ${percentile(allGaps, 0.99).toFixed(1)}ms, massimo ${(allGaps[allGaps.length - 1] ?? 0).toFixed(0)}ms.`,
        );
    }

    await client.destroy();
}

main().then(
    () => process.exit(0),
    (error) => { console.error('Sonda fallita:', error); process.exit(1); },
);
