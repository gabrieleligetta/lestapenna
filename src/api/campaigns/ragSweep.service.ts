/**
 * Writes the RAG cards a campaign's memory still owes.
 *
 * `rag_sync_needed` is raised by every write to an entity and, for years, lowered by exactly
 * one thing: the end of a session ingestion. An entity edited outside one kept the flag for
 * good — measured on production, 51 waiting, of which 42 world events that had never been
 * carded at all. The retired `$sync` command used to do this by hand and was
 * never reimplemented on the web, so «somebody will run it» had stopped being true.
 *
 * It is a job like every other paid one rather than a quiet background loop, and that is the
 * point: it spends on the table's own provider account, so it belongs in the register where
 * every other spend is already visible — same cost line, same retries, same cancel. The only
 * difference is who asks for it, which is nobody: `ragSweepScheduler` enqueues it when a
 * campaign has entities waiting.
 *
 * **It never asks a model to write anything.** Each card is composed from the description
 * already stored, so what it spends is one embedding per waiting entity. That distinction is
 * not academic: the pass that does regenerate prose once shortened a place's description from
 * 203 characters to 37 and deleted its card as a consequence.
 */

import { Injectable } from '@nestjs/common';
import { db } from '../../db/client';
import type { AiJobRow } from '../../db/repositories/AiJobRepository';
import { AiJobFailure, type AiJobHandler, type AiJobOutcome } from '../../services/aiJobs/types';
import { ENTITY_GRAPH, GRAPH_FAMILIES, columnExists, type GraphFamily } from '../../services/entityGraph';
import { logger } from '../../utils/logger';

const log = logger('RagSweep');

/**
 * How many cards one job will write.
 *
 * A ceiling rather than a batch size: the backlog of an instance that has never swept could
 * be thousands, and turning that into one burst of embedding calls is how a maintenance task
 * becomes an outage. What is left is picked up by the next pass an hour later.
 */
export const MAX_PER_SWEEP = 50;

/** Entities of this campaign still waiting for a card, by family. */
export function waitingFor(campaignId: number, limit = MAX_PER_SWEEP): Array<{
    family: GraphFamily;
    row: Record<string, unknown>;
}> {
    const waiting: Array<{ family: GraphFamily; row: Record<string, unknown> }> = [];

    for (const family of GRAPH_FAMILIES as GraphFamily[]) {
        if (waiting.length >= limit) break;
        const graph = ENTITY_GRAPH[family];
        if (!graph.rebuildCard || !columnExists(graph.table, 'rag_sync_needed')) continue;

        const columns = ['id', ...graph.nameColumns].join(', ');
        const rows = db.prepare(
            `SELECT ${columns} FROM ${graph.table} WHERE campaign_id = ? AND rag_sync_needed = 1 LIMIT ?`,
        ).all(campaignId, limit - waiting.length) as Array<Record<string, unknown>>;

        for (const row of rows) waiting.push({ family, row });
    }
    return waiting;
}

export interface RagSweepSummary {
    written: number;
    /** Entities with nothing worth indexing yet: not a failure, and not retried forever. */
    empty: number;
    failed: number;
}

@Injectable()
export class RagSweepService implements AiJobHandler {
    /**
     * Re-running costs nothing that was already paid.
     *
     * A card written on the previous attempt lowered its own dirty flag, so the retry does
     * not find it again: the work is skipped rather than repeated, which is what this flag
     * is a claim about.
     */
    readonly retryOnTransient = true;

    async run(job: AiJobRow): Promise<AiJobOutcome> {
        const summary: RagSweepSummary = { written: 0, empty: 0, failed: 0 };
        const waiting = waitingFor(job.campaign_id);

        if (waiting.length === 0) {
            log.info(`Campaign ${job.campaign_id}: nothing is waiting for a card.`);
            return { status: 'succeeded', summary };
        }

        // Named before the work, not counted after it: this is the list the hourly pass is
        // about to spend the table's money on, and a summary of «50 written» does not say
        // which fifty, nor let anybody notice the same entity coming back every hour.
        log.info(`Campaign ${job.campaign_id}: ${waiting.length} waiting`, {
            entities: waiting.map(({ family, row }) =>
                `${family}:${ENTITY_GRAPH[family].nameColumns.map(c => row[c]).join('|') || `#${row.id}`}`).join(', '),
        });

        for (const { family, row } of waiting) {
            const subject = ENTITY_GRAPH[family].nameColumns.map(c => row[c]).join(' | ') || `#${row.id}`;
            try {
                // The runner already holds the campaign's AI scope: the table's own keys pay.
                const written = await ENTITY_GRAPH[family].rebuildCard!(job.campaign_id, row as never);
                if (written) {
                    summary.written += 1;
                } else {
                    summary.empty += 1;
                    // Two very different things land here, and the log has to separate them:
                    // an entity with nothing worth indexing keeps its flag on purpose and will
                    // be read again for free every hour, and a card the provider refused keeps
                    // it because it is genuinely still owed. `ingest` names the second.
                    log.info(`${family} ${subject}: no card written, still flagged`, { campaignId: job.campaign_id });
                }
            } catch (error) {
                summary.failed += 1;
                log.warn(`${family} ${subject}: card not written`, { campaignId: job.campaign_id, reason: String(error) });
            }
        }

        // Every single one failed and none succeeded: that is a provider being unreachable,
        // not fifty separate accidents, and the runner should park it rather than call it done.
        if (summary.written === 0 && summary.failed === waiting.length) {
            throw new AiJobFailure('provider', 'No card could be written: the embedding provider did not answer.');
        }

        log.info(`Campaign ${job.campaign_id}: ${summary.written} cards written, ${summary.empty} empty, ${summary.failed} failed.`);
        return { status: 'succeeded', summary };
    }
}
