import { aiJobRepository, type AiJobRow } from '../../db/repositories/AiJobRepository';
import { aiUsageRepository } from '../../db/repositories/AiUsageRepository';
import { campaignRepository } from '../../db/repositories/CampaignRepository';
import { scopeForCampaign } from '../../bard/ai/scope';
import {
    buildEuroCostSnapshot,
    calculateActualAiCost,
    getUsdEurRate,
    UNAVAILABLE_EXCHANGE_RATE,
} from '../aiCostTransparency';

/** What one agent run cost, as the register and the ledger record it. */
export interface AgentSpend {
    cost_usd: number | null;
    cost_eur: number | null;
    /** False when the rate is unknown — which is not the same as free. */
    pricing_available: boolean;
}

/**
 * Writes down that an agent run was paid for, against the job that bought it.
 *
 * **An agent does not log its own cost; the caller does.** A job may buy several
 * runs — a scene reads the records once and then analyses the appearance of
 * everybody nobody had described — and each of them is a row in `ai_usage_log`
 * under this job's run id, not a job of its own.
 *
 * The job is stamped with the run id first, whatever the ledger does next: from
 * that moment the register says the provider was paid, which stays true even for
 * a model whose price we do not know and therefore never log. It is also what
 * the runner reads before parking a job for a retry — a paid row is never
 * re-run.
 *
 * Extracted from `EntityProfileService` when the scene brief became the second
 * caller: two copies of the order in which money is written down is how the two
 * start to disagree.
 */
export async function recordAgentSpend(
    job: AiJobRow,
    campaignId: number,
    phase: string,
    provider: string,
    model: string,
    tokens: { input: number; output: number; cached?: number },
): Promise<AgentSpend> {
    const scope = scopeForCampaign(campaignId);
    const guildId = campaignRepository.getCampaignById(campaignId)?.guild_id ?? null;

    const actual = calculateActualAiCost(provider as never, model, {
        input: tokens.input,
        output: tokens.output,
        cached: tokens.cached ?? 0,
    }, scope);

    const exchangeRate = actual.costUsd === null ? UNAVAILABLE_EXCHANGE_RATE : await getUsdEurRate();
    const euro = actual.costUsd === null ? null : buildEuroCostSnapshot(actual.costUsd, exchangeRate);

    aiJobRepository.recordSpend(job.id, {
        usageRunId: `AIJOB:${job.id}`,
        provider,
        model,
        pricingAvailable: actual.costUsd !== null,
    });

    if (actual.costUsd !== null) {
        aiUsageRepository.logSessionUsage(
            `AIJOB:${job.id}`,
            guildId,
            campaignId,
            [{
                phase,
                provider,
                model,
                inputTokens: tokens.input,
                outputTokens: tokens.output,
                cachedInputTokens: tokens.cached ?? 0,
                costUSD: actual.costUsd,
                costEUR: euro?.costEur ?? undefined,
                usdPerEur: euro?.usdPerEur ?? undefined,
                exchangeRateSource: euro?.exchangeRateSource,
                exchangeRateDate: euro?.exchangeRateDate ?? undefined,
                exchangeRateFetchedAt: euro?.exchangeRateFetchedAt ?? undefined,
                pricingSource: actual.pricingSource,
            }],
        );
    }

    return {
        cost_usd: actual.costUsd,
        cost_eur: euro?.costEur ?? null,
        // An unknown rate is not a free one: the UI must be able to tell
        // "we do not know" from "it cost nothing".
        pricing_available: actual.costUsd !== null,
    };
}
