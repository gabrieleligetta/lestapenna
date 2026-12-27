/**
 * Where the price comes from, and when there is none.
 *
 * Until yesterday «free», «included in the subscription» and «we do not know» were
 * the same figure: zero. The third case is the one that matters — a user who is
 * paying and reads that they are not. Every case here defends that distinction.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { tenantAiSettingsRepository } from '../../../src/db/repositories/TenantAiSettingsRepository';
import {
    costUsdFor,
    hasKnownPrice,
    imageCostUsdFor,
    resolvePricingFor,
} from '../../../src/services/pricingSource';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { sessionRepository } from '../../../src/db/repositories/SessionRepository';
import { monitor } from '../../../src/monitor';
import { calculateActualAiCost } from '../../../src/services/aiCostTransparency';

const GUILD = 'gilda-prezzi';

beforeEach(() => wipeDatabase());

describe('where the price comes from', () => {
    it('a catalogue model comes from the catalogue', () => {
        const resolved = resolvePricingFor('openai', 'gpt-5.6-terra');
        expect(resolved.source).toBe('builtin');
        expect(resolved.pricing?.input).toBeGreaterThan(0);
    });

    it('Ollama locale è gratis davvero, e zero è la verità', () => {
        const resolved = resolvePricingFor('ollama', 'qwen3:14b');
        expect(resolved.source).toBe('free');
        expect(costUsdFor(resolved, { input: 1_000_000, output: 500_000 })).toBe(0);
    });

    it('un modello :cloud sul nodo del tavolo resta a costo zero per noi', () => {
        // It reaches Ollama's own cloud on a flat monthly plan, so it is not the
        // table's GPU — but it is not measured per token either, and a figure
        // derived from tokens would match no line on their bill. Zero here, and
        // the token counts stay true. The plan is theirs, not ours to apportion.
        const resolved = resolvePricingFor('ollama', 'glm-5.3-flash:cloud');
        expect(resolved.source).toBe('free');
        expect(costUsdFor(resolved, { input: 1_000_000, output: 500_000 })).toBe(0);
    });

    it('a model we do not know does NOT cost zero', () => {
        // It is the lie this module exists to prevent: answering «free»
        // to «I do not know» while the user is paying.
        const resolved = resolvePricingFor('openai', 'gpt-uscito-domani');
        expect(resolved.source).toBe('unknown');
        expect(costUsdFor(resolved, { input: 1_000_000, output: 500_000 })).toBeNull();
    });

    it('tells a figure apart from an absence', () => {
        expect(hasKnownPrice('builtin')).toBe(true);
        expect(hasKnownPrice('free')).toBe(true);
        expect(hasKnownPrice('subscription')).toBe(false);
        expect(hasKnownPrice('unknown')).toBe(false);
    });
});

describe('rates declared by the table', () => {
    it('they win even over a model we do know', () => {
        // Anyone with an enterprise discount or using the Batch API really does pay something else:
        // imposing our price list on them would be a lie about their own invoice.
        tenantAiSettingsRepository.put('guild', GUILD, {
            pricingOverrides: [{ model: 'gpt-5.6-terra', inputPerMillion: 0.5, outputPerMillion: 3 }],
        });

        const resolved = resolvePricingFor('openai', 'gpt-5.6-terra', { guildId: GUILD });
        expect(resolved.source).toBe('tenant_override');
        expect(resolved.pricing?.input).toBe(0.5);
    });

    it('they give a price to a model that was not in the table', () => {
        tenantAiSettingsRepository.put('guild', GUILD, {
            pricingOverrides: [{ model: 'un-modello-mio', inputPerMillion: 1, outputPerMillion: 2 }],
        });

        const resolved = resolvePricingFor('openai', 'un-modello-mio', { guildId: GUILD });
        expect(resolved.source).toBe('tenant_override');
        expect(costUsdFor(resolved, { input: 1_000_000, output: 1_000_000 })).toBe(3);
    });

    it('they accept a prefix, and an exact match is more specific', () => {
        tenantAiSettingsRepository.put('guild', GUILD, {
            pricingOverrides: [
                { model: 'gpt-5*', inputPerMillion: 10, outputPerMillion: 10 },
                { model: 'gpt-5.6-luna', inputPerMillion: 1, outputPerMillion: 1 },
            ],
        });

        expect(resolvePricingFor('openai', 'gpt-5.6-sol', { guildId: GUILD }).pricing?.input).toBe(10);
        expect(resolvePricingFor('openai', 'gpt-5.6-luna', { guildId: GUILD }).pricing?.input).toBe(1);
    });

    it('they apply only to the guild that declared them', () => {
        tenantAiSettingsRepository.put('guild', GUILD, {
            pricingOverrides: [{ model: 'gpt-5.6-terra', inputPerMillion: 0.5, outputPerMillion: 3 }],
        });

        expect(resolvePricingFor('openai', 'gpt-5.6-terra', { guildId: 'altra-gilda' }).source)
            .toBe('builtin');
    });
});

describe('the final figure for one call', () => {
    it('does not declare zero when it does not know the rate', () => {
        const cost = calculateActualAiCost('openai', 'gpt-mai-visto', { input: 1000, output: 500 });

        expect(cost.pricingSource).toBe('unknown');
        expect(cost.costUsd).toBeNull();
        expect(cost.pricingAvailable).toBe(false);
    });

    it('on the table\'s own hardware it declares zero, and says so', () => {
        const cost = calculateActualAiCost('ollama', 'qwen3:14b', { input: 1000, output: 500 });

        expect(cost.pricingSource).toBe('free');
        expect(cost.costUsd).toBe(0);
        expect(cost.billable).toBe(false);
    });

    it('un modello :cloud sul nodo non è fatturabile', () => {
        const cost = calculateActualAiCost('ollama', 'glm-5.3-flash:cloud', { input: 1000, output: 500 });

        expect(cost.pricingSource).toBe('free');
        expect(cost.billable).toBe(false);
        expect(cost.costUsd).toBe(0);
    });

    it('honours the table\'s rates in the final figure, not just the estimate', () => {
        tenantAiSettingsRepository.put('guild', GUILD, {
            pricingOverrides: [{ model: 'gpt-5.6-terra', inputPerMillion: 1, outputPerMillion: 0 }],
        });

        const cost = calculateActualAiCost(
            'openai', 'gpt-5.6-terra', { input: 1_000_000, output: 0 }, { guildId: GUILD },
        );
        expect(cost.costUsd).toBe(1);
        expect(cost.pricingSource).toBe('tenant_override');
    });
});

/**
 * Images are billed per picture, a third unit next to per-token and per-minute.
 *
 * They are also the most expensive single click in the product, which is why
 * "we do not know" must survive all the way here: rounding an unknown down to
 * zero is worst exactly where the number is biggest.
 */
