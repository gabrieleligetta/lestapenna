import { logger } from '../utils/logger';
import { aiUsageRepository } from '../db/repositories/AiUsageRepository';

const log = logger('SessionCost');

/**
 * Records the final cost of a session.
 *
 * It replaces the old `completeSessionBilling`/`failAndRefundSessionBilling`:
 * there is nothing left to charge or refund, but the total is still a product
 * fact — it is what the session cost the user **on their own provider
 * account**, so it appears in the logs next to the session id.
 *
 * Read from `ai_usage_log`, never from the monitor's in-memory totals. Those
 * restart with every run, so a session that stopped and was resumed reported
 * only its last run: the 2026-09-24 session logged «completata — $0.917» against
 * $1.43 in the ledger, the $0.51 transcription left out. No rows is «not
 * available», not $0: a model with no published price writes nothing.
 */
export function recordSessionCostSummary(
    sessionId: string,
    outcome: 'COMPLETED' | 'FAILED',
): void {
    const { costUsd, costEur } = aiUsageRepository.getRunCost(sessionId);
    const cost = costUsd === null
        ? 'costo non disponibile'
        : `$${costUsd.toFixed(4)}${costEur === null ? '' : ` (≈ €${costEur.toFixed(4)})`}`;

    if (outcome === 'COMPLETED') {
        log.info(`Sessione ${sessionId} completata — ${cost}`);
    } else {
        log.warn(`Sessione ${sessionId} interrotta — ${cost} già speso sul provider dell'utente`);
    }
}
