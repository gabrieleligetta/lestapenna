import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GuildAiSettingsPage } from './GuildAiSettingsPage';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, server } from '../test/server';
import type {
    AiModelOption,
    GuildAiSettings,
    ProviderModels,
    RemoteWhisperModels,
    SessionCostEstimate,
    StorageProvider,
    StorageSettings,
    TranscriptionSettings,
    WakeMethod,
} from '../api/types';

const ROUTE = '/guilds/g1/ai';
/** The page is a row of tabs now, and the tab it opens on is in the URL. */
const tabRoute = (tab: string) => `${ROUTE}?tab=${tab}`;
const PATH = '/guilds/:guildId/ai';

function settings(overrides: Partial<GuildAiSettings> = {}): GuildAiSettings {
    return {
        guild_id: 'g1',
        quality: { provider: 'gemini', model: 'gemini-3-pro-preview' },
        fast: null,
        image: null,
        embedding: null,
        embedding_options: [],
        embedding_recommended_model: null,
        effective: [
            { phase: 'analyst', provider: 'gemini', model: 'gemini-3-pro-preview', tier: 'quality', reasoning_effort: null, temperature: null, context_tokens: null },
            { phase: 'chat', provider: 'gemini', model: 'gemini-3-flash-preview', tier: 'fast', reasoning_effort: null, temperature: null, context_tokens: null },
        ],
        credentials: [
            {
                provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: '4f2a',
                verify_status: 'OK', verify_error: null, last_verified_at: 1, updated_at: 1,
            },
        ],
        ready: false,
        can_store: false,
        can_transcribe: false,
        missing_providers: [],
        can_manage: true,
        ...overrides,
    };
}

function transcription(overrides: Partial<TranscriptionSettings> = {}): TranscriptionSettings {
    return {
        engine: 'remote',
        batch_paid_confirmed: false,
        remote: {
            url: 'http://100.64.0.1:3001',
            model: null,
            auth_token_configured: false,
            shutdown_token_configured: false,
            shutdown_enabled: false,
            ollama_url: null,
            wake: { mac_address: null, method: 'udp', options: {}, configured_secrets: [] },
        },
        cloud: { provider: 'gemini', model: 'gemini-3.1-flash-lite', concurrency: 2 },
        batch: { model: 'gemini-3.7-flash' },
        usable: true,
        reason: null,
        cloud_usd_per_minute: null,
        ...overrides,
    };
}

const ESTIMATE: SessionCostEstimate = {
    audio_minutes: 240,
    per_phase: [
        {
            phase: 'transcription', provider: 'gemini', model: 'gemini-3.1-flash-lite',
            input_tokens: 0, output_tokens: 0, input_per_million: null, output_per_million: null,
            cost_usd: 0.72, pricing_source: 'builtin', resource_intensive: false,
        },
        {
            phase: 'analyst', provider: 'gemini', model: 'gemini-3-pro-preview',
            input_tokens: 336000, output_tokens: 96000, input_per_million: 5, output_per_million: 15,
            cost_usd: 2.28, pricing_source: 'builtin', resource_intensive: false,
        },
    ],
    total_usd: 3.0,
    total_eur: 2.7,
    pricing_complete: true,
    resource_intensive_phases: [],
    calibrated: false,
};

const WAKE_METHODS: WakeMethod[] = [
    {
        id: 'udp',
        label: 'Magic packet (Wake-on-LAN standard)',
        description: 'Funziona con quasi tutti i router.',
        fields: [
            { name: 'targetHost', kind: 'text', label: 'Broadcast address or host', hint: null, required: true, placeholder: '192.168.1.255', secret: false },
        ],
    },
    {
        id: 'iliadbox',
        label: 'Iliadbox / Freebox router API',
        description: 'Fa emettere il pacchetto al router.',
        fields: [
            { name: 'iliadboxUrl', kind: 'url', label: 'Router address', hint: null, required: true, placeholder: null, secret: false },
            { name: 'password', kind: 'password', label: 'Router admin password', hint: null, required: true, placeholder: null, secret: true },
        ],
    },
];