describe('what one generated picture costs', () => {
    it('prices a known image model per picture, not per token', () => {
        const resolved = resolvePricingFor('gemini', 'imagen-4.0-generate-001');
        expect(imageCostUsdFor(resolved, 'imagen-4.0-generate-001', 1)).toBeCloseTo(0.04, 4);
    });

    it('multiplies by the number of pictures', () => {
        const resolved = resolvePricingFor('openai', 'gpt-image-1-mini');
        expect(imageCostUsdFor(resolved, 'gpt-image-1-mini', 3)).toBeCloseTo(0.024, 4);
    });

    it('answers null, not zero, for a model whose rate we do not know', () => {
        const resolved = resolvePricingFor('openai', 'some-brand-new-image-model');
        expect(imageCostUsdFor(resolved, 'some-brand-new-image-model', 1)).toBeNull();
    });

    it('lets the table declare a per-picture rate, which wins over ours', () => {
        // Without this the escape hatch never reached image models at all: the
        // two per-token fields describe a unit they do not consume.
        tenantAiSettingsRepository.put('guild', GUILD, {
            pricingOverrides: [{
                model: 'imagen-4.0-generate-001',
                inputPerMillion: 0,
                outputPerMillion: 0,
                perImageUsd: 0.01,
            }],
        });

        const resolved = resolvePricingFor(
            'gemini', 'imagen-4.0-generate-001', { guildId: GUILD },
        );
        expect(resolved.source).toBe('tenant_override');
        expect(imageCostUsdFor(resolved, 'imagen-4.0-generate-001', 2)).toBeCloseTo(0.02, 4);
    });

    it('turns an unknown rate into a known one when the table declares it', () => {
        tenantAiSettingsRepository.put('guild', GUILD, {
            pricingOverrides: [{
                model: 'some-brand-new-image-model',
                inputPerMillion: 0,
                outputPerMillion: 0,
                perImageUsd: 0.07,
            }],
        });

        const resolved = resolvePricingFor(
            'openai', 'some-brand-new-image-model', { guildId: GUILD },
        );
        expect(imageCostUsdFor(resolved, 'some-brand-new-image-model', 1)).toBeCloseTo(0.07, 4);
    });
});

