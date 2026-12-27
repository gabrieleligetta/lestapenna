import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CampaignAiAdvanced } from './CampaignAiAdvanced';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, server } from '../test/server';
import type { AiModelOption, AiPhaseConfig, AiPhaseOverride, ProviderModels } from '../api/types';

function option(overrides: Partial<AiModelOption> & { id: string }): AiModelOption {
    return {
        label: null,
        recommended: false,
        input_per_million: null,
        output_per_million: null,
        per_minute_usd: null,
        per_image_usd: null,
        context_tokens: null,
        runs_on_your_hardware: false,
        included_in_subscription: false,
        size_on_disk_mb: null,
        ...overrides,
    };
}

const MODELS: ProviderModels = {
    provider: 'gemini',
    quality: [
        option({ id: 'gemini-3-pro-preview', recommended: true, input_per_million: 2.5, output_per_million: 15 }),
        option({ id: 'gemini-2.5-pro', input_per_million: 5, output_per_million: 30 }),
    ],
    fast: [option({ id: 'gemini-2.5-flash-lite', input_per_million: 0.2, output_per_million: 1.25 })],
    transcription: [],
    image: [],
    refreshed_at: 1_780_000_000_000,
    source: 'catalog' as const,
};

const EFFECTIVE: AiPhaseConfig[] = [
    { phase: 'analyst', provider: 'gemini', model: 'gemini-3.7-flash', tier: 'quality', reasoning_effort: null, temperature: null, context_tokens: null },
    { phase: 'summary', provider: 'gemini', model: 'gemini-3.1-pro-preview', tier: 'quality', reasoning_effort: null, temperature: null, context_tokens: null },
    { phase: 'narrativeFilter', provider: 'gemini', model: 'gemini-3-flash-preview', tier: 'fast', reasoning_effort: null, temperature: null, context_tokens: null },
    { phase: 'image', provider: 'gemini', model: 'gemini-3-pro-image', tier: null, reasoning_effort: null, temperature: null, context_tokens: null },
    // The server sends it, because the effective config includes it. This
    // section must still refuse to offer it as an override.
    { phase: 'embedding', provider: 'gemini', model: 'gemini-embedding-001', tier: null, reasoning_effort: null, temperature: null, context_tokens: null },
];

function estimate(body: Record<string, unknown>) {
    return http.get('/api/v1/campaigns/1/ai-settings/phase-estimate', () => HttpResponse.json({
        phase: 'summary',
        provider: 'gemini',
        model: 'gemini-3-pro-preview',
        audio_minutes: 240,
        input_tokens: 384_000,
        output_tokens: 144_000,
        cost_usd: 3.12,
        cost_eur: 2.86,
        pricing_source: 'builtin',
        calibrated: false,
        runs_on_your_hardware: false,
        ...body,
    }));
}

function renderAdvanced(
    readOnly = false,
    overrides: AiPhaseOverride[] = [],
    cache: { explicitCache: boolean; explicitCacheSupported: boolean } = {
        explicitCache: false,
        explicitCacheSupported: false,
    },
) {
    return renderWithProviders(
        <CampaignAiAdvanced
            campaignId="1"
            guildId="g1"
            effective={EFFECTIVE}
            overrides={overrides}
            explicitCache={cache.explicitCache}
            explicitCacheSupported={cache.explicitCacheSupported}
            readOnly={readOnly}
        >
            <p>The pipeline of the summary</p>
        </CampaignAiAdvanced>,
    );
}

/** Opening the collapsed section is the precondition of every case here. */
async function open(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByText('Advanced settings'));
}

/**
 * The model table, which is the second of the two tabs.
 *
 * The section is two errands with a save button each — how the chronicle is
 * written, and which model writes each phase — so the rows are no longer the
 * first thing under the fold.
 */
async function openModels(user: ReturnType<typeof userEvent.setup>) {
    await open(user);
    await user.click(await screen.findByRole('tab', { name: 'Which model' }));
}

