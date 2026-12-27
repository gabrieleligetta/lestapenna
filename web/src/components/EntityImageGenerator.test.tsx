import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EntityImageGenerator, withoutDuplicateRoles } from './EntityImageGenerator';
import { renderWithProviders } from '../test/renderWithProviders';
import { HttpResponse, http, server } from '../test/server';

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const BASE = '/api/v1/campaigns/7/npc/npc1/image/generate';

beforeEach(() => {
    server.use(
        http.get('/api/v1/campaigns/7/npc/npc1/profile', () => HttpResponse.json({
            kind: 'person',
            fields: ['hair.colour'],
            manual_fields: [],
            appearance: { hair: { colour: 'white' } },
            appearance_text: 'white hair',
            personality: null,
            personality_text: null,
            evidence: [],
            confidence: 'HIGH',
            is_manual: false,
            provider: 'gemini',
            model: 'gemini-3-flash-preview',
            generated_at: 1,
            stale_since_session_id: null,
        })),
        http.get('/api/v1/campaigns/7/mentions', () => HttpResponse.json(MENTIONS)),
        http.get(`${BASE}/references`, () => HttpResponse.json([])),
        http.get('/api/v1/campaigns/7/reference-presets', () => HttpResponse.json([])),
        http.get(`${BASE}/pending`, () => HttpResponse.json(null)),
    );
});

/** The register a description can point at, as the picker reads it. */
const MENTIONS = [
    { kind: 'party', key: '', name: 'La Compagnia', token: 'La_Compagnia', has_image: false, has_dossier: false },
    { kind: 'artifact', key: 'kish1', name: 'Kishot', token: 'Kishot', has_image: true, has_dossier: true },
    {
        kind: 'location',
        key: 'nos01',
        name: 'Nosocomio Ala Est',
        token: 'Nosocomio_Ala_Est',
        has_image: false,
        has_dossier: false,
    },
];

const ESTIMATE = {
    mode: 'auto',
    provider: 'gemini',
    model: 'imagen-4.0-generate-001',
    text_provider: 'gemini',
    text_model: 'gemini-3-flash-preview',
    billable: true,
    pricing_available: true,
    estimated_cost_usd: 0.0405,
    estimated_cost_eur: 0.037,
    reference_count: 0,
    reference_input_cost_included: true,
    cast: [],
    appearance_analyses: 0,
    exchange_rate: { source: 'ECB', usd_per_eur: 1.1, rate_date: '2026-08-10', fetched_at: 1 },
};

const ACCEPTED = { job_id: 'job-1', status: 'queued' };

/** The register's view of a finished generation, waiting for a decision. */
function job(overrides: Record<string, unknown> = {}) {
    return {
        id: 'job-1',
        campaign_id: 7,
        guild_id: 'g1',
        kind: 'image',
        target_type: 'npc',
        target_key: 'npc1',
        target_label: 'Astrid Foe',
        requested_by: 'me',
        status: 'awaiting_review',
        error_kind: null,
        error_message: null,
        provider: 'gemini',
        model: 'imagen-4.0-generate-001',
        cost_usd: 0.04,
        cost_eur: 0.036,
        pricing_available: true,
        charged: true,
        seen_at: null,
        created_at: Date.now(),
        finished_at: Date.now(),
        expires_at: Date.now() + 600_000,
        result: { width: 768, height: 1024 },
        prompt: null,
        ...overrides,
    };
}

/** Handlers for the two routes the panel follows a job through. */
function jobRoutes(state: Record<string, unknown> = {}) {
    return [
        http.get(`${BASE}/pending`, () => HttpResponse.json(null)),
        http.get('/api/v1/campaigns/7/ai-jobs/job-1', () => HttpResponse.json(job(state))),
    ];
}

function render(props: Partial<Parameters<typeof EntityImageGenerator>[0]> = {}) {
    return renderWithProviders(
        <EntityImageGenerator
            campaignId="7"
            entityType="npc"
            entityId="npc1"
            image={null}
            onGenerated={() => {}}
            {...props}
        />,
    );
}