/** Common handlers: the page also mounts the transcription section. */
/** A table that has not brought a bucket yet: the default state of a new one. */
const STORAGE: StorageSettings = {
    provider: null,
    endpoint_fields: null,
    bucket: null,
    access_key_id: null,
    endpoint: null,
    secret_configured: false,
    secret_hint: null,
    verify_status: null,
    verify_error: null,
    last_verified_at: null,
    janitor: {
        enabled: true, quota_gb: null, raw_audio_retention_days: null,
        decided_by: null, decided_at: null,
    },
    usable: false,
};

const STORAGE_PROVIDERS: StorageProvider[] = [{
    id: 'backblaze',
    label: 'Backblaze B2',
    description: '10 GB free with no card asked at signup.',
    free_tier_gb: 10,
    card_at_signup: false,
    console_url: 'https://secure.backblaze.com/b2_buckets.htm',
    credential_hint: { accessKeyId: 'Backblaze calls it keyID.', secret: 'Shown once.' },
    fields: [{
        name: 'region', kind: 'select', label: 'Region', hint: null, placeholder: null,
        options: [{ value: 'eu-central-003', label: 'eu-central-003 (Amsterdam)' }],
        optional: false,
    }],
}];

function baseHandlers(settingsBody: GuildAiSettings, transcriptionBody = transcription()) {
    return [
        jsonGet('/guilds/g1/ai-settings', settingsBody),
        jsonGet('/guilds/g1/ai-settings/models', MODELS),
        jsonGet('/guilds/g1/ai-settings/transcription', transcriptionBody),
        jsonGet('/guilds/g1/ai-settings/transcription/models', REMOTE_MODELS),
        jsonGet('/guilds/g1/ai-settings/wake-methods', WAKE_METHODS),
        jsonGet('/guilds/g1/ai-settings/storage', STORAGE),
        jsonGet('/guilds/g1/ai-settings/storage-providers', STORAGE_PROVIDERS),
        jsonGet('/guilds/g1/ai-settings/session-estimate', ESTIMATE),
        jsonGet('/guilds/g1/ai-settings/pricing', []),
        // The checklist reads the campaigns too: with nowhere to record into,
        // a fully configured key is still a table that cannot start.
        jsonGet('/guilds/g1/campaigns', []),
        // A machine that does not answer is the default state of the fixture,
        // as it is of a real one. Individual tests override it.
        jsonGet('/guilds/g1/ai-settings/transcription/status', {
            status: 'UNREACHABLE', detail: null, checked_at: 1, health: null,
        }),
    ];
}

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
    quality: [option({
        id: 'gemini-3-pro-preview', label: 'Equilibrato', recommended: true,
        input_per_million: 2.5, output_per_million: 15, context_tokens: 1_050_000,
    })],
    fast: [option({
        id: 'gemini-2.5-flash-lite', label: 'Economico', recommended: true,
        input_per_million: 0.75, output_per_million: 4.5,
    })],
    transcription: [option({ id: 'gemini-3.1-flash-lite', per_minute_usd: 0.003 })],
    image: [],
    refreshed_at: 1_780_000_000_000,
    source: 'catalog' as const,
};

const REMOTE_MODELS: RemoteWhisperModels = {
    models: [
        { id: 'large-v3', size_on_disk_mb: 1638 },
        { id: 'distil-large-v3', size_on_disk_mb: 756 },
    ],
    current: 'large-v3',
    reason: null,
};

