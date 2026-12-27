import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ScenesPage } from './ScenesPage';
import { CampaignProvider } from '../context/CampaignContext';
import { renderWithProviders } from '../test/renderWithProviders';
import { HttpResponse, http, server } from '../test/server';
import type { CampaignOverview } from '../api/types';

const OVERVIEW = {
    id: 1,
    name: 'Ashes of Vaelor',
    myRole: 'PLAYER',
    canWrite: true,
    canManageMembers: false,
    currentYear: null,
    currentLocation: null,
    partyAlignment: { moral: null, ethical: null },
    party: [],
    lastSession: null,
    counts: { sessions: 0, openQuests: 0, npcs: 0, locations: 0, factions: 0, inventory: 0, artifacts: 0, bestiary: 0 },
} as CampaignOverview;

const MENTIONS = [
    { kind: 'npc', key: 'remi1', name: 'Remi', token: 'Remi', has_image: true, has_dossier: true },
    { kind: 'artifact', key: 'kish1', name: 'Kishot', token: 'Kishot', has_image: true, has_dossier: true },
];

const SCENES = [{
    id: 'scene-1',
    title: 'Remi finds Kishot',
    prompt: 'Remi finds Kishot',
    width: 1536,
    height: 1024,
    // The shape the API really returns: already absolute, already prefixed.
    imageUrl: '/api/v1/campaigns/1/scenes/scene-1/display',
    subjects: [
        { entity_type: 'npc', entity_key: 'remi1', name: 'Remi' },
        { entity_type: 'artifact', entity_key: 'kish1', name: 'Kishot' },
    ],
    record_sessions: ['12'],
    created_at: Date.now(),
}];

const ESTIMATE = {
    provider: 'gemini',
    model: 'gemini-3-pro-image',
    billable: true,
    pricing_available: true,
    estimated_cost_usd: 0.13,
    estimated_cost_eur: 0.12,
    records_found: 0,
    brief_provider: null,
    brief_model: null,
    reference_count: 2,
    reference_input_cost_included: true,
    cast: [
        { kind: 'npc', name: 'Remi', contribution: 'image' },
        { kind: 'artifact', name: 'Kishot', contribution: 'text' },
    ],
    appearance_analyses: 0,
    exchange_rate: { source: 'ECB', usd_per_eur: 1.1, rate_date: '2026-08-10', fetched_at: 1 },
};

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

beforeEach(() => {
    server.use(
        http.get('/api/v1/campaigns/1/scenes', () => HttpResponse.json(SCENES)),
        http.get('/api/v1/campaigns/1/mentions', () => HttpResponse.json(MENTIONS)),
        http.get('/api/v1/campaigns/1/reference-presets', () => HttpResponse.json([])),
        http.get('/api/v1/campaigns/1/ai-jobs', () => HttpResponse.json([])),
    );
});

const PENDING_SCENE = {
    id: 'job-1',
    campaign_id: 1,
    guild_id: 'g1',
    kind: 'scene',
    target_type: 'campaign',
    target_key: 'scene:draft-1',
    target_label: 'Remi finds Kishot',
    requested_by: 'someone',
    status: 'awaiting_review',
    error_kind: null,
    error_message: null,
    provider: 'gemini',
    model: 'gemini-3-pro-image',
    cost_usd: null,
    cost_eur: null,
    pricing_available: false,
    charged: true,
    seen_at: null,
    attempts: 3,
    next_attempt_at: null,
    created_at: 1,
    finished_at: 2,
    expires_at: null,
    result: null,
    prompt: 'Remi finds Kishot',
};

function render() {
    return renderWithProviders(
        <CampaignProvider value={{ guildId: 'g1', campaignId: '1', overview: OVERVIEW }}>
            <ScenesPage />
        </CampaignProvider>,
    );
}

/**
 * The campaign's own pictures.
 *
 * What matters here is that a scene belongs to nobody: it is reached from the
 * campaign, it says who it shows rather than whose sheet it sits on, and the
 * report of what each name gives the model arrives before the money does.
 */