/**
 * Asking the AI for a picture.
 *
 * Almost everything here is about the money: it is the most expensive action in
 * the product, so the tests that matter are the ones proving nobody can spend
 * without seeing the price, and that an unknown rate is never dressed up as free.
 */
describe('withoutDuplicateRoles', () => {
    it('leaves a tag with the earliest picture that claims it', () => {
        const kept = withoutDuplicateRoles([
            { id: 'a', roles: ['subject_identity', 'face'], instruction: null, priority: 1 },
            { id: 'b', roles: ['subject_identity', 'hair'], instruction: null, priority: 2 },
        ]);

        expect(kept).toEqual([
            { id: 'a', roles: ['subject_identity', 'face'], instruction: null, priority: 1 },
            { id: 'b', roles: ['hair'], instruction: null, priority: 2 },
        ]);
    });

    it('drops a picture whose every tag is already claimed', () => {
        // Two catalogued portraits of one subject arrive tagged identically:
        // preselecting the second spends tokens on an input governing nothing.
        const kept = withoutDuplicateRoles([
            { id: 'a', roles: ['subject_identity'], instruction: null, priority: 1 },
            { id: 'b', roles: ['subject_identity'], instruction: null, priority: 2 },
        ]);

        expect(kept.map((entry) => entry.id)).toEqual(['a']);
    });

    it('renumbers what survives, so the contract has no gap in its order', () => {
        const kept = withoutDuplicateRoles([
            { id: 'a', roles: ['subject_identity'], instruction: null, priority: 1 },
            { id: 'b', roles: ['subject_identity'], instruction: null, priority: 2 },
            { id: 'c', roles: ['style'], instruction: null, priority: 3 },
        ]);

        expect(kept.map((entry) => [entry.id, entry.priority])).toEqual([['a', 1], ['c', 2]]);
    });

    it('keeps distinct tags untouched', () => {
        const references: Parameters<typeof withoutDuplicateRoles>[0] = [
            { id: 'a', roles: ['subject_identity'], instruction: null, priority: 1 },
            { id: 'b', roles: ['style'], instruction: 'keep the hatching', priority: 2 },
        ];

        expect(withoutDuplicateRoles(references)).toEqual(references);
    });
});

