import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import {
    ActiveJobExistsError,
    aiJobRepository,
    type AiJobRow,
} from '../../db/repositories/AiJobRepository';
import { campaignRepository } from '../../db/repositories/CampaignRepository';
import { aiJobEvents } from '../../services/aiJobs/events';
import { AiJobFailure, type AiJobHandler, type AiJobOutcome } from '../../services/aiJobs/types';
import { announceAiJob } from '../campaigns/aiJobs.service';
import { EMBEDDING_MODELS, confirmEmbeddingChoice } from '../../bard/ai/embeddings';
import { invalidateTenant } from '../../bard/ai/resolver';
import { reindexCampaign, type ReindexProgress } from '../../bard/rag/reindex';
import { LocalEmbeddingInstallError } from '../../bard/ai/embeddingRuntime';
import { logger } from '../../utils/logger';

const log = logger('EmbeddingReindex');

/** Campaign-wide work has no entity to point at, so it points at the campaign. */
const CAMPAIGN_TARGET = { targetType: 'campaign' as const, targetKey: 'embedding' };

export interface ReindexJobParams {
    model: string;
    guildId: string;
    /** How far the pass has got, rewritten as it goes so a reload can show it. */
    progress?: ReindexProgress;
}

/**
 * Moving a campaign's memory onto another embedding model, as a job.
 *
 * It used to happen inside the HTTP request that asked for it, which meant the
 * only record of a pass in flight was the tab it was started from: a reload said
 * nothing, a second click started a second pass, and a failure halfway left a
 * campaign split between two vector spaces with nobody to tell. None of that was
 * visible from the outside, because from the outside "running" and "finished"
 * look the same — the pin is written *before* the work, so the campaign already
 * names the new model while every fragment is still on the old one.
 *
 * The register answers all of it: one live job per campaign is enforced by the
 * unique index, the progress is on the row, a provider that was not there parks
 * the job instead of failing it, and the bell and the dock already show any kind
 * of job without knowing what this one is.
 */
@Injectable()
export class EmbeddingReindexService implements AiJobHandler {
    /**
     * Re-embedding buys nothing twice: each batch is written as it is computed,
     * and the next pass only asks for the fragments not already on the model.
     */
    readonly retryOnTransient = true;
    readonly rerunsWithoutRepaying = true;

    /** The pass in flight for this campaign, if there is one. */
    activeFor(campaignId: number): AiJobRow | null {
        return aiJobRepository.activeFor(campaignId, 'embedding-reindex', 'campaign', CAMPAIGN_TARGET.targetKey);
    }

    enqueue(guildId: string, campaignId: number, model: string, requestedBy: string): AiJobRow {
        if (!EMBEDDING_MODELS[model]) throw new BadRequestException(`Unknown embedding model: ${model}`);
        try {
            const job = aiJobRepository.enqueue({
                campaignId,
                kind: 'embedding-reindex',
                ...CAMPAIGN_TARGET,
                targetLabel: campaignRepository.getCampaignById(campaignId)?.name ?? null,
                requestedBy,
                params: { model, guildId } satisfies ReindexJobParams,
            });
            aiJobEvents.emitEnqueued();
            return job;
        } catch (error) {
            if (error instanceof ActiveJobExistsError) {
                throw new ConflictException('This campaign is already being reindexed');
            }
            throw error;
        }
    }

    async run(job: AiJobRow): Promise<AiJobOutcome> {
        const params = JSON.parse(job.params_json) as ReindexJobParams;
        const model = EMBEDDING_MODELS[params.model];
        if (!model) throw new AiJobFailure('not_configured', `Unknown embedding model: ${params.model}`);

        try {
            const result = await reindexCampaign(job.campaign_id, params.model, progress => {
                // The row is the only thing a reload can read, so the count goes
                // on it rather than being streamed and forgotten.
                aiJobRepository.rememberParams(job.id, { ...params, progress });
                announceAiJob(job.id);
            });

            // The choice is only the table's once the memory is actually there.
            confirmEmbeddingChoice(job.campaign_id, job.requested_by);
            invalidateTenant(params.guildId);
            log.info(`Campaign ${job.campaign_id} reindexed onto ${result.model}`, {
                reindexed: result.reindexed, failed: result.failed,
            });
            return { status: 'succeeded', summary: result };
        } catch (error) {
            // The table's own computer being unreachable, or unable to install
            // the model, is a machine to switch on — not a failed reindex.
            if (error instanceof LocalEmbeddingInstallError) {
                throw new AiJobFailure('not_configured', error.message);
            }
            throw error;
        }
    }
}