describe('CampaignAiAdvanced', () => {
    beforeAll(() => server.listen({ onUnhandledRequest: 'bypass' }));
    afterEach(() => server.resetHandlers());
    afterAll(() => server.close());

    /**
     * The thinking level is offered where it is actually a choice.
     *
     * On the table's own node it is paid in minutes of their hardware — 688
     * tokens on a turn against 18.332, measured — and on a cloud provider it is
     * a cost decision the pipeline makes, so a control there would promise
     * authority over somebody else's bill.
     */
    it('offers the thinking level on a local phase and on no other', async () => {
        const user = userEvent.setup();
        server.use(jsonGet('/guilds/g1/ai-settings/models', {
            ...MODELS,
            provider: 'ollama',
            quality: [option({ id: 'qwen36-moe-q4kxl:latest', runs_on_your_hardware: true })],
        }));
        renderAdvanced(false, [
            { phase: 'analyst', provider: 'ollama', model: 'qwen36-moe-q4kxl:latest' },
            { phase: 'summary', provider: 'gemini', model: 'gemini-3-pro-preview' },
        ]);
        await openModels(user);

        const levels = screen.getAllByLabelText('Thinking');
        expect(levels).toHaveLength(1);
        expect(levels[0]).toHaveValue('medium');
        expect(screen.getByLabelText('Temperature')).toHaveValue(0.5);
        expect(screen.getByLabelText('Context tokens')).toHaveValue(262144);
    });

    it('saves the level beside the model it belongs to', async () => {
        const user = userEvent.setup();
        let sent: { overrides: AiPhaseOverride[] } | null = null;
        server.use(
            jsonGet('/guilds/g1/ai-settings/models', {
                ...MODELS,
                provider: 'ollama',
                quality: [option({ id: 'qwen36-moe-q4kxl:latest', runs_on_your_hardware: true })],
            }),
            http.put('/api/v1/campaigns/1/ai-settings/phases', async ({ request }) => {
                sent = await request.json() as { overrides: AiPhaseOverride[] };
                return HttpResponse.json(sent.overrides);
            }),
        );
        renderAdvanced(false, [{ phase: 'analyst', provider: 'ollama', model: 'qwen36-moe-q4kxl:latest' }]);
        await openModels(user);

        await user.selectOptions(screen.getByLabelText('Thinking'), 'medium');
        await user.click(screen.getByRole('button', { name: 'Save' }));

        await waitFor(() => expect(sent).not.toBeNull());
        expect(sent!.overrides).toEqual([
            {
                phase: 'analyst', provider: 'ollama', model: 'qwen36-moe-q4kxl:latest',
                reasoning_effort: 'medium', temperature: 0.5, context_tokens: 262144,
            },
        ]);
    });

    it('keeps the pipeline itself behind the same fold', async () => {
        // Linear or agentic, the tool interface, the cached transcript, which
        // Google API and how fast it answers: five decisions with real prices,
        // each with a default that suits a table that never opens this. They
        // used to be the first thing a master met on the page.
        const user = userEvent.setup();
        server.use(jsonGet('/guilds/g1/ai-settings/models', MODELS));
        renderAdvanced();

        expect(screen.queryByText('The pipeline of the summary')).not.toBeInTheDocument();
        await open(user);
        expect(await screen.findByText('The pipeline of the summary')).toBeInTheDocument();
    });

    /**
     * Two errands, two tabs, and each tab keeps its own save button next to what
     * it saves. Stacked they were one column of nine things with two save
     * buttons in it, and the second was a screen away from anything it saved.
     */
    it('splits how the chronicle is written from which model writes it', async () => {
        const user = userEvent.setup();
        server.use(jsonGet('/guilds/g1/ai-settings/models', MODELS));
        renderAdvanced();
        await open(user);

        // The flow opens first, and the model rows are not in it.
        expect(await screen.findByText('The pipeline of the summary')).toBeInTheDocument();
        expect(screen.queryByText('World analysis')).not.toBeInTheDocument();

        await user.click(screen.getByRole('tab', { name: 'Which model' }));

        expect(await screen.findByText('World analysis')).toBeInTheDocument();
        expect(screen.queryByText('The pipeline of the summary')).not.toBeInTheDocument();
    });

    it('names the phases instead of printing their ids', async () => {
        const user = userEvent.setup();
        server.use(jsonGet('/guilds/g1/ai-settings/models', MODELS));
        renderAdvanced();
        await openModels(user);

        // `narrativeFilter` asks the reader to know the pipeline in order to
        // configure it.
        expect(await screen.findByText('Narrative filter')).toBeInTheDocument();
        expect(screen.getByText('Narrative writing')).toBeInTheDocument();
        expect(screen.queryByText('narrativeFilter')).not.toBeInTheDocument();
    });

    it('offers the models of the phase\'s own group, from a select', async () => {
        const user = userEvent.setup();
        server.use(jsonGet('/guilds/g1/ai-settings/models', MODELS), estimate({}));
        renderAdvanced();
        await openModels(user);

        const providers = await screen.findAllByLabelText('Connected AI service');
        await user.selectOptions(providers[0], 'gemini');

        // `summary` is a quality phase: the fast models are not its choice.
        expect(await screen.findByRole('option', { name: /gemini-3-pro-preview/ })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: /gemini-2\.5-flash-lite/ })).not.toBeInTheDocument();
    });

    it('keeps Analyst and Writer as independent granular model choices', async () => {
        const user = userEvent.setup();
        let sent: { overrides: AiPhaseOverride[] } | null = null;
        server.use(
            jsonGet('/guilds/g1/ai-settings/models', MODELS),
            estimate({}),
            http.put('/api/v1/campaigns/1/ai-settings/phases', async ({ request }) => {
                sent = (await request.json()) as { overrides: AiPhaseOverride[] };
                return HttpResponse.json(sent.overrides);
            }),
        );
        renderAdvanced();
        await openModels(user);

        const providers = await screen.findAllByLabelText('Connected AI service');
        await user.selectOptions(providers[0], 'gemini'); // Analyst
        await user.selectOptions(providers[1], 'gemini'); // Writer/summary

        const models = await screen.findAllByLabelText('Model to use');
        await user.selectOptions(models[0], 'gemini-3-pro-preview');
        await user.selectOptions(models[1], 'gemini-2.5-pro');
        await user.click(screen.getByRole('button', { name: 'Save' }));

        await waitFor(() => expect(sent).toEqual({
            overrides: expect.arrayContaining([
                { phase: 'analyst', provider: 'gemini', model: 'gemini-3-pro-preview' },
                { phase: 'summary', provider: 'gemini', model: 'gemini-2.5-pro' },
            ]),
        }));
    });


    it('shows what the choice would cost, for that phase alone', async () => {
        const user = userEvent.setup();
        server.use(jsonGet('/guilds/g1/ai-settings/models', MODELS), estimate({}));
        renderAdvanced();
        await openModels(user);

        const providers = await screen.findAllByLabelText('Connected AI service');
        await user.selectOptions(providers[0], 'gemini');
        await user.selectOptions((await screen.findAllByLabelText('Model to use'))[0], 'gemini-3-pro-preview');

        expect(await screen.findByText(/for this phase on a 4h session/)).toBeInTheDocument();
        // An estimate from our constants must not read as a measurement.
        expect(screen.getByText(/Based on average figures/)).toBeInTheDocument();
    });

    it('says an unknown rate has no cost, rather than showing zero', async () => {
        const user = userEvent.setup();
        server.use(
            jsonGet('/guilds/g1/ai-settings/models', MODELS),
            estimate({ cost_usd: null, cost_eur: null, pricing_source: 'unknown' }),
        );
        renderAdvanced();
        await openModels(user);

        const providers = await screen.findAllByLabelText('Connected AI service');
        await user.selectOptions(providers[0], 'gemini');
        await user.selectOptions((await screen.findAllByLabelText('Model to use'))[0], 'gemini-3-pro-preview');

        expect(await screen.findByText(/We do not know this model/)).toBeInTheDocument();
        expect(screen.queryByText(/€0\.00/)).not.toBeInTheDocument();
    });

    it('saves only the phases that have a model', async () => {
        const user = userEvent.setup();
        let sent: { overrides: unknown[] } | null = null;
        server.use(
            jsonGet('/guilds/g1/ai-settings/models', MODELS),
            estimate({}),
            http.put('/api/v1/campaigns/1/ai-settings/phases', async ({ request }) => {
                sent = (await request.json()) as { overrides: unknown[] };
                return HttpResponse.json(sent.overrides);
            }),
        );
        renderAdvanced();
        await openModels(user);

        const providers = await screen.findAllByLabelText('Connected AI service');
        // A provider chosen and no model yet: a half-filled row would save a
        // phase pointed at nothing.
        await user.selectOptions(providers[0], 'gemini');
        await user.click(screen.getByRole('button', { name: 'Save' }));

        await waitFor(() => expect(sent).toEqual({ overrides: [] }));
    });

    it('does not offer indexing as an override, and says where it is changed', async () => {
        // The row used to be here and was worse than missing: it offered the
        // text catalogue — models with no embeddings endpoint — and wrote a
        // setting nothing reads, since embedding is pinned to the campaign.
        const user = userEvent.setup();
        server.use(jsonGet('/guilds/g1/ai-settings/models', MODELS));
        renderAdvanced();
        await openModels(user);

        expect(screen.queryByText('Indexing')).not.toBeInTheDocument();
        expect(screen.getByText(/Campaign memory \(RAG\)/)).toBeInTheDocument();
    });

    it('never sends an embedding override, even from a stale draft', async () => {
        const user = userEvent.setup();
        let sent: Record<string, unknown> | null = null;
        server.use(
            jsonGet('/guilds/g1/ai-settings/models', MODELS),
            http.put('/api/v1/campaigns/1/ai-settings/phases', async ({ request }) => {
                sent = (await request.json()) as Record<string, unknown>;
                return HttpResponse.json([]);
            }),
        );
        renderAdvanced(false, [{ phase: 'embedding', provider: 'gemini', model: 'gemini-embedding-001' }]);
        await openModels(user);

        await user.click(screen.getByRole('button', { name: 'Save' }));

        // The server refuses it with a 400; the page must not be the thing that
        // triggers one on a plain save.
        await waitFor(() => expect(sent).toEqual({ overrides: [] }));
    });

    it('leaves nothing editable to someone who cannot write', async () => {
        const user = userEvent.setup();
        server.use(jsonGet('/guilds/g1/ai-settings/models', MODELS));
        renderAdvanced(true);
        await openModels(user);

        for (const select of await screen.findAllByRole('combobox')) {
            expect(select).toBeDisabled();
        }
        expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    });
});