describe('ScenesPage', () => {
    it('shows who each picture is of, as the description named them', async () => {
        render();

        const card = (await screen.findByText('Remi finds Kishot')).closest('li')!;
        // The kind sits in the chip's own text now, not only its color.
        expect(within(card).getByText('NPC · Remi')).toBeInTheDocument();
        expect(within(card).getByText('artefact · Kishot')).toBeInTheDocument();
    });

    it('sends the names beside the words, and reports what each one gives', async () => {
        const user = userEvent.setup();
        let quoted: any;
        server.use(http.post('/api/v1/campaigns/1/scenes/estimate', async ({ request }) => {
            quoted = await request.json();
            return HttpResponse.json(ESTIMATE);
        }));
        render();

        const field = await screen.findByRole('textbox');
        await user.type(field, '@Kis');
        await user.click(await screen.findByRole('option', { name: /Kishot/ }));
        await user.click(screen.getByRole('button', { name: /Draw the scene/i }));

        await waitFor(() => expect(quoted?.mentions).toEqual([
            { kind: 'artifact', key: 'kish1', display: 'Kishot' },
        ]));
        const confirmation = await screen.findByRole('dialog', { name: /Confirm AI usage/i });
        expect(within(confirmation).getByText('Kishot')).toBeInTheDocument();
        expect(within(confirmation).getByText(/records hold nothing/i)).toBeInTheDocument();
        expect(within(confirmation).getByText('Landscape')).toBeInTheDocument();
        const report = within(confirmation).getByText(/What each name gives/).parentElement!;
        expect(within(report).getByText(/^reference picture$/)).toBeInTheDocument();
        expect(within(report).getByText(/^description only$/)).toBeInTheDocument();
    });

    /*
     * A moment that happened is looked up; one somebody imagined is not.
     *
     * Naming a subject is what usually means «this happened», so that is the
     * default — and the select is there because only whoever was at the table
     * knows which of the two this is.
     */
    it('asks the records about a moment that names somebody, and says what it found', async () => {
        const user = userEvent.setup();
        let quoted: any;
        server.use(http.post('/api/v1/campaigns/1/scenes/estimate', async ({ request }) => {
            quoted = await request.json();
            return HttpResponse.json({ ...ESTIMATE, records_found: 0 });
        }));
        render();

        const field = await screen.findByRole('textbox');
        await user.type(field, '@Kis');
        await user.click(await screen.findByRole('option', { name: /Kishot/ }));
        await user.click(screen.getByRole('button', { name: /Draw the scene/i }));

        await waitFor(() => expect(quoted?.from_records).toBe(true));
        // Nothing found is said out loud, before anybody pays: the picture will
        // be an invention, and that is a different thing to buy.
        expect(await screen.findByText(/records hold nothing/i)).toBeInTheDocument();
    });

    it('does not look anything up for a scene nobody was named in', async () => {
        const user = userEvent.setup();
        let quoted: any;
        server.use(http.post('/api/v1/campaigns/1/scenes/estimate', async ({ request }) => {
            quoted = await request.json();
            return HttpResponse.json(ESTIMATE);
        }));
        render();

        await user.type(await screen.findByRole('textbox'), 'a dragon over a burning city');
        await user.click(screen.getByRole('button', { name: /Draw the scene/i }));

        await waitFor(() => expect(quoted?.from_records).toBe(false));
    });

    it('asks explicitly for framing and light, and sends only what was selected', async () => {
        const user = userEvent.setup();
        let quoted: any;
        server.use(http.post('/api/v1/campaigns/1/scenes/estimate', async ({ request }) => {
            quoted = await request.json();
            return HttpResponse.json(ESTIMATE);
        }));
        render();

        await user.type(await screen.findByRole('textbox'), 'an encounter in the hospital');
        await user.selectOptions(screen.getByLabelText(/Framing/i), 'detail');
        await user.selectOptions(screen.getByLabelText(/Light/i), 'night');
        await user.click(screen.getByRole('button', { name: /Draw the scene/i }));

        await waitFor(() => expect(quoted?.shot).toEqual({
            framing: 'detail',
            light: 'night',
        }));
    });

    it('will not draw without a description: a scene has no dossier to fall back on', async () => {
        render();

        expect(await screen.findByRole('button', { name: /Draw the scene/i })).toBeDisabled();
    });
    /**
     * The address the API gave, used as the API gave it.
     *
     * Every `imageUrl` the API returns is already absolute — references, looks,
     * media all use theirs untouched — and this page alone prepended `/api/v1`
     * to it a second time, so the gallery asked for `/api/v1/api/v1/...` and
     * got a 404. It went unseen because it takes a *kept* scene to notice, and
     * the fixture here carried the wrong shape too.
     */
    it('shows the picture at the address the API gave', async () => {
        render();

        const image = await screen.findByAltText('Remi finds Kishot');
        expect(image.getAttribute('src')).toBe('/api/v1/campaigns/1/scenes/scene-1/display');
    });

    /**
     * The picture that finished while nobody was looking.
     *
     * `jobId` is local state, so the page only ever knew about a generation it
     * had started itself: one that finished after the tab was closed — or that
     * spent hours parked against a busy provider — had nowhere to be accepted
     * from, and the bell led here to a page showing nothing.
     */
    it('offers a scene waiting to be kept, even one this page did not start', async () => {
        server.use(
            http.get('/api/v1/campaigns/1/ai-jobs', () => HttpResponse.json([PENDING_SCENE])),
            http.get('/api/v1/campaigns/1/ai-jobs/job-1', () => HttpResponse.json(PENDING_SCENE)),
        );
        render();

        expect(await screen.findByRole('button', { name: 'Keep this image' })).toBeTruthy();
    });

    /**
     * Refusing a picture says so, and gives the description back.
     *
     * The page used to change nothing a person could see: no message, no busy
     * state, and the preview only vanished once two awaits had resolved — which
     * reads as a dead button, and was reported as one. The words returning to the
     * composer matter just as much, because refusing a scene is nearly always the
     * first half of asking for another.
     */
    it('says a scene was discarded and puts its description back in the composer', async () => {
        const user = userEvent.setup();
        let deleted = false;
        server.use(
            http.get('/api/v1/campaigns/1/ai-jobs', () => HttpResponse.json([PENDING_SCENE])),
            http.get('/api/v1/campaigns/1/ai-jobs/job-1', () => HttpResponse.json(PENDING_SCENE)),
            http.delete('/api/v1/campaigns/1/scenes/job-1/draft', () => {
                deleted = true;
                return new HttpResponse(null, { status: 204 });
            }),
            http.get('/api/v1/me/ai-jobs', () => HttpResponse.json({ items: [], unseen_count: 0, active_count: 0 })),
        );
        render();

        // It asks first. Refusing a picture that was just paid for used to be one
        // unguarded click, while deleting a months-old scene from the gallery went
        // through a full confirmation: the more destructive of the two had the
        // weaker guard.
        await user.click(await screen.findByRole('button', { name: /^Discard$/i }));
        const confirm = await screen.findByRole('dialog', { name: /Discard this picture/i });
        expect(deleted).toBe(false);
        await user.click(within(confirm).getByRole('button', { name: /^Discard$/i }));

        expect(await screen.findByText(/Scene discarded/i)).toBeInTheDocument();
        expect(await screen.findByRole('textbox')).toHaveValue('Remi finds Kishot');
        await waitFor(() => expect(deleted).toBe(true));
    });

    it('keeps the paid draft visible and reports the error when discarding fails', async () => {
        const user = userEvent.setup();
        server.use(
            http.get('/api/v1/campaigns/1/ai-jobs', () => HttpResponse.json([PENDING_SCENE])),
            http.get('/api/v1/campaigns/1/ai-jobs/job-1', () => HttpResponse.json(PENDING_SCENE)),
            http.delete('/api/v1/campaigns/1/scenes/job-1/draft', () =>
                HttpResponse.json({ message: 'The draft is still here. Try again.' }, { status: 500 })),
        );
        render();

        await user.click(await screen.findByRole('button', { name: /^Discard$/i }));
        const confirm = await screen.findByRole('dialog', { name: /Discard this picture/i });
        await user.click(within(confirm).getByRole('button', { name: /^Discard$/i }));

        expect(await within(confirm).findByRole('alert')).toHaveTextContent(/draft is still here/i);
        expect(screen.getByRole('button', { name: /Enlarge image: Preview/i })).toBeInTheDocument();
        expect(screen.queryByText(/Scene discarded/i)).not.toBeInTheDocument();
    });

    it('distinguishes gallery load failure from an empty campaign and offers retry', async () => {
        server.use(http.get('/api/v1/campaigns/1/scenes', () =>
            HttpResponse.json({ message: 'offline' }, { status: 500 })));
        render();

        expect(await screen.findByText(/scenes could not be loaded/i)).toBeInTheDocument();
        expect(screen.queryByText(/No scenes yet/i)).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /^Retry$/i })).toBeInTheDocument();
    });

    it('warns when the name register is unavailable and blocks paid prompts with @names', async () => {
        const user = userEvent.setup();
        server.use(http.get('/api/v1/campaigns/1/mentions', () =>
            HttpResponse.json({ message: 'offline' }, { status: 500 })));
        render();

        const field = await screen.findByRole('textbox');
        await user.type(field, '@Remi enters the archive');

        expect(await screen.findByText(/name register is unavailable/i)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Draw the scene/i })).toBeDisabled();
    });

    it('names every gallery enlargement control after its scene', async () => {
        server.use(http.get('/api/v1/campaigns/1/scenes', () => HttpResponse.json([
            SCENES[0],
            { ...SCENES[0], id: 'scene-2', title: 'The gate opens', imageUrl: '/scene-2' },
        ])));
        render();

        expect(await screen.findByRole('button', { name: /Enlarge image: Remi finds Kishot/i }))
            .toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Enlarge image: The gate opens/i }))
            .toBeInTheDocument();
    });

    /**
     * The third choice: the same scene again.
     *
     * It is a paid action like any other, so it quotes before it spends — and
     * its quote is its own route, because what a redraw buys is the picture and
     * not the readings the refused attempt already paid for.
     */
    it('quotes a redraw before asking for one, and adopts the new job', async () => {
        const user = userEvent.setup();
        let asked = false;
        server.use(
            http.get('/api/v1/campaigns/1/ai-jobs', () => HttpResponse.json([PENDING_SCENE])),
            http.get('/api/v1/campaigns/1/ai-jobs/job-1', () => HttpResponse.json(PENDING_SCENE)),
            http.get('/api/v1/campaigns/1/ai-jobs/job-2', () =>
                HttpResponse.json({ ...PENDING_SCENE, id: 'job-2', status: 'queued' })),
            http.post('/api/v1/campaigns/1/scenes/job-1/redraw/estimate', () =>
                HttpResponse.json({ ...ESTIMATE, appearance_analyses: 0, records_found: 0 })),
            http.post('/api/v1/campaigns/1/scenes/job-1/redraw', () => {
                asked = true;
                return HttpResponse.json({ job_id: 'job-2', status: 'queued' }, { status: 202 });
            }),
        );
        render();

        await user.click(await screen.findByRole('button', { name: /Redraw/i }));
        await user.click(await screen.findByRole('button', { name: /Confirm and use AI/i }));

        await waitFor(() => expect(asked).toBe(true));
    });

    /**
     * The fourth choice, and the one a nearly-right picture wants.
     *
     * A redraw asks the same question again; a correction says the answer was
     * close and names the one thing to change. It quotes like everything else
     * that spends, and the words travel with the request rather than being
     * re-typed into the composer.
     */
    it('sends the written correction with the picture, after quoting it', async () => {
        const user = userEvent.setup();
        let sent: unknown = null;
        let sentAs: string | null = null;
        server.use(
            http.get('/api/v1/campaigns/1/ai-jobs', () => HttpResponse.json([PENDING_SCENE])),
            http.get('/api/v1/campaigns/1/ai-jobs/job-1', () => HttpResponse.json(PENDING_SCENE)),
            http.get('/api/v1/campaigns/1/ai-jobs/job-2', () =>
                HttpResponse.json({ ...PENDING_SCENE, id: 'job-2', status: 'queued' })),
            http.post('/api/v1/campaigns/1/scenes/job-1/refine/estimate', () =>
                HttpResponse.json({ ...ESTIMATE, reference_count: 1, appearance_analyses: 0, records_found: 0 })),
            http.post('/api/v1/campaigns/1/scenes/job-1/refine', async ({ request }) => {
                sentAs = request.headers.get('content-type');
                sent = await request.json();
                return HttpResponse.json({ job_id: 'job-2', status: 'queued' }, { status: 202 });
            }),
        );
        render();

        await user.click(await screen.findByRole('button', { name: /^Correct$/i }));
        await user.type(
            await screen.findByRole('textbox', { name: /What is wrong/i }),
            'the lantern must be striking her arm',
        );
        await user.click(within(await screen.findByRole('dialog'))
            .getByRole('button', { name: /^Correct$/i }));
        await user.click(await screen.findByRole('button', { name: /Confirm and use AI/i }));

        await waitFor(() =>
            expect(sent).toEqual({ correction: 'the lantern must be striking her arm' }));
        // `fetch` labels a string body `text/plain`, which Fastify parses into a
        // string: the correction arrived as an empty DTO and the server answered
        // «A correction needs to say what to change» about words that were there.
        expect(sentAs).toMatch(/application\/json/);
    });

    /**
     * What the reading looked for and did not find, where the decision is taken.
     *
     * It was already on the wire and shown nowhere: the brief of the scene that
     * prompted this said in plain words that the moment happened somewhere other
     * than the place the description named, and the picture was drawn with both.
     */
    it('shows what the records were asked for and did not hold', async () => {
        server.use(
            http.get('/api/v1/campaigns/1/ai-jobs', () => HttpResponse.json([PENDING_SCENE])),
            http.get('/api/v1/campaigns/1/ai-jobs/job-1', () => HttpResponse.json({
                ...PENDING_SCENE,
                result: { brief: { notRecorded: ['This did not happen in the Cavern.'] } },
            })),
        );
        render();

        expect(await screen.findByText(/This did not happen in the Cavern\./)).toBeTruthy();
    });
});
