import { resolvePricing } from '../../../src/monitor/costs';
import { costUsdFor, resolvePricingFor } from '../../../src/services/pricingSource';

describe('monitor/costs', () => {
    describe('resolvePricing', () => {
        it('matches an exact model name', () => {
            const pricing = resolvePricing('claude-sonnet-5');
            expect(pricing).toEqual({ input: 3.00, output: 15.00, cachedInput: 0.30 });
        });

        it('falls back to a prefix match for unlisted model variants', () => {
            const pricing = resolvePricing('gpt-5.4-mini-2026-05-01');
            expect(pricing).toEqual({ input: 0.75, output: 4.50, cachedInput: 0.075 });
        });

        it('returns null for a completely unknown model', () => {
            expect(resolvePricing('totally-made-up-model')).toBeNull();
        });

        it('picks the more specific prefix over a shorter generic one', () => {
            // 'gpt-5' is a prefix of 'gpt-5.4', so key ordering in OPENAI_PRICING matters.
            const pricing = resolvePricing('gpt-5.4-some-future-suffix');
            expect(pricing).toEqual({ input: 2.50, output: 15.00, cachedInput: 0.25 });
        });
    });

    // `calculateCost` was removed: it answered 0 — «free» — for a model it could
    // not price, which is how real spend on a newly released model was booked as
    // nothing. These cover the replacement, which has to keep the two apart.
    describe('costing an unpriceable model', () => {
        // `cached` is a SUBSET of `input`, which is how every provider reports it. This test
        // used to assert the opposite — full rate on all 1.000.000 input tokens *plus* the
        // discount on the 500.000 cached ones — and so locked in a double charge that made a
        // cache hit read as more expensive than a miss.
        it('bills the cached share once, at the cached rate, and only the rest at full price', () => {
            const pricing = resolvePricing('claude-sonnet-5')!;
            const cost = costUsdFor(
                resolvePricingFor('anthropic', 'claude-sonnet-5'),
                { input: 1_000_000, output: 1_000_000, cached: 500_000 },
            );
            expect(cost).toBeCloseTo(0.5 * pricing.input + pricing.output + 0.5 * pricing.cachedInput, 6);
        });

        it('costs less as more of the same prompt comes from cache', () => {
            const route = resolvePricingFor('anthropic', 'claude-sonnet-5');
            const miss = costUsdFor(route, { input: 1_000_000, output: 0, cached: 0 })!;
            const half = costUsdFor(route, { input: 1_000_000, output: 0, cached: 500_000 })!;
            const hit = costUsdFor(route, { input: 1_000_000, output: 0, cached: 1_000_000 })!;
            expect(half).toBeLessThan(miss);
            expect(hit).toBeLessThan(half);
        });

        it('never bills a negative amount if a provider reports more cached than prompt tokens', () => {
            const cost = costUsdFor(
                resolvePricingFor('anthropic', 'claude-sonnet-5'),
                { input: 100, output: 0, cached: 5_000 },
            )!;
            expect(cost).toBeGreaterThan(0);
        });

        it('says null, not zero, when no rate is known', () => {
            const resolved = resolvePricingFor('openai', 'totally-made-up-model');
            expect(resolved.source).toBe('unknown');
            expect(costUsdFor(resolved, { input: 1000, output: 1000 })).toBeNull();
        });

        it('keeps a genuinely free local model distinct from an unpriced one', () => {
            const local = resolvePricingFor('ollama', 'whatever-runs-here');
            expect(local.source).toBe('free');
            expect(costUsdFor(local, { input: 1000, output: 1000 })).toBe(0);
        });

        it('treats omitted cached tokens as zero', () => {
            const pricing = resolvePricing('gpt-4o-mini')!;
            const cost = costUsdFor(
                resolvePricingFor('openai', 'gpt-4o-mini'),
                { input: 1_000_000, output: 1_000_000 },
            );
            expect(cost).toBeCloseTo(pricing.input + pricing.output, 6);
        });
    });
});
