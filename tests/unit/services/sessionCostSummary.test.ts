import { db } from '../../../src/db';
import { aiUsageRepository } from '../../../src/db/repositories/AiUsageRepository';

// Hoisted above the imports, so the calls go through lazily: every module
// that builds a logger at load time runs before these consts exist.
const mockInfo = jest.fn();
const mockWarn = jest.fn();
jest.mock('../../../src/utils/logger', () => ({
    logger: () => ({
        info: (...args: unknown[]) => mockInfo(...args),
        warn: (...args: unknown[]) => mockWarn(...args),
        error: () => {},
        debug: () => {},
    }),
}));

import { recordSessionCostSummary } from '../../../src/services/sessionCostSummary';

const SESSION = 'test_session_cost_summary';

function row(costUSD: number) {
    return {
        phase: 'speechToText', provider: 'gemini', model: 'gemini-3.8-flash',
        inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0,
        inputPricePerMillion: 0.75, outputPricePerMillion: 3.75, cachedInputPricePerMillion: 0,
        costUSD, costEUR: costUSD / 1.1,
        usdPerEur: 1.1, exchangeRateSource: 'ECB' as const,
        exchangeRateDate: '2026-09-24', exchangeRateFetchedAt: 1_790_000_000_000,
    };
}

describe('recordSessionCostSummary', () => {
    const cleanup = () => db.prepare('DELETE FROM ai_usage_log WHERE run_id = ?').run(SESSION);
    beforeAll(() => db.prepare("INSERT OR IGNORE INTO campaigns (id, guild_id, name) VALUES (2, 'guild', 'Cost')").run());
    beforeEach(() => { cleanup(); mockInfo.mockClear(); mockWarn.mockClear(); });
    afterAll(cleanup);

    it('reports every run of a resumed session, not only the last one', () => {
        // The run that stopped on transcription holes, then the run that finished.
        aiUsageRepository.logSessionUsage(SESSION, 'guild', 2, [row(0.5149)]);
        aiUsageRepository.logSessionUsage(SESSION, 'guild', 2, [row(0.917)]);

        recordSessionCostSummary(SESSION, 'COMPLETED');

        expect(mockInfo).toHaveBeenCalledWith(expect.stringContaining('$1.4319'));
    });

    it('says the cost is unavailable rather than $0 when nothing was logged', () => {
        recordSessionCostSummary(SESSION, 'FAILED');

        expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('costo non disponibile'));
        expect(mockWarn).not.toHaveBeenCalledWith(expect.stringContaining('$0.0000'));
    });
});
