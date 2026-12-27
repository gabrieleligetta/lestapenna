import * as fs from 'fs';
import * as path from 'path';
import { TextChannel } from 'discord.js';
import { config } from '../config';
import { getGuildConfig } from '../db';
import { getDiscordClient } from '../discordClient';
import { getGuildLocale, t } from '../i18n';
import { logger } from '../utils/logger';

const log = logger('SessionActivity');

/**
 * What went wrong with a recording, told to the table while it can still be fixed.
 *
 * Every measurement this project takes about a recording — injected silence,
 * drift, the work-slot trace — is read after the session is over, when the audio
 * that was lost is lost. These are the failures where that is the wrong moment,
 * because the table can act on them: a bot that was deafened records nothing at
 * all, and a receiver that will not come back is not going to record anything
 * either. Neither remedy is one a table guesses on its own.
 *
 * Borrowed in shape from Craig, which has been surfacing exactly these to its
 * users for years (`pushToActivity`: «I was deafened!», «High voice server
 * latency», «Discord requested us to reconnect»). They are the failure modes a
 * decade of production found; we get them without the decade.
 */
export type ActivityKind =
    | 'deafened'
    | 'undeafened'
    | 'reconnect_failed'
    | 'dave_transition_invalidated';

/**
 * The kinds worth interrupting a game for. The rest are recorded and stay quiet.
 *
 * `dave_transition_invalidated` is deliberately silent, and this is the whole
 * point of it existing. Discord's end-to-end voice encryption (DAVE) renegotiates
 * a group key every time somebody joins or leaves; when one of those transitions
 * is invalidated repeatedly, the bot keeps receiving perfectly valid packets it
 * can no longer decrypt — every speaker «sounds» silent. Nothing else we measure
 * can see it: the connection is Ready, the packets arrive, the watchdog is happy,
 * the injector has nothing to compensate, and the file is a healthy FLAC of the
 * right length holding three hours of nothing.
 *
 * Craig warns its users after five of these and tells them to change the
 * channel's voice region, which is the one lever a table has — the DAVE session is
 * negotiated with a specific voice endpoint, and a different region gets a
 * different one. Five is *their* threshold, measured on their traffic. Ours is
 * unknown: nobody here has seen this failure, so nobody knows how often a
 * transition is invalidated on a perfectly healthy evening. Announcing on a
 * borrowed number would teach the table to ignore the warning, which is worse
 * than not warning at all.
 *
 * So it counts and says nothing. The first real sessions give us the baseline,
 * and the threshold comes from that.
 */
const ANNOUNCED: Record<ActivityKind, boolean> = {
    deafened: true,
    undeafened: true,
    reconnect_failed: true,
    dave_transition_invalidated: false,
};

interface ActivityEntry {
    at: number;
    kind: ActivityKind;
    guildId: string;
    /** How many times this has happened in this session, for the kinds that count. */
    occurrence?: number;
}

/**
 * One announcement per kind per session.
 *
 * A recording that keeps failing keeps failing for three hours; saying so once is
 * information and saying so every twenty seconds is a reason to mute the bot. The
 * same reason Craig carries `latencyWarned` and `zeroPacketWarned` flags.
 *
 * Keyed by `${sessionId}:${kind}`, and cleared per session by `endSessionActivity`
 * — which is what keeps this from being one more unbounded Map.
 */
const announced = new Set<string>();

function activityFilePath(sessionId: string): string {
    return path.join(config.paths.audioDiagnosticsDir, `session_${sessionId}_activity.jsonl`);
}

/** Beside the other traces, so a session's story is in one directory. */
function record(sessionId: string, entry: ActivityEntry): void {
    try {
        const dir = config.paths.audioDiagnosticsDir;
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(activityFilePath(sessionId), JSON.stringify(entry) + '\n');
    } catch (error) {
        log.warn(`Scrittura attività fallita: ${(error as Error).message}`, { sessionId });
    }
}

export function readSessionActivity(sessionId: string): ActivityEntry[] {
    try {
        return fs.readFileSync(activityFilePath(sessionId), 'utf8')
            .split('\n').filter(Boolean)
            .map(line => JSON.parse(line) as ActivityEntry);
    } catch {
        return [];
    }
}

/**
 * Records what happened and, for the kinds a table can act on, says so in the
 * channel it configured.
 *
 * Never throws and never awaits into the caller: this is instrumentation on the
 * recording path, and a notice that cannot be delivered must not be able to
 * disturb the recording it is about.
 */
export function reportActivity(
    guildId: string,
    sessionId: string,
    kind: ActivityKind,
    occurrence?: number,
): void {
    record(sessionId, { at: Date.now(), kind, guildId, ...(occurrence ? { occurrence } : {}) });

    const key = `${sessionId}:${kind}`;
    if (!ANNOUNCED[kind] || announced.has(key)) return;
    announced.add(key);

    void announce(guildId, kind).catch(error => {
        log.warn(`Avviso «${kind}» non recapitato: ${(error as Error).message}`, { guildId, sessionId });
    });
}

async function announce(guildId: string, kind: ActivityKind): Promise<void> {
    const channelId = getGuildConfig(guildId, 'cmd_channel_id');
    if (!channelId) return;

    const client = getDiscordClient();
    if (!client) return;

    const channel = await client.channels.fetch(channelId);
    if (!channel || !(channel instanceof TextChannel)) return;

    await channel.send(t(getGuildLocale(guildId), `recordingIssue.${kind}` as never));
}

/** Lets the next session speak again about the same problems. */
export function endSessionActivity(sessionId: string): void {
    for (const key of Array.from(announced)) {
        if (key.startsWith(`${sessionId}:`)) announced.delete(key);
    }
}
