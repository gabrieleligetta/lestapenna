import type { SessionMetrics } from '../../../src/monitor';
import { renderCostAnalysisRows, type SessionLedgerCost } from '../../../src/reporter/costReport';

function ledger(costEUR: number | null = 0.01): SessionLedgerCost {
    return {
        total: { costUsd: 0.011, costEur: costEUR },
        phases: [{
            phase: 'analyst', cost_usd: 0.011, cost_eur: costEUR,
            input_tokens: 1_000, output_tokens: 100, cached_input_tokens: 0,
            requests: 1, providers: 'openai', models: 'gpt-5.4-mini',
        }],
    };
}

function metricsWithCosts(): SessionMetrics {
    return {
        sessionId: 'cost-report-test',
        startTime: 1,
        totalFiles: 0,
        totalAudioDurationSec: 0,
        transcriptionTimeMs: 0,
        summarizationTimeMs: 0,
        totalTokensUsed: 0,
        errors: [],
        resourceUsage: { cpuSamples: [], ramSamplesMB: [] },
        costMetrics: {
            totalCostUSD: 0.011,
            totalCostEUR: 0.01,
            usdPerEur: 1.1,
            exchangeRateSource: 'ECB',
            exchangeRateDate: '2026-07-27',
            exchangeRateFetchedAt: 1_775_000_000_000,
            byProvider: {
                openai: 0.011,
                gemini: 0,
                ollama: 0,
                anthropic: 0,
            },
            breakdown: [{
                phase: 'analyst',
                provider: 'openai',
                model: 'gpt-5.4-mini',
                inputTokens: 1_000,
                outputTokens: 100,
                costUSD: 0.011,
                costEUR: 0.01,
            }],
        },
    };
}

describe('reporter EUR cost section', () => {
    it('shows EUR as primary amount, USD as reference and the frozen ECB rate', () => {
        const html = renderCostAnalysisRows(metricsWithCosts(), ledger());

        expect(html).toContain('€0.0100 EUR');
        expect(html).toContain('$0.0110 USD');
        expect(html).toContain('1 EUR = 1.1000 USD');
        expect(html).toContain('2026-07-27');
        expect(html).toContain('Data Analyst (Extraction)');
    });

    it('does not invent an EUR amount when conversion is unavailable', () => {
        const metrics = metricsWithCosts();
        metrics.costMetrics!.totalCostEUR = null;
        metrics.costMetrics!.usdPerEur = null;
        metrics.costMetrics!.exchangeRateSource = 'UNAVAILABLE';
        metrics.costMetrics!.exchangeRateDate = null;
        metrics.costMetrics!.breakdown[0].costEUR = null;

        const html = renderCostAnalysisRows(metrics, ledger(null));
        expect(html).toContain('Conversione EUR non disponibile');
        expect(html).toContain('$0.0110 USD');
        expect(html).not.toContain('€0.0100 EUR');
    });

    it('takes the total from the ledger, not from the last run in memory', () => {
        // The monitor saw only the resumed run; the ledger holds both.
        const metrics = metricsWithCosts();
        const both: SessionLedgerCost = { ...ledger(), total: { costUsd: 1.4319, costEur: 1.2597 } };

        const html = renderCostAnalysisRows(metrics, both);
        expect(html).toContain('€1.2597 EUR');
        expect(html).toContain('$1.4319 USD');
    });

    it('says the cost is unavailable when the ledger has no rows', () => {
        const html = renderCostAnalysisRows(metricsWithCosts(), { total: { costUsd: null, costEur: null }, phases: [] });
        expect(html).toContain('Costo non disponibile');
        expect(html).toContain('Nessun dato disponibile');
    });
});
