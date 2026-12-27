/**
 * Asks for a card sweep when a campaign's memory has fallen behind.
 *
 * All this does is enqueue: the work itself is `RagSweepService`, a job handler like every
 * other, so the sweep inherits the register's cost line, its retries, its cancel and its
 * place in the notification dock. Nobody asks for it — that is the only thing setting it
 * apart from the rest of the register, and the reason it exists at all is that «somebody
 * will run the sync» had stopped being true.
 *
 * It enqueues nothing when there is nothing waiting, so a campaign in step costs one query
 * an hour and no provider call whatsoever.
 */

import cron from 'node-cron';
import { db } from '../db/client';
import { aiJobRepository, ActiveJobExistsError } from '../db/repositories/AiJobRepository';
import { aiJobEvents } from './aiJobs/events';
import { ragSweepEnabled } from '../bard/ai/resolver';
import { scopeForCampaign } from '../bard/ai/scope';
import { waitingFor } from '../api/campaigns/ragSweep.service';
import { logger } from '../utils/logger';

const log = logger('RagSweepScheduler');

/** Hourly, on the half hour: often enough that an edit is carded within the evening. */
const SWEEP_SCHEDULE = '30 * * * *';

/** Long enough after boot that recovery and the workers have the floor first. */
const STARTUP_DELAY_MS = 3 * 60 * 1000;

/** Queues a sweep for every campaign that has cards owing and wants them written. */
export function enqueueDueSweeps(): number {
    const campaigns = db.prepare('SELECT id, name FROM campaigns ORDER BY id DESC')
        .all() as Array<{ id: number; name: string }>;

    let queued = 0;
    const passed: string[] = [];
    for (const campaign of campaigns) {
        // A campaign with no guild cannot be scoped at all, and one whose table said no is
        // left alone: the spend lands on their account, so the choice is theirs. Both reasons
        // are written down: a sweep that never runs and a sweep with nothing to do look the
        // same from the outside, and telling them apart is the difference between «in step»
        // and «switched off and nobody remembers».
        try {
            if (!ragSweepEnabled(scopeForCampaign(campaign.id))) {
                passed.push(`${campaign.id}: switched off by the table`);
                continue;
            }
        } catch {
            passed.push(`${campaign.id}: no guild, cannot say who pays`);
            continue;
        }
        if (waitingFor(campaign.id, 1).length === 0) {
            passed.push(`${campaign.id}: in step`);
            continue;
        }

        try {
            aiJobRepository.enqueue({
                campaignId: campaign.id,
                kind: 'rag-sweep',
                targetType: 'campaign',
                targetKey: String(campaign.id),
                targetLabel: campaign.name,
                // Nobody asked: it belongs to the table, not to whoever was last logged in.
                requestedBy: '',
                params: {},
            });
            queued += 1;
        } catch (error) {
            // One already queued or running for this campaign is the normal case on a busy
            // instance, and not worth a line in the log.
            if (!(error instanceof ActiveJobExistsError)) {
                log.warn(`Campaign ${campaign.id}: sweep not queued`, { reason: String(error) });
            }
        }
    }

    if (queued > 0) aiJobEvents.emitEnqueued();
    log.info(`${queued} card sweeps queued`, { passed: passed.join('; ') || 'none' });
    return queued;
}

/** Schedules the check. Called at boot, next to the janitor and the catalogue refresh. */
export function startRagSweepScheduler(): void {
    log.info(`RAG card sweep scheduled: ${SWEEP_SCHEDULE}`);

    setTimeout(() => {
        try { enqueueDueSweeps(); } catch (error) { log.error('Startup sweep check failed', error as Error); }
    }, STARTUP_DELAY_MS);

    cron.schedule(SWEEP_SCHEDULE, () => {
        try { enqueueDueSweeps(); } catch (error) { log.error('Scheduled sweep check failed', error as Error); }
    });
}