describe('EntityImageGenerator', () => {
    it('preselects contextual references and sends them as the picker holds them', async () => {
        const user = userEvent.setup();
        let quoted: any;
        server.use(
            http.get(`${BASE}/references`, () => HttpResponse.json([{
                id: 'reference:style',
                scope: 'campaign',
                imageUrl: '/style.webp',
                label: 'Campaign style',
                roles: ['style'],
                instruction: null,
                auto_selected: true,
            }, {
                id: 'media:m1',
                scope: 'entity',
                imageUrl: '/reference.webp',
                label: 'Astrid source',
                roles: ['subject_identity'],
                instruction: null,
                auto_selected: true,
            }])),
            http.post(`${BASE}/estimate`, async ({ request }) => {
                quoted = await request.json();
                return HttpResponse.json({ ...ESTIMATE, reference_count: 2 });
            }),
        );

        render();
        await user.click(screen.getByText('Direction and references'));
        const astridToggle = await screen.findByRole('button', { name: /Astrid source/ });
        expect(astridToggle).toHaveAttribute('aria-pressed', 'true');
        const astrid = within(astridToggle.closest('li')!);
        expect(astrid.queryByRole('checkbox')).not.toBeInTheDocument();
        // No tag form here at all: what a picture of the subject is for is the
        // server's answer, not a checklist somebody fills in before generating.
        expect(screen.queryByRole('combobox', { name: 'Add a tag' })).not.toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: /^Generate$/ }));

        await waitFor(() => expect(quoted).toBeTruthy());
        expect(quoted.references).toEqual([
            {
                id: 'media:m1',
                roles: ['subject_identity'],
                instruction: null,
                priority: 1,
            },
            {
                id: 'reference:style',
                roles: ['style'],
                instruction: null,
                priority: 2,
            },
        ]);
    });

    it('names the card that is the subject\'s own look', async () => {
        // Report #38, second half: the card carrying the subject's likeness read
        // like any other reference, and said nothing about whose it was.
        const user = userEvent.setup();
        server.use(
            http.get('/api/v1/campaigns/7/mentions', () => HttpResponse.json([
                ...MENTIONS,
                { kind: 'npc', key: 'npc1', name: 'Astrid Foe', token: 'Astrid_Foe', has_image: true, has_dossier: true },
            ])),
            http.get(`${BASE}/references`, () => HttpResponse.json([{
                id: 'media:m1',
                scope: 'entity',
                imageUrl: '/reference.webp',
                label: 'Astrid Foe',
                roles: ['subject_identity'],
                instruction: null,
                auto_selected: true,
            }])),
            http.get('/api/v1/campaigns/7/reference-presets', () => HttpResponse.json([])),
        );

        render({
            image: {
                id: 'm1',
                thumbnailUrl: '/t',
                displayUrl: '/d',
                width: 8,
                height: 10,
                altText: null,
                source: 'ai',
                generationMode: 'auto',
                generationPrompt: null,
                updatedAt: 1,
            },
        });
        await user.click(screen.getByText('Direction and references'));

        // It says which name it is, rather than the anonymous «always used».
        expect(await screen.findByText('original look — @Astrid_Foe')).toBeInTheDocument();
        expect(screen.queryByText('always used')).not.toBeInTheDocument();
    });

    it('keeps a selection made here as a look, instead of asking for it twice', async () => {
        // Report #38: the panel could apply a saved look but not save one, so a
        // selection made here only survived by being redone from memory in the
        // editor under the gallery.
        const user = userEvent.setup();
        let saved: any;
        server.use(
            http.get(`${BASE}/references`, () => HttpResponse.json([{
                id: 'media:m1',
                scope: 'entity',
                imageUrl: '/reference.webp',
                label: 'Astrid source',
                roles: ['subject_identity'],
                instruction: null,
                auto_selected: true,
            }])),
            http.get('/api/v1/campaigns/7/reference-presets', () => HttpResponse.json([])),
            http.post('/api/v1/campaigns/7/reference-presets', async ({ request }) => {
                saved = await request.json();
                return HttpResponse.json({ id: 'look-1' });
            }),
        );

        render();
        await user.click(screen.getByText('Direction and references'));
        await screen.findByRole('button', { name: /Astrid source/ });

        await user.click(screen.getByRole('button', { name: 'Save this selection' }));

        const editor = within(await screen.findByRole('dialog'));
        await user.type(editor.getByRole('textbox', { name: 'Name' }), 'in pyjamas');
        await user.click(editor.getByRole('button', { name: 'Save this selection' }));

        await waitFor(() => expect(saved).toBeTruthy());
        expect(saved.entity_type).toBe('npc');
        expect(saved.entity_key).toBe('npc1');
        expect(saved.entries).toEqual([
            { id: 'media:m1', roles: ['subject_identity'], instruction: null, priority: 1 },
        ]);
    });

    it('shows the cost and waits for a confirmation before spending anything', async () => {
        const user = userEvent.setup();
        const generate = vi.fn();
        server.use(
            http.post(`${BASE}/estimate`, () => HttpResponse.json(ESTIMATE)),
            http.post(BASE, () => {
                generate();
                return HttpResponse.json(ACCEPTED, { status: 202 });
            }),
            ...jobRoutes(),
        );

        render();
        await user.click(screen.getByRole('button', { name: /Generate/ }));

        // The dialog is up and nothing has been spent yet.
        expect(await screen.findByRole('dialog')).toBeInTheDocument();
        expect(generate).not.toHaveBeenCalled();

        await user.click(screen.getByRole('button', { name: 'Confirm and use AI' }));
        await waitFor(() => expect(generate).toHaveBeenCalled());
    });

    it('spends nothing when the confirmation is dismissed', async () => {
        const user = userEvent.setup();
        const generate = vi.fn();
        server.use(
            http.post(`${BASE}/estimate`, () => HttpResponse.json(ESTIMATE)),
            http.post(BASE, () => {
                generate();
                return HttpResponse.json(ACCEPTED, { status: 202 });
            }),
            ...jobRoutes(),
        );

        render();
        await user.click(screen.getByRole('button', { name: /Generate/ }));
        await user.click(await screen.findByRole('button', { name: 'Cancel' }));

        expect(generate).not.toHaveBeenCalled();
    });

    it('previews the picture without applying it, and applies it only on request', async () => {
        const user = userEvent.setup();
        const commit = vi.fn();
        server.use(
            http.post(`${BASE}/estimate`, () => HttpResponse.json(ESTIMATE)),
            http.post(BASE, () => HttpResponse.json(ACCEPTED, { status: 202 })),
            ...jobRoutes(),
            http.post(`${BASE}/job-1/commit`, () => {
                commit();
                return HttpResponse.json({ id: 'm1' });
            }),
        );

        render();
        await user.click(screen.getByRole('button', { name: /Generate/ }));
        await user.click(await screen.findByRole('button', { name: 'Confirm and use AI' }));

        const preview = await screen.findByRole('img', { name: 'Preview' });
        // Addressed rather than inlined: the bytes are in the bucket from the
        // moment they were paid for, so there is something to point at.
        expect(preview).toHaveAttribute('src', `${BASE}/job-1/preview`);
        // The picture is being offered, not yet put on the sheet.
        expect(commit).not.toHaveBeenCalled();

        await user.click(screen.getByRole('button', { name: 'Enlarge image' }));
        expect(screen.getByRole('dialog').querySelector('img'))
            .toHaveAttribute('src', `${BASE}/job-1/preview`);
        await user.keyboard('{Escape}');
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Keep this image' }));
        await waitFor(() => expect(commit).toHaveBeenCalled());
    });

    it('picks up a generation already under way, so closing this panel loses nothing', async () => {
        // The case the whole register exists for: the dialog was closed, the
        // page navigated away from, or the server restarted mid-draw.
        const generate = vi.fn();
        server.use(
            http.get(`${BASE}/pending`, () => HttpResponse.json(job())),
            http.get('/api/v1/campaigns/7/ai-jobs/job-1', () => HttpResponse.json(job())),
            http.post(BASE, () => {
                generate();
                return HttpResponse.json(ACCEPTED, { status: 202 });
            }),
        );

        render();

        expect(await screen.findByRole('img', { name: 'Preview' })).toBeInTheDocument();
        // Adopted, not restarted: nobody pays twice for having closed a dialog.
        expect(generate).not.toHaveBeenCalled();
    });

    it('says so while it is drawing, and that leaving is safe', async () => {
        const user = userEvent.setup();
        server.use(
            http.post(`${BASE}/estimate`, () => HttpResponse.json(ESTIMATE)),
            http.post(BASE, () => HttpResponse.json(ACCEPTED, { status: 202 })),
            ...jobRoutes({ status: 'running', finished_at: null }),
        );

        render();
        await user.click(screen.getByRole('button', { name: /Generate/ }));
        await user.click(await screen.findByRole('button', { name: 'Confirm and use AI' }));

        expect(await screen.findByText(/You can close this and carry on/)).toBeInTheDocument();
    });

    it('says the price is unknown rather than implying the picture was free', async () => {
        const user = userEvent.setup();
        server.use(
            http.post(`${BASE}/estimate`, () => HttpResponse.json(ESTIMATE)),
            http.post(BASE, () => HttpResponse.json(ACCEPTED, { status: 202 })),
            ...jobRoutes({ cost_usd: null, cost_eur: null, pricing_available: false }),
        );

        render();
        await user.click(screen.getByRole('button', { name: /Generate/ }));
        await user.click(await screen.findByRole('button', { name: 'Confirm and use AI' }));

        expect(await screen.findByText(/It is not free/)).toBeInTheDocument();
    });

    it('will not run a written-description mode with nothing written', async () => {
        const user = userEvent.setup();
        render();

        await user.click(screen.getByRole('radio', { name: /From your description/ }));
        expect(screen.getByRole('button', { name: /Generate/ })).toBeDisabled();

        await user.type(screen.getByRole('textbox'), 'an old woman with a raven');
        expect(screen.getByRole('button', { name: /Generate/ })).toBeEnabled();
    });

    it('keeps every source mode selectable when an entity has no appearance dossier', async () => {
        const user = userEvent.setup();
        server.use(
            http.get('/api/v1/campaigns/7/npc/npc1/profile', () => HttpResponse.json({
                kind: 'person',
                fields: [],
                manual_fields: [],
                appearance: {},
                appearance_text: null,
                personality: null,
                personality_text: null,
                evidence: [],
                confidence: 'LOW',
                is_manual: false,
                provider: null,
                model: null,
                generated_at: null,
                stale_since_session_id: null,
            })),
        );

        render();

        const campaign = await screen.findByRole('radio', { name: /From the campaign/ });
        const description = screen.getByRole('radio', { name: /From your description/ });
        const both = screen.getByRole('radio', { name: /Both sources/ });
        expect(campaign).toBeEnabled();
        expect(description).toBeEnabled();
        expect(both).toBeEnabled();

        await user.click(description);
        await user.click(both);
        expect(both).toBeChecked();
        expect(screen.getByRole('button', { name: /Generate/ })).toBeDisabled();
        expect(screen.getByText(/Nothing here yet says what this subject looks like/)).toBeInTheDocument();
    });

    it('reopens on a generated picture with the same request, ready to be edited', async () => {
        // The stored words are a starting point, not a locked value: repeating
        // the request and amending it are the same one-click path.
        render({
            image: {
                id: 'm1',
                thumbnailUrl: '/t',
                displayUrl: '/d',
                width: 8,
                height: 10,
                altText: null,
                source: 'ai',
                generationMode: 'mixed',
                generationPrompt: 'make him much older',
                updatedAt: 1,
            },
        });

        expect(screen.getByRole('radio', { name: /Both/ })).toBeChecked();
        expect(screen.getByRole('textbox')).toHaveValue('make him much older');
        await waitFor(() => expect(screen.getByRole('button', { name: /Generate again/ })).toBeEnabled());
    });

    it('reports a refusal as something to change, not as a broken key', async () => {
        const user = userEvent.setup();
        server.use(
            http.post(`${BASE}/estimate`, () => HttpResponse.json(ESTIMATE)),
            http.post(BASE, () => HttpResponse.json(
                { message: 'The image provider refused this prompt: blocked by the safety filter' },
                { status: 400 },
            )),
            ...jobRoutes(),
        );

        render();
        await user.click(screen.getByRole('button', { name: /Generate/ }));
        await user.click(await screen.findByRole('button', { name: 'Confirm and use AI' }));

        expect(await screen.findByRole('alert')).toHaveTextContent(/refused this prompt/);
    });

    it('says an overloaded provider is not a fault of the product', async () => {
        // The reported case: a busy minute at Google reached the table as
        // «internal server error», which is a sentence about this app.
        const user = userEvent.setup();
        server.use(
            http.post(`${BASE}/estimate`, () => HttpResponse.json(ESTIMATE)),
            http.post(BASE, () => HttpResponse.json(
                { message: 'The gemini model did not answer: it is momentarily overloaded' },
                { status: 502 },
            )),
            ...jobRoutes(),
        );

        render();
        await user.click(screen.getByRole('button', { name: /Generate/ }));
        await user.click(await screen.findByRole('button', { name: 'Confirm and use AI' }));

        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent(/busy or unreachable/);
        expect(alert).toHaveTextContent(/try again/i);
    });
});

