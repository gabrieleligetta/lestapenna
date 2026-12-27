import type { Client } from 'discord.js';
import { db } from '../db/client';
import { getActiveCampaign } from '../db';
import { aiJobRepository } from '../db/repositories/AiJobRepository';
import { logger } from '../utils/logger';
import { resourceProtection } from './resourceProtection';
import { resumeGuildArchiveUploads } from './archiveUploadOutbox';
import { recoverSession } from './sessionRecovery';
import { resolveGuildNotificationChannel } from './notificationChannel';
import { getGuildLocale, t } from '../i18n';

const log = logger('ParkedWorkResume');
let unsubscribe: (() => void) | null = null;

/**
 * The sessions this guild stopped because something was broken, and only those.
 *
 * `BLOCKED_GAVE_UP` is written by the give-up branches and by nothing else, so
 * it is the difference between «stopped waiting for a repair» and «failed for
 * some other reason months ago». Restarting the first kind when the repair
 * lands is the point of this file; restarting the second kind would be an
 * unasked-for replay of old failures, on the table's own key.
 */
function sessionsBlockedOnRepair(guildId: string): string[] {
    return (db.prepare(`SELECT session_id FROM sessions
        WHERE guild_id = ? AND processing_phase = 'ERROR' AND last_error LIKE 'BLOCKED_GAVE_UP%'
        ORDER BY phase_started_at`).all(guildId) as Array<{ session_id: string }>)
        .map(row => row.session_id);
}

/**
 * Picks the guild's parked work back up once its last incident is closed.
 *
 * Everything here already existed as somebody typing a command or saving a
 * settings page, which is the same as saying it did not happen: a table that
 * tops its account back up two months later has no reason to know that a
 * chronicle is sitting in the dark waiting to be told to resume, and the
 * recording it wants is the one thing it cannot get back by clicking again.
 *
 * Waits for *all* incidents to clear, not just the one that resolved: a key
 * that works again does not help a session whose bucket is still missing, and
 * restarting it only to watch it park again would spend a message saying so.
 */
async function resumeGuildWork(client: Client, guildId: string): Promise<void> {
    const stillOpen = resourceProtection.openIncidents(guildId);
    if (stillOpen.length > 0) {
        // Said out loud: from outside, «one thing was repaired and nothing
        // restarted» is indistinguishable from a resume that is simply broken.
        log.info(
            `Guild ${guildId}: not resuming yet, ${stillOpen.length} incident(s) still open `
            + `(${stillOpen.map(incident => `${incident.resource}/${incident.reason}`).join(', ')})`,
        );
        return;
    }

    const uploads = resumeGuildArchiveUploads(guildId);
    const jobs = aiJobRepository.resumeBlockedJobs(guildId);
    const sessions = sessionsBlockedOnRepair(guildId);

    let resumed = 0;
    for (const sessionId of sessions) {
        try {
            const outcome = await recoverSession(sessionId);
            if (outcome.from) resumed++;
        } catch (error) {
            log.error(`Resume failed for session ${sessionId}`, error as Error);
        }
    }

    if (uploads === 0 && jobs === 0 && resumed === 0) return;
    log.info(`Guild ${guildId}: resumed ${resumed} session(s), ${jobs} job(s), ${uploads} upload(s)`);

    // Only what somebody was waiting for is worth a message. Unblocked uploads
    // are bookkeeping the table never saw stop, so they are counted in the log
    // and left out of the sentence.
    if (resumed === 0 && jobs === 0) return;
    try {
        const channel = await resolveGuildNotificationChannel(client, {
            guildId,
            campaignId: getActiveCampaign(guildId)?.id,
        });
        if (channel) {
            await channel.send(t(getGuildLocale(guildId), 'parkedWork.resumed', {
                sessions: resumed,
                jobs,
            }));
        }
    } catch (error) {
        log.warn(`Unable to announce the resume for guild ${guildId}: ${(error as Error).message}`);
    }
}

export function startParkedWorkResume(client: Client): void {
    if (unsubscribe) return;
    unsubscribe = resourceProtection.onIncident((incident, event) => {
        if (event !== 'resolved') return;
        void resumeGuildWork(client, incident.guildId)
            .catch(error => log.error('Parked work resume failed', error));
    });
    log.info('Parked work resume listening for repaired dependencies');
}