describe('what a service tier does to the bill', () => {
    it('prices capacity, not only tokens', () => {
        // The catalogue holds one rate per model, the standard one. Google sells
        // the same tokens at half that on flex and at 1.8x on priority, so a run
        // priced without its tier is wrong by up to 80% — on the table's own
        // provider account, which is where it will be noticed and not here.
        const resolved = resolvePricingFor('gemini', 'gemini-3.1-flash-lite');
        const usage = { input: 1_000_000, output: 1_000_000 };
        const standard = costUsdFor(resolved, usage)!;

        expect(costUsdFor(resolved, usage, 'standard')).toBeCloseTo(standard, 6);
        expect(costUsdFor(resolved, usage, 'flex')).toBeCloseTo(standard * 0.5, 6);
        expect(costUsdFor(resolved, usage, 'batch')).toBeCloseTo(standard * 0.5, 6);
        expect(costUsdFor(resolved, usage, 'priority')).toBeCloseTo(standard * 1.8, 6);
    });

    it('a tier we do not know the rate of has no price, and does not borrow the standard one', () => {
        // The same distinction the rest of this file defends, one level up: an
        // unrecognised tier is «we do not know», and answering with the standard
        // figure would state a number nothing supports.
        const resolved = resolvePricingFor('gemini', 'gemini-3.1-flash-lite');
        const usage = { input: 1000, output: 1000 };
        expect(costUsdFor(resolved, usage, 'deferred' as never)).toBeNull();
        expect(imageCostUsdFor(resolved, 'gemini-3.1-flash-lite-image', 1, 'deferred' as never)).toBeNull();
    });

    it('reaches the bill without anybody passing it', () => {
        // The bug this guards: the tier was an argument, and not one of the ten call
        // sites passed it. Every row in the ledger and every estimate stated the
        // standard rate for requests already going out at half it — silently, on the
        // table's own provider account. So the tier travels on the resolved price,
        // where nobody has to remember it.
        tenantAiSettingsRepository.put('guild', GUILD, {
            features: { geminiTransport: 'interactions', serviceTier: 'flex' },
        });

        const usage = { input: 1_000_000, output: 1_000_000 };
        const standard = costUsdFor(resolvePricingFor('gemini', 'gemini-3.1-flash-lite'), usage)!;
        const flex = resolvePricingFor('gemini', 'gemini-3.1-flash-lite', { guildId: GUILD });

        expect(flex.tier).toBe('flex');
        expect(costUsdFor(flex, usage)).toBeCloseTo(standard * 0.5, 6);
    });

    it('does not follow a table onto the old transport, which cannot carry the field', () => {
        // `chats` rejects `service_tier` outright, so a request there really does run
        // at the standard rate whatever the table picked. Pricing its own choice back
        // at it would be reporting the setting instead of the invoice.
        tenantAiSettingsRepository.put('guild', GUILD, {
            features: { geminiTransport: 'chats', serviceTier: 'priority' },
        });

        expect(resolvePricingFor('gemini', 'gemini-3.1-flash-lite', { guildId: GUILD }).tier)
            .toBeUndefined();
    });

    it('never prices a tier the request path would refuse', () => {
        // `batch` is in the price table so it can be answered for, and out of the
        // selectable list so nobody can pick it. The API filters what a user sends;
        // nothing filters ai.config.json or a row written before that filter existed,
        // and an unselectable tier read back reaches the wire, which 400s.
        tenantAiSettingsRepository.put('guild', GUILD, {
            features: { geminiTransport: 'interactions', serviceTier: 'batch' as never },
        });

        expect(resolvePricingFor('gemini', 'gemini-3.1-flash-lite', { guildId: GUILD }).tier)
            .toBe('standard');
    });

    it('never discounts what does not travel on the Interactions transport', () => {
        // The setting is the table's, the field is Google's: OpenAI, Anthropic and the
        // embeddings endpoint never see it, and their invoices do not move.
        tenantAiSettingsRepository.put('guild', GUILD, {
            features: { geminiTransport: 'interactions', serviceTier: 'flex' },
        });

        expect(resolvePricingFor('openai', 'gpt-4o-mini', { guildId: GUILD }).tier).toBeUndefined();
        expect(resolvePricingFor('gemini', 'gemini-embedding-001', { guildId: GUILD }).tier).toBeUndefined();
        expect(resolvePricingFor('gemini', 'gemini-3.1-flash-lite', { guildId: GUILD }).tier).toBe('flex');
    });

    it('does not discount a batch twice', () => {
        // The Batch API is half price whatever tier the table's live requests go out on.
        tenantAiSettingsRepository.put('guild', GUILD, {
            features: { geminiTransport: 'interactions', serviceTier: 'flex' },
        });
        sessionRepository.createSession('s-batch', GUILD, campaignRepository.createCampaign(GUILD, 'Batch'));
        monitor.startSession('s-batch');
        monitor.logAIRequestWithCost('speechToText', 'gemini', 'gemini-3.1-flash-lite', 1_000_000, 0, 0, 0, false, 0.5);

        const standard = costUsdFor(resolvePricingFor('gemini', 'gemini-3.1-flash-lite'), { input: 1_000_000, output: 0 })!;
        const [row] = monitor.snapshotSession('s-batch')!.costMetrics!.breakdown;
        expect(row.costUSD).toBeCloseTo(standard * 0.5, 6);
    });

    it('leaves a rate the table declared for itself alone', () => {
        // A declared rate is what they pay, tier included. Multiplying it here would
        // bill their capacity choice twice.
        tenantAiSettingsRepository.put('guild', GUILD, {
            features: { geminiTransport: 'interactions', serviceTier: 'priority' },
            pricingOverrides: [{ model: 'gemini-3.1-flash-lite', inputPerMillion: 1, outputPerMillion: 2 }],
        });

        const resolved = resolvePricingFor('gemini', 'gemini-3.1-flash-lite', { guildId: GUILD });
        expect(resolved.source).toBe('tenant_override');
        expect(costUsdFor(resolved, { input: 1_000_000, output: 1_000_000 })).toBeCloseTo(3, 6);
    });

    it('leaves every caller that names no tier exactly where it was', () => {
        // The parameter is optional so the twenty existing call sites keep their
        // meaning: no tier named is not «unknown», it is the tier every request
        // has always run on.
        const resolved = resolvePricingFor('gemini', 'gemini-3.1-flash-lite');
        const usage = { input: 12_345, output: 6_789, cached: 2_000 };
        expect(costUsdFor(resolved, usage)).toBe(costUsdFor(resolved, usage, 'standard'));
    });
});
