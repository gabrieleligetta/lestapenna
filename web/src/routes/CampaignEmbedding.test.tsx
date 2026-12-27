import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CampaignEmbedding } from './CampaignEmbedding';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, server } from '../test/server';
import type { CampaignEmbedding as CampaignEmbeddingState } from '../api/types';

const OPTIONS = [
    { model: 'nomic-embed-text', provider: 'ollama' as const, dimension: 768, usd_per_million_tokens: 0, recommended: false },
    { model: 'gemini-embedding-001', provider: 'gemini' as const, dimension: 3072, usd_per_million_tokens: 0.15, recommended: false },
];

function state(overrides: Partial<CampaignEmbeddingState> = {}): CampaignEmbeddingState {
    return { model: null, confirmed: true, dimension: null, fragments: 0, recommended_model: null, options: OPTIONS, ...overrides };
}

function job(overrides: Partial<NonNullable<CampaignEmbeddingState['reindex_job']>> = {}) {
    return {
        job_id: 'job-1',
        status: 'running' as const,
        model: 'gemini-embedding-001',
        done: 0,
        total: 0,
        failed: 0,
        error_message: null,
        attempts: 0,
        next_attempt_at: null,
        created_at: 1,
        finished_at: null,
        ...overrides,
    };
}

function renderSection(data: CampaignEmbeddingState) {
    server.use(jsonGet('/campaigns/1/ai-settings/embedding', data));
    return renderWithProviders(<CampaignEmbedding campaignId="1" readOnly={false} />);
}

/**
 * The section has two shapes, and telling them apart is the whole point: before
 * the first indexing there is nothing to recalculate and nothing to lose, so
 * pricing the move and warning about amnesia would both be lies.
 */