describe('GuildAiSettingsPage', () => {
    beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
    afterEach(() => server.resetHandlers());
    afterAll(() => server.close());

    it('non mostra mai la chiave, solo le ultime cifre', async () => {
        server.use(...baseHandlers(settings()));
        renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

        // The value comes back from no route: of an existing one we only say
        // how it ends, and nothing on the page ever holds it.
        expect(await screen.findByText(/4f2a/)).toBeInTheDocument();
        screen.queryAllByPlaceholderText(/incolla la chiave|paste the key/i)
            .forEach((input) => expect(input).toHaveValue(''));
    });

    it('avvisa che senza chiavi il tavolo non può registrare', async () => {
        server.use(...baseHandlers(settings({ ready: false })));
        renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByText(/manca una chiave|a key is missing/i)).toBeInTheDocument();
    });


    it('porta la chiave nuova fra i passi del wizard e la manda una volta sola', async () => {
        // Replacing a key that works is three separate things — a paid probe, a
        // wait for running work, a swap — so it is three steps, and the value
        // typed on the second has to survive a walk back to the first. Losing it
        // there is the way a wizard silently becomes worse than one field.
        const user = userEvent.setup();
        let sent: Record<string, unknown> | null = null;
        server.use(
            ...baseHandlers(settings()),
            http.post('/api/v1/guilds/g1/ai-settings/credentials/gemini/verify-and-schedule', async ({ request }) => {
                sent = (await request.json()) as Record<string, unknown>;
                return HttpResponse.json({ id: 'rotation', state: 'waiting_for_drain' });
            }),
        );
        renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

        await user.click(await screen.findByRole('button', { name: /replace a key/i }));
        // One stored key, so the first step already knows which one.
        await user.click(screen.getByRole('button', { name: /^next$/i }));
        const field = await screen.findByPlaceholderText(/incolla la chiave|paste the key/i);
        await user.type(field, 'AIza-nuova-chiave');

        await user.click(screen.getByRole('button', { name: /^back$/i }));
        await user.click(screen.getByRole('button', { name: /^next$/i }));
        expect(await screen.findByPlaceholderText(/incolla la chiave|paste the key/i))
            .toHaveValue('AIza-nuova-chiave');

        await user.click(screen.getByRole('button', { name: /^next$/i }));
        await user.click(screen.getByRole('button', { name: /check and start the change/i }));

        await waitFor(() => expect(sent).toEqual({ api_key: 'AIza-nuova-chiave' }));
    });

    it('non offre più il campo che il server rifiuterebbe', async () => {
        // The inline field next to a stored key wrote to a route that answers
        // 409 for exactly this case: a press that can only fail is worse than
        // no press at all.
        server.use(...baseHandlers(settings()));
        renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByRole('button', { name: /replace a key/i })).toBeInTheDocument();
        expect(screen.queryByPlaceholderText(/incolla la chiave|paste the key/i)).not.toBeInTheDocument();
    });

    it('keeps the key-removal confirmation open when the request fails', async () => {
        const user = userEvent.setup();
        let attempts = 0;
        server.use(
            ...baseHandlers(settings()),
            http.delete('/api/v1/guilds/g1/ai-settings/credentials/gemini', () => {
                attempts += 1;
                return HttpResponse.json({ message: 'Credential is still in use' }, { status: 409 });
            }),
        );
        renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

        await user.click(await screen.findByRole('button', { name: 'Remove' }));
        const dialog = screen.getByRole('dialog');
        await user.click(within(dialog).getByRole('button', { name: 'Remove' }));

        await waitFor(() => expect(attempts).toBe(1));
        expect(dialog).toBeInTheDocument();
        expect(dialog).toHaveTextContent('Credential is still in use');
    });

    it('spiega il credito esaurito senza mandare a rigenerare la chiave', async () => {
        server.use(...baseHandlers(settings({
            credentials: [{
                provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: '4f2a',
                verify_status: 'QUOTA_EXHAUSTED', verify_error: null, last_verified_at: 2, updated_at: 1,
            }],
        })));
        renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

        // The key is valid: saying "invalid" would send the user to regenerate it
        // instead of topping up. And we offer the link where the balance can
        // actually be seen, because no provider exposes it via API.
        expect(await screen.findByText(/credito è finito|out of credit/i)).toBeInTheDocument();
        // Worded, and pointing at the right place. The accessible name used to
        // be the URL itself, which a screen reader reads out character by
        // character and which names an address rather than a destination.
        const billing = screen.getByRole('link', { name: /fatturazione|billing/i });
        expect(billing).toHaveAttribute('href', expect.stringContaining('aistudio.google.com'));
    });

    it('a chi non amministra il server mostra tutto ma non lascia toccare nulla', async () => {
        server.use(...baseHandlers(settings({ can_manage: false })));
        renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

        // The banner names the Discord permission, in red and in a box: «you
        // are not an administrator» says what somebody is not, and what they
        // need is what to ask for.
        expect(await screen.findByText(/gestisci server|manage server/i)).toBeInTheDocument();
        screen.queryAllByPlaceholderText(/incolla la chiave|paste the key/i)
            .forEach((input) => expect(input).toBeDisabled());
        // Nothing that acts is offered either: a reader is not shown a way in
        // to a change they cannot make.
        expect(screen.queryByRole('button', { name: /replace a key/i })).not.toBeInTheDocument();
    });

    describe('costi', () => {
        it('mostra il preventivo prima della sessione, non dopo', async () => {
            server.use(...baseHandlers(settings()));
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('costs'), path: PATH });

            expect(await screen.findByText(/3\.00/)).toBeInTheDocument();
        });

        it('dichiara che la stima non è calibrata, invece di farla sembrare misurata', async () => {
            server.use(...baseHandlers(settings()));
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('costs'), path: PATH });

            expect(await screen.findByText(/valori generali|general defaults/i)).toBeInTheDocument();
        });

        it('un prezzo ignoto non diventa zero: niente totale', async () => {
            // This is the defect the phase closes — a total lower than the real one
            // would make the session look cheaper than it is.
            server.use(
                jsonGet('/guilds/g1/ai-settings', settings()),
                jsonGet('/guilds/g1/ai-settings/models', MODELS),
                jsonGet('/guilds/g1/ai-settings/transcription', transcription()),
                jsonGet('/guilds/g1/ai-settings/transcription/models', REMOTE_MODELS),
        jsonGet('/guilds/g1/ai-settings/wake-methods', WAKE_METHODS),
                jsonGet('/guilds/g1/ai-settings/pricing', []),
                jsonGet('/guilds/g1/ai-settings/session-estimate', {
                    ...ESTIMATE,
                    total_usd: null,
                    pricing_complete: false,
                    per_phase: [{
                        phase: 'analyst', provider: 'gemini', model: 'gemini-mai-visto',
                        input_tokens: 1000, output_tokens: 100,
                        input_per_million: null, output_per_million: null,
                        cost_usd: null, pricing_source: 'unknown', resource_intensive: false,
                    }],
                }),
            );
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('costs'), path: PATH });

            expect(await screen.findByText(/non conosciamo il prezzo|do not know the price/i)).toBeInTheDocument();
            expect(screen.getByText(/prezzo sconosciuto|price unknown/i)).toBeInTheDocument();
        });
    });

    describe('trascrizione', () => {
        it('uses direct Gemini by default and requires paid-plan confirmation for Batch', async () => {
            let saved: Record<string, unknown> | null = null;
            server.use(
                ...baseHandlers(settings(), transcription({ engine: null, usable: false, reason: 'NOT_CONFIGURED' })),
                http.put('/api/v1/guilds/g1/ai-settings/transcription', async ({ request }) => {
                    saved = (await request.json()) as Record<string, unknown>;
                    return HttpResponse.json(transcription({ engine: 'batch', batch_paid_confirmed: true }));
                }),
            );
            const user = userEvent.setup();
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('transcription'), path: PATH });

            await user.click(await screen.findByRole('radio', { name: /google gemini/i }));
            expect(screen.getByRole('radio', { name: /un modello cloud|a cloud model/i })).toBeChecked();
            const batch = screen.getByRole('radio', { name: /job batch|batch job/i });
            expect(batch).toBeDisabled();

            await user.click(screen.getByRole('checkbox', { name: /ho verificato|i checked/i }));
            expect(batch).toBeEnabled();
            await user.click(batch);
            await user.click(screen.getByRole('button', { name: /^salva$|^save$/i }));
            await waitFor(() => expect(saved).toMatchObject({ engine: 'batch', batch_paid_confirmed: true }));
        });

        it('keeps an unsaved transcription draft when another tab is consulted', async () => {
            const user = userEvent.setup();
            server.use(...baseHandlers(settings()));
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('transcription'), path: PATH });

            const model = await screen.findByRole('combobox', { name: /model/i });
            await user.selectOptions(model, 'large-v3');
            await user.click(screen.getByRole('tab', { name: 'Keys' }));
            expect(screen.queryByRole('combobox', { name: /model/i })).not.toBeInTheDocument();

            await user.click(screen.getByRole('tab', { name: 'Transcription' }));
            expect(await screen.findByRole('combobox', { name: /model/i })).toHaveValue('large-v3');
        });

        it('avvisa quando il tavolo non può trascrivere', async () => {
            server.use(...baseHandlers(settings(), transcription({
                engine: null, usable: false, reason: 'NOT_CONFIGURED',
            })));
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('transcription'), path: PATH });

            expect(await screen.findByText(/non può trascrivere|cannot transcribe/i)).toBeInTheDocument();
        });

        it('mostra il prezzo al minuto prima della scelta, non a consuntivo', async () => {
            server.use(...baseHandlers(settings(), transcription({
                engine: 'cloud', cloud_usd_per_minute: 0.003,
            })));
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('transcription'), path: PATH });

            // And the estimate for a whole session: 0.003 × 60 × 4 = 0.72.
            expect(await screen.findByText(/0\.72/)).toBeInTheDocument();
        });
    });

    describe('services available for model selection', () => {
        it('retracts the saved confirmation as soon as model choices change again', async () => {
            const user = userEvent.setup();
            const complete = settings({
                fast: { provider: 'gemini', model: 'gemini-2.5-flash-lite' },
            });
            server.use(
                ...baseHandlers(complete),
                http.put('/api/v1/guilds/g1/ai-settings', () => HttpResponse.json(complete)),
            );
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('models'), path: PATH });

            const quality = await screen.findByRole('group', {
                name: /analisi e scrittura|session analysis and report writing/i,
            });
            const save = screen.getByRole('button', { name: 'Save' });
            expect(save).toBeDisabled();

            await user.selectOptions(within(quality).getAllByRole('combobox')[1], '__custom');
            await user.type(within(quality).getByRole('textbox', { name: /another model/i }), 'new-model');
            expect(save).toBeEnabled();

            await user.click(save);
            expect(await screen.findByText('Saved.')).toBeInTheDocument();

            await user.selectOptions(within(quality).getAllByRole('combobox')[1], '__custom');
            await user.type(within(quality).getByRole('textbox', { name: /another model/i }), 'next-draft');
            expect(screen.queryByText('Saved.')).not.toBeInTheDocument();
        });

        it('lists only services with a successfully verified key', async () => {
            server.use(...baseHandlers(settings()));
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('models'), path: PATH });

            const quality = await screen.findByRole('group', {
                name: /analisi e scrittura|session analysis and report writing/i,
            });
            expect(within(quality).getByRole('option', { name: /^Google Gemini$/ })).toBeEnabled();
            // Ollama needs no key, but this page is the BYOK one: it lists what
            // a verified credential unlocked, and nothing else.
            expect(within(quality).queryByRole('option', { name: /Ollama/i })).not.toBeInTheDocument();
        });

        it('does not offer a stored key until the user verifies it', async () => {
            // Two tabs, one case: the keys tab says the stored key is not active
            // yet and offers the press that activates it…
            const unverified = settings();
            unverified.credentials = unverified.credentials.map((credential) => credential.provider === 'gemini'
                ? { ...credential, configured: true, hint: 'mini', verify_status: null }
                : credential);
            server.use(...baseHandlers(unverified));
            const { unmount } = renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

            expect(await screen.findByText(/chiave salvata.*non ancora attiva|key is stored but not active/i))
                .toBeInTheDocument();
            expect(screen.getAllByRole('button', { name: /verifica chiave|verify key/i }).length)
                .toBeGreaterThan(0);

            // …and until it is, the models tab does not offer that provider.
            unmount();
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('models'), path: PATH });
            await screen.findByRole('group', { name: /analisi e scrittura|session analysis and report writing/i });
            expect(screen.queryByRole('option', { name: /^Google Gemini$/ })).not.toBeInTheDocument();
        });

        it('removes the instance default and explains how to activate model selection', async () => {
            const noKeys = settings({
                quality: null,
                credentials: settings().credentials.map((credential) => ({
                    ...credential,
                    configured: false,
                    hint: null,
                    verify_status: null,
                })),
            });
            server.use(...baseHandlers(noKeys));
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('models'), path: PATH });

            const quality = await screen.findByRole('group', {
                name: /analisi e scrittura|session analysis and report writing/i,
            });
            expect(within(quality).queryByRole('option', { name: /default.*istanza|instance default/i }))
                .not.toBeInTheDocument();
            expect(within(quality).getByRole('option', { name: /nessuna chiave attiva|no active key/i }))
                .toBeInTheDocument();
            expect(within(quality).getByText(/salvala.*verifica chiave|save it.*verify key/i))
                .toBeInTheDocument();
            expect(within(quality).getByRole('combobox')).toBeDisabled();
        });

        it('uses plain-language labels and opens the detailed explanation in an overlay', async () => {
            const user = userEvent.setup();
            server.use(...baseHandlers(settings()));
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('models'), path: PATH });

            const help = await screen.findByRole('button', {
                name: /come funziona: analisi e scrittura|how it works: session analysis/i,
            });
            expect(screen.getByText(/ricerca nella campagna|campaign search and frequent tasks/i))
                .toBeInTheDocument();
            expect(screen.getAllByText(/servizio ia collegato|connected ai service/i).length)
                .toBeGreaterThan(0);

            await user.click(help);
            expect(screen.getByRole('tooltip')).toHaveTextContent(
                /ricostruisce eventi e relazioni|reconstructs events and relationships/i,
            );
        });

        it('names the phases instead of printing their ids', async () => {
            // The table of what each phase resolves to: its own tab, because it
            // is consulted rather than configured.
            server.use(...baseHandlers(settings()));
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('phases'), path: PATH });

            // The fixture's two phases, named the way a reader can act on.
            expect(await screen.findByText('World analysis')).toBeInTheDocument();
            expect(screen.queryByText('analyst')).not.toBeInTheDocument();
        });
    });

    describe('the tabs', () => {
        it('shows one section at a time, and keeps which one in the URL', async () => {
            // Four settings that have nothing to do with each other plus two
            // things to consult: stacked, the page was a column to scroll
            // looking for the one you came for.
            const user = userEvent.setup();
            server.use(...baseHandlers(settings()));
            renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

            // It opens on the keys, which is where a table that has configured
            // nothing has to start.
            expect(await screen.findByRole('tab', { name: 'Keys', selected: true })).toBeInTheDocument();
            expect(screen.queryByRole('group', { name: /session analysis and report writing/i }))
                .not.toBeInTheDocument();

            await user.click(screen.getByRole('tab', { name: 'Models' }));
            expect(await screen.findByRole('group', { name: /session analysis and report writing/i }))
                .toBeInTheDocument();
            // And the keys are gone: one panel is rendered, not six hidden.
            expect(screen.queryByText(/4f2a/)).not.toBeInTheDocument();
        });

        it('opens on the tab a link asks for', async () => {
            // The bot's refusals link here, and they know which half is missing.
            server.use(...baseHandlers(settings()));
            renderWithProviders(<GuildAiSettingsPage />, { route: tabRoute('storage'), path: PATH });

            expect(await screen.findByRole('tab', { name: 'Storage', selected: true })).toBeInTheDocument();
        });
    });

    describe('the checklist at the top', () => {
        it('names each gap separately, with its own remedy', async () => {
            // The base fixture is a table whose key is in place; this one is the
            // table that has not got there yet, so it says so itself.
            server.use(...baseHandlers(settings({
                missing_providers: ['gemini'],
                credentials: [{
                    provider: 'gemini', secret_key: 'gemini.apiKey', configured: false, hint: null,
                    verify_status: null, verify_error: null, last_verified_at: null, updated_at: null,
                }],
            }), transcription({ usable: false, reason: 'NOT_CONFIGURED' })));
            renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

            // One red line naming a key told nothing about the other three gaps.
            const checklist = await screen.findByRole('region', { name: /colpo d.occhio|at a glance/i });
            expect(checklist).toHaveTextContent(/gemini/i);
            expect(checklist).toHaveTextContent(/nessun motore scelto|no engine chosen/i);
            expect(checklist).toHaveTextContent(/ancora nessuna campagna|no campaign on this server/i);
        });

        it('invites whoever can act, and only them', async () => {
            server.use(...baseHandlers(settings({ can_manage: false })));
            renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

            await screen.findByText(/4f2a/);
            expect(screen.queryByRole('link', { name: /riprendi la configurazione|pick up the configuration/i }))
                .not.toBeInTheDocument();
        });

        it('says nothing is missing once everything is in place', async () => {
            server.use(...baseHandlers(
                settings({
                    ready: true,
                    can_store: true,
                    missing_providers: [],
                    fast: { provider: 'gemini', model: 'gemini-2.5-flash-lite' },
                }),
                transcription({ usable: true, reason: null }),
            ));
            server.use(jsonGet('/guilds/g1/campaigns', [{ id: 1, name: 'Il Trono', is_active: 1 }]));
            renderWithProviders(<GuildAiSettingsPage />, { route: ROUTE, path: PATH });

            const complete = await screen.findByText(/non manca niente|nothing missing/i);
            expect(complete).not.toBeVisible();
            await userEvent.click(screen.getByText(/this table at a glance/i, { selector: 'summary' }));
            expect(complete).toBeVisible();
        });
    });
});