/**
 * Pointing at the campaign's own records from inside a description.
 *
 * The mechanism has to be legible without being explained, so what these check
 * is what a person sees: the register opens on `@` the way it does in the
 * Discord this bot lives in, the chosen name is marked in the text, and the
 * report says which names arrived as pictures and which only as words —
 * before the confirmation, not after it.
 */
describe('mentions in the description', () => {
    it('opens the register on @ and writes the chosen name into the words', async () => {
        const user = userEvent.setup();
        render();

        await user.click(await screen.findByRole('radio', { name: /From your description/ }));
        const field = screen.getByRole('textbox');

        await user.type(field, 'The company finds @Kis');
        await user.click(await screen.findByRole('option', { name: /Kishot/ }));

        expect((field as HTMLTextAreaElement).value).toContain('@Kishot');
        // The pointer never lives in the text: what is typed stays readable,
        // and the id travels beside it.
        expect((field as HTMLTextAreaElement).value).not.toContain('kish1');
    });

    it('marks a chosen name and leaves an unrecognised one plainly unmarked', async () => {
        const user = userEvent.setup();
        const { container } = render();

        await user.click(await screen.findByRole('radio', { name: /From your description/ }));
        const field = screen.getByRole('textbox');

        await user.type(field, '@Kis');
        await user.click(await screen.findByRole('option', { name: /Kishot/ }));
        await user.type(field, 'and @Nessuno');

        expect(container.querySelector('.mention-mark--artifact')?.textContent).toBe('@Kishot');
        expect(container.querySelector('.mention-mark--unknown')?.textContent).toBe('@Nessuno');
    });

    it('sends the pointers with the quote, and reports what each name gives', async () => {
        const user = userEvent.setup();
        let quoted: any;
        server.use(http.post(`${BASE}/estimate`, async ({ request }) => {
            quoted = await request.json();
            return HttpResponse.json({
                ...ESTIMATE,
                mode: 'prompt',
                cast: [
                    { kind: 'artifact', name: 'Kishot', contribution: 'image' },
                    { kind: 'location', name: 'Nosocomio', contribution: 'name-only' },
                ],
                appearance_analyses: 1,
            });
        }));
        render();

        await user.click(await screen.findByRole('radio', { name: /From your description/ }));
        const field = screen.getByRole('textbox');
        await user.type(field, 'finds @Kis');
        await user.click(await screen.findByRole('option', { name: /Kishot/ }));
        await user.click(screen.getByRole('button', { name: /Generate/i }));

        await waitFor(() => expect(quoted?.mentions).toEqual([
            { kind: 'artifact', key: 'kish1', display: 'Kishot' },
        ]));
        // The part somebody would otherwise only discover in the result they
        // already paid for: one name arrived as a picture, one as a name.
        const report = (await screen.findByText(/What each name gives/)).parentElement!;
        expect(within(report).getByText(/^reference picture$/)).toBeInTheDocument();
        expect(within(report).getByText(/name only/)).toBeInTheDocument();
        expect(screen.getByText(/1 appearance analysis runs first/)).toBeInTheDocument();
    });

    it('writes a name with spaces as one unbroken token', async () => {
        const user = userEvent.setup();
        render();

        await user.click(await screen.findByRole('radio', { name: /From your description/ }));
        const field = screen.getByRole('textbox');

        await user.type(field, 'in the @Nosoc');
        await user.click(await screen.findByRole('option', { name: /Nosocomio Ala Est/ }));

        // A token that can contain a space turns every space into a question
        // about whether the name has ended. Underscores, and the campaign's real
        // name is put back before the model reads it.
        expect((field as HTMLTextAreaElement).value).toContain('@Nosocomio_Ala_Est');
        expect((field as HTMLTextAreaElement).value).not.toContain('@Nosocomio Ala');
    });

    it('forgets a name whose word was deleted', async () => {
        const user = userEvent.setup();
        let quoted: any;
        server.use(http.post(`${BASE}/estimate`, async ({ request }) => {
            quoted = await request.json();
            return HttpResponse.json({ ...ESTIMATE, mode: 'prompt' });
        }));
        render();

        await user.click(await screen.findByRole('radio', { name: /From your description/ }));
        const field = screen.getByRole('textbox');
        await user.type(field, 'finds @Kis');
        await user.click(await screen.findByRole('option', { name: /Kishot/ }));

        await user.clear(field);
        await user.type(field, 'nobody at all');
        await user.click(screen.getByRole('button', { name: /Generate/i }));

        await waitFor(() => expect(quoted).toBeTruthy());
        expect(quoted.mentions).toEqual([]);
    });
});