describe('CampaignEmbedding', () => {
    beforeAll(() => server.listen({ onUnhandledRequest: 'bypass' }));
    afterEach(() => server.resetHandlers());
    afterAll(() => server.close());

    it('asks for a first choice, without a price or a warning, on a campaign that has never indexed', async () => {
        const user = userEvent.setup();
        renderSection(state());

        await user.selectOptions(await screen.findByLabelText('Choose what to index with'), 'gemini-embedding-001');

        expect(screen.getByRole('button', { name: 'Use this model' })).toBeInTheDocument();
        // The Bard has nothing to forget yet, and nothing to re-embed.
        expect(screen.queryByText(/until it is rewritten/)).not.toBeInTheDocument();
        expect(screen.queryByText(/Rewriting/)).not.toBeInTheDocument();
    });

    it('preselects the server recommendation without silently pinning it', async () => {
        renderSection(state({
            recommended_model: 'nomic-embed-text',
            options: OPTIONS.map(option => ({ ...option, recommended: option.model === 'nomic-embed-text' })),
        }));

        expect(await screen.findByLabelText('Choose what to index with')).toHaveValue('nomic-embed-text');
        expect(screen.getByRole('button', { name: 'Use this model' })).toBeInTheDocument();
    });

    it('requires production campaigns with an old automatic pin to confirm it', async () => {
        renderSection(state({
            model: 'nomic-embed-text',
            confirmed: false,
            fragments: 267,
            // The server now recommends Qwen, but this campaign's existing
            // vector space must still be the selected safe action.
            recommended_model: 'qwen3-embedding:0.6b',
            options: [
                ...OPTIONS,
                { model: 'qwen3-embedding:0.6b', provider: 'ollama', dimension: 1024, usd_per_million_tokens: 0, recommended: true },
            ],
        }));

        expect(await screen.findByText(/old pipeline.*nobody has confirmed/i)).toBeInTheDocument();
        expect(screen.getByLabelText('Choose what to index with')).toHaveValue('nomic-embed-text');
        expect(screen.getByRole('button', { name: 'Use this model' })).toBeInTheDocument();
        expect(screen.queryByText(/Rewriting 267 fragments/)).not.toBeInTheDocument();
    });

    it('treats a different choice on a legacy campaign as a reindex, not a confirmation', async () => {
        const user = userEvent.setup();
        let requestedModel: string | null = null;
        server.use(
            http.get('/api/v1/campaigns/1/ai-settings/embedding/estimate', () =>
                HttpResponse.json({
                    fragments: 267,
                    current_model: 'nomic-embed-text',
                    target_model: 'gemini-embedding-001',
                    estimated_usd: 0.02,
                })),
            http.post('/api/v1/campaigns/1/ai-settings/embedding/reindex', async ({ request }) => {
                requestedModel = ((await request.json()) as { model: string }).model;
                return HttpResponse.json(job({ status: 'queued', model: requestedModel }));
            }),
        );
        renderSection(state({
            model: 'nomic-embed-text',
            confirmed: false,
            fragments: 267,
            recommended_model: 'nomic-embed-text',
        }));

        await user.selectOptions(
            await screen.findByLabelText('Choose what to index with'),
            'gemini-embedding-001',
        );
        expect(await screen.findByText(/Rewriting 267 fragments/)).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Re-index now' }));
        await user.click(await screen.findByRole('button', { name: 'Confirm and use AI' }));
        expect(requestedModel).toBe('gemini-embedding-001');
    });

    it('confirms which model was pinned instead of reporting zero fragments moved', async () => {
        const user = userEvent.setup();
        let pinned = false;
        server.use(
            http.get('/api/v1/campaigns/1/ai-settings/embedding', () => HttpResponse.json(
                pinned
                    ? state({ model: 'gemini-embedding-001', reindex_job: job({ status: 'succeeded', done: 0 }) })
                    : state(),
            )),
            http.post('/api/v1/campaigns/1/ai-settings/embedding/reindex', () => {
                pinned = true;
                return HttpResponse.json(job({ status: 'queued' }));
            }),
        );
        renderWithProviders(<CampaignEmbedding campaignId="1" readOnly={false} />);

        await user.selectOptions(await screen.findByLabelText('Choose what to index with'), 'gemini-embedding-001');
        await user.click(screen.getByRole('button', { name: 'Use this model' }));

        expect(await screen.findByText(/will index with gemini-embedding-001/)).toBeInTheDocument();
        expect(screen.queryByText(/0 fragments reindexed/)).not.toBeInTheDocument();
    });

    /**
     * The state of a pass belongs to the server, not to the tab that started it.
     * Before this, a reload during a reindex showed a fresh page with the button
     * ready — and a second click really did start a second pass.
     */
    it('shows a pass somebody else started, and refuses to start a second one', async () => {
        renderSection(state({
            model: 'qwen3-embedding:0.6b',
            fragments: 153,
            reindex_job: job({ status: 'running', done: 96, total: 153 }),
        }));

        expect(await screen.findByText(/96 of 153 fragments rewritten/)).toBeInTheDocument();
        // Nothing to click while the pass is moving: the choice is what leads to
        // a second one, so it is the choice that closes.
        expect(screen.getByLabelText('Switch to another model')).toBeDisabled();
    });

    it('says a stopped pass can be picked up where it left off', async () => {
        renderSection(state({
            model: 'qwen3-embedding:0.6b',
            fragments: 153,
            reindex_job: job({
                status: 'failed',
                done: 32,
                total: 153,
                error_message: 'the table\'s computer is off',
            }),
        }));

        expect(await screen.findByText(/Reindexing stopped: the table's computer is off/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    });

    it('prices the move and warns about it once the campaign has a memory', async () => {
        const user = userEvent.setup();
        server.use(http.get(
            '/api/v1/campaigns/1/ai-settings/embedding/estimate',
            () => HttpResponse.json({
                fragments: 420,
                current_model: 'nomic-embed-text',
                target_model: 'gemini-embedding-001',
                estimated_usd: 0.0312,
            }),
        ));
        renderSection(state({ model: 'nomic-embed-text', dimension: 768, fragments: 420 }));

        await user.selectOptions(await screen.findByLabelText('Switch to another model'), 'gemini-embedding-001');

        expect(await screen.findByText(/Rewriting 420 fragments/)).toBeInTheDocument();
        expect(screen.getByText(/until it is rewritten/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Re-index now' })).toBeInTheDocument();
    });
});
