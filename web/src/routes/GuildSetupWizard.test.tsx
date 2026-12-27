import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GuildSetupWizard } from './GuildSetupWizard';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, server } from '../test/server';
import type { GuildAiSettings, TranscriptionSettings } from '../api/types';

const ROUTE = '/guilds/g1/setup';
const PATH = '/guilds/:guildId/setup';

function settings(overrides: Partial<GuildAiSettings> = {}): GuildAiSettings {
    return {
        guild_id: 'g1',
        quality: null,
        fast: null,
        image: null,
        embedding: { provider: 'gemini', model: 'gemini-embedding-001' },
        embedding_options: [{ provider: 'gemini', model: 'gemini-embedding-001' }],
        embedding_recommended_model: null,
        effective: [],
        credentials: [
            {
                provider: 'openai', secret_key: 'openai.apiKey', configured: false, hint: null,
                verify_status: null, verify_error: null, last_verified_at: null, updated_at: null,
            },
            {
                provider: 'gemini', secret_key: 'gemini.apiKey', configured: false, hint: null,
                verify_status: null, verify_error: null, last_verified_at: null, updated_at: null,
            },
        ],
        ready: false,
        can_store: false,
        can_transcribe: false,
        missing_providers: ['gemini'],
        can_manage: true,
        ...overrides,
    };
}

function transcription(overrides: Partial<TranscriptionSettings> = {}): TranscriptionSettings {
    return {
        engine: null,
        batch_paid_confirmed: false,
        remote: {
            url: null,
            model: null,
            auth_token_configured: false,
            shutdown_token_configured: false,
            shutdown_enabled: false,
            ollama_url: null,
            wake: { mac_address: null, method: 'udp', options: {}, configured_secrets: [] },
        },
        cloud: { provider: 'openai', model: 'gpt-4o-mini-transcribe', concurrency: 2 },
        batch: { model: 'gemini-3.7-flash' },
        usable: false,
        reason: 'NOT_CONFIGURED',
        cloud_usd_per_minute: null,
        ...overrides,
    };
}

/** A table that has not brought a bucket yet, which is where a new one starts. */
const STORAGE = {
    provider: null, endpoint_fields: null, bucket: null, access_key_id: null, endpoint: null,
    secret_configured: false, secret_hint: null, verify_status: null, verify_error: null,
    last_verified_at: null,
    janitor: {
        enabled: true, quota_gb: null, raw_audio_retention_days: null,
        decided_by: null, decided_at: null,
    },
    usable: false,
};

/** A bucket connected AND its cleanup policy decided: the whole wizard, done. */
const STORAGE_READY = {
    ...STORAGE,
    provider: 'backblaze',
    bucket: 'registrazioni-del-tavolo',
    access_key_id: '0035f00d',
    secret_configured: true,
    usable: true,
    janitor: {
        enabled: true, quota_gb: 10, raw_audio_retention_days: 30,
        decided_by: 'u-me', decided_at: 1,
    },
};

const STORAGE_PROVIDERS = [{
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

function handlers(
    settingsBody = settings(),
    campaigns: unknown[] = [],
    transcriptionBody = transcription(),
) {
    return [
        jsonGet('/guilds/g1/ai-settings', settingsBody),
        jsonGet('/guilds/g1/ai-settings/models', {
            provider: 'gemini', quality: [], fast: [], transcription: [], image: [], refreshed_at: null, source: 'catalog',
        }),
        jsonGet('/guilds/g1/ai-settings/transcription', transcriptionBody),
        jsonGet('/guilds/g1/ai-settings/transcription/models', { models: [], current: null, reason: null }),
        jsonGet('/guilds/g1/ai-settings/transcription/status', {
            status: 'NOT_CONFIGURED', detail: null, checked_at: 1, health: null,
        }),
        jsonGet('/guilds/g1/ai-settings/wake-methods', []),
        jsonGet('/guilds/g1/ai-settings/storage', STORAGE),
        jsonGet('/guilds/g1/ai-settings/storage-providers', STORAGE_PROVIDERS),
        jsonGet('/guilds/g1/campaigns', campaigns),
        // The hub reads the half of the setup that happens in Discord from the
        // server, and the roster from the campaign, when there is one.
        jsonGet('/guilds/g1', {
            id: 'g1', name: 'The Long Rest', icon: null, canManage: true,
            deck: { motif: null, ground: null, metal: null },
            discord: { commandChannel: false, summaryChannel: false, recapEmails: false },
        }),
        // Step four holds the sheet and the voice channel: with a campaign in
        // the fixture they are both on screen.
        jsonGet('/campaigns/7/voice', { bot_in_voice: false, present: [] }),
        // The models step counts the campaign's memory too: a fixture that means
        // «the AI side is done» has to have chosen one.
        jsonGet('/campaigns/7/ai-settings/embedding', {
            model: 'gemini-embedding-001', dimension: 3072, fragments: 0, options: [],
        }),
        jsonGet('/campaigns/7', {
            id: 7, name: 'Il Trono', myRole: 'MASTER', canWrite: true, canManageMembers: true,
            currentYear: 1492, currentLocation: null,
            partyAlignment: { moral: null, ethical: null }, party: [], lastSession: null,
            counts: {
                sessions: 0, openQuests: 0, npcs: 0, locations: 0,
                factions: 0, inventory: 0, artifacts: 0, bestiary: 0,
            },
        }),
        jsonGet('/me', { id: 'u-me', username: 'aldric', globalName: 'Aldric', avatar: null }),
        jsonGet('/campaigns/7/characters/me/all', [{
            short_id: 'didd1', id: 1, status: 'ACTIVE', retired_at: null,
            user_id: 'u-me', character_name: 'Aldric', race: null, class: null,
            description: null, email: null, is_manual: false,
        }]),
        jsonGet('/campaigns/7/party', {
            name: 'The Company', factionShortId: null, alignmentSource: 'campaign',
            alignment: { moral: { score: 0, label: 'NEUTRAL' }, ethical: { score: 0, label: 'NEUTRAL' }, cell: 'TN' },
            members: [],
        }),
    ];
}

describe('GuildSetupWizard', () => {
    beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
    afterEach(() => server.resetHandlers());
    afterAll(() => server.close());

    describe('the hub', () => {
        it('offers two wizards and says which is still owed', async () => {
            // Two rather than one long stepper: a key is fetched from a provider
            // console and a bucket is opened at a storage company, so somebody
            // who has done half comes back to the half that is left.
            server.use(...handlers());
            renderWithProviders(<GuildSetupWizard />, { route: ROUTE, path: PATH });

            expect(await screen.findByRole('heading', { name: /configura questo tavolo|set this table up/i }))
                .toBeInTheDocument();
            expect(screen.getByText(/chiavi ia|ai keys/i)).toBeInTheDocument();
            expect(screen.getByText(/archiviazione|^storage$/i)).toBeInTheDocument();
            // The server's two steps plus the two wizards inside the second of
            // them: nothing is configured here, so every one of them says so.
            // Steps three and four are a campaign's, on the campaign's own page.
            expect(screen.getAllByText(/da fare|to do/i).length).toBe(4);
        });

        it('says «resume», not «start», to a table that has already begun', async () => {
            // The storage draft is saved a step at a time now, so coming back with
            // a provider chosen and a bucket named is the normal state. «Start»
            // there reads as an offer to throw that away.
            server.use(
                jsonGet('/guilds/g1/ai-settings/storage', {
                    ...STORAGE, provider: 'backblaze', bucket: 'il-mio-bucket',
                }),
                ...handlers(),
            );
            renderWithProviders(<GuildSetupWizard />, { route: ROUTE, path: PATH });

            await screen.findByRole('heading', { level: 1 });
            await waitFor(() => expect(
                screen.getByText(/^archiviazione$|^storage$/i).closest('section'),
            ).toHaveTextContent(/riprendi|resume/i));
        });

        it('shouts only where something is still owed', async () => {
            // The rule of this page: a control that has to be pressed carries the
            // bright style, one that is merely available in case something was
            // typed wrong keeps the quiet one. Loud everywhere is loud nowhere.
            server.use(...handlers(
                settings({ ready: true, can_store: true, can_transcribe: true, missing_providers: [] }),
                [{ id: 7, name: 'Il Trono', isActive: true, worldConfigured: false, expectedPlayers: 2 }],
                transcription({ usable: true, reason: null }),
            ));
            renderWithProviders(<GuildSetupWizard />, { route: ROUTE, path: PATH });

            // The keys are done, so that card is quiet; the storage has no
            // bucket at all, so its own button is the loud one.
            const review = await screen.findAllByRole('button', { name: /rivedi|review/i });
            expect(review[0]).not.toHaveClass('primary');
            expect(screen.getByRole('button', { name: /^inizia$|^start$/i })).toHaveClass('primary');
        });

        it("walks the two of the four steps that are the server's", async () => {
            // The same numbering as the welcome message the bot sends: one setup
            // seen in two places, not two setups. Three and four belong to a
            // campaign, and a server has more than one.
            server.use(...handlers());
            renderWithProviders(<GuildSetupWizard />, { route: ROUTE, path: PATH });

            await screen.findByRole('heading', { level: 1 });
            expect(screen.getByText(/1\. .*(canali di discord|discord channels)/i)).toBeInTheDocument();
            expect(screen.getByText(/2\. .*(chiave ia|ai key)/i)).toBeInTheDocument();
            expect(screen.queryByText(/^3\. /)).not.toBeInTheDocument();
            expect(screen.queryByText(/^4\. /)).not.toBeInTheDocument();
        });

        it('says the server stays shut until both its steps are done', async () => {
            server.use(...handlers());
            renderWithProviders(<GuildSetupWizard />, { route: ROUTE, path: PATH });

            expect(await screen.findByText(/non registra niente|records nothing/i))
                .toBeInTheDocument();
        });

        it("does not offer a campaign form: this page is the server's", async () => {
            // Asking for a campaign here is what forced this page to work out
            // which campaign it was talking about, and to answer that question
            // wrongly in three different ways.
            server.use(...handlers());
            renderWithProviders(<GuildSetupWizard />, { route: ROUTE, path: PATH });

            await screen.findByRole('heading', { level: 1 });
            expect(screen.queryByLabelText(/^Campaign name/)).not.toBeInTheDocument();
        });

        it('opens up once both halves are in place', async () => {
            server.use(
                jsonGet('/guilds/g1/ai-settings/storage', STORAGE_READY),
                ...handlers(
                    settings({ ready: true, can_store: true, can_transcribe: true, missing_providers: [] }),
                    [{ id: 7, name: 'Il Trono', isActive: true, worldConfigured: true, expectedPlayers: 1 }],
                    transcription({ usable: true, reason: null }),
                ),
            );
            renderWithProviders(<GuildSetupWizard />, { route: ROUTE, path: PATH });

            await screen.findByRole('heading', { level: 1 });
            // The second step and the two wizards inside it. The channels and the
            // roster are still owed, so the page does not claim the table is ready.
            await waitFor(() => expect(screen.getAllByText(/^fatto$|^done$/i).length).toBeGreaterThanOrEqual(3));
        });

        it('points at the campaigns once the server itself is set up', async () => {
            // The setup goes on, on another page: the last two steps belong to a
            // campaign, and the deck is where a campaign is made. This page used
            // to end in a dialog about a campaign the reader had not chosen.
            server.use(
                jsonGet('/guilds/g1', {
                    id: 'g1', name: 'The Long Rest', icon: null, canManage: true,
                    deck: { motif: null, ground: null, metal: null },
                    discord: { commandChannel: true, summaryChannel: true, recapEmails: false },
                }),
                jsonGet('/guilds/g1/ai-settings/storage', STORAGE_READY),
                ...handlers(
                    settings({ ready: true, can_store: true, can_transcribe: true, missing_providers: [] }),
                    [],
                    transcription({ usable: true, reason: null }),
                ),
            );
            renderWithProviders(<GuildSetupWizard />, { route: ROUTE, path: PATH });

            expect(await screen.findByRole('link', { name: /vai alle campagne|go to the campaigns/i }))
                .toHaveAttribute('href', '/guilds/g1/campaigns');
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        });

        it('calls the keys done without waiting on a second request', async () => {
            // The state used to come from the transcription query: while that was
            // in flight the card said «to do», and if it failed it kept saying
            // it. A page whose job is naming what is missing must not name the
            // wrong thing, so both halves come from the settings response the
            // gate itself is computed from.
            server.use(...handlers(
                settings({ can_transcribe: true, missing_providers: [] }),
                [],
                transcription({ usable: false, reason: 'NOT_CONFIGURED' }),
            ));
            renderWithProviders(<GuildSetupWizard />, { route: ROUTE, path: PATH });

            await screen.findByRole('heading', { level: 1 });
            // Storage, plus the three steps this fixture leaves undone: what is
            // being pinned is that the KEYS card is not among them.
            expect(screen.getByText(/^chiavi ia$|^ai keys$/i).closest('section'))
                .toHaveTextContent(/fatto|done/i);
        });

        it('tells a viewer who cannot save, once, instead of per control', async () => {
            server.use(...handlers(settings({ can_manage: false })));
            renderWithProviders(<GuildSetupWizard />, { route: ROUTE, path: PATH });

            expect(await screen.findByText(/gestisci server|manage server/i)).toBeInTheDocument();
        });
    });

    describe('the keys wizard', () => {
        const KEYS_ROUTE = '/guilds/g1/setup?w=keys';

        it('opens on the key, because nothing else works without one', async () => {
            server.use(...handlers());
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            expect(await screen.findByRole('heading', { level: 2 })).toHaveTextContent(
                /collega un servizio ia|connect an ai service/i,
            );
        });

        it('makes the embedding default explicit and recommends Qwen on the table PC', async () => {
            let saved: unknown = null;
            server.use(
                ...handlers(settings({
                    quality: { provider: 'gemini', model: 'gemini-3-pro' },
                    fast: { provider: 'gemini', model: 'gemini-3-flash' },
                    embedding: null,
                    embedding_options: [{ provider: 'ollama', model: 'qwen3-embedding:0.6b' }],
                    embedding_recommended_model: 'qwen3-embedding:0.6b',
                    can_transcribe: true,
                    missing_providers: [],
                    credentials: [{
                        provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: 'jH-Q',
                        verify_status: 'OK', verify_error: null, last_verified_at: 1, updated_at: 1,
                    }],
                })),
                http.put('/api/v1/guilds/g1/ai-settings', async ({ request }) => {
                    saved = await request.json();
                    return HttpResponse.json(settings());
                }),
            );
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            expect(await screen.findByRole('combobox', { name: /choose what to index with/i }))
                .toHaveValue('ollama\0qwen3-embedding:0.6b');
            expect(screen.getByText(/automatically asks the companion app to install/i)).toBeInTheDocument();
            await userEvent.setup().click(screen.getByRole('button', { name: /^save$/i }));
            expect(saved).toEqual({ embedding: { provider: 'ollama', model: 'qwen3-embedding:0.6b' } });
        });

        it('saves and verifies in one press, then clears the field', async () => {
            // Someone pasting a key for the first time cannot tell a typo from a
            // provider being down, and both answers come from the same round trip.
            const user = userEvent.setup();
            let stored: Record<string, unknown> | null = null;
            server.use(
                ...handlers(),
                http.put('/api/v1/guilds/g1/ai-settings/credentials/gemini', async ({ request }) => {
                    stored = (await request.json()) as Record<string, unknown>;
                    return new HttpResponse(null, { status: 204 });
                }),
                http.post('/api/v1/guilds/g1/ai-settings/credentials/gemini/test', () =>
                    HttpResponse.json({ provider: 'gemini', status: 'OK', detail: null, model: 'gemini-3.1-flash-lite' })),
            );
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            const field = await screen.findByPlaceholderText(/incolla la chiave|paste the key/i);
            await user.type(field, 'AIza-una-chiave');
            await user.click(screen.getByRole('button', { name: /salva e verifica|save and verify/i }));

            expect(stored).toEqual({ api_key: 'AIza-una-chiave' });
            expect(await screen.findByText(/ha accettato la chiave|accepted the key/i)).toBeInTheDocument();
            expect(field).toHaveValue('');
        });

        it('offers cloud keys only: local hardware covers no phase on its own', async () => {
            server.use(...handlers());
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            expect(await screen.findByRole('radio', { name: /gemini/i })).toBeInTheDocument();
            // A table that started here would finish the wizard and still not
            // record: the machine is a second choice, made a step later.
            expect(screen.queryByRole('radio', { name: /hardware/i })).not.toBeInTheDocument();
        });

        it('opens on the provider the table already uses, not on the default one', async () => {
            // Reported from a real table: one OpenAI key stored, and the step came
            // up on Gemini with an empty field — which reads as «my key did not
            // take», about a key that is there. Not verified yet, so this is still
            // the first unfinished step.
            server.use(...handlers(settings({
                credentials: [{
                    provider: 'openai', secret_key: 'openai.apiKey', configured: true, hint: 'sk-Q',
                    verify_status: null, verify_error: null, last_verified_at: null, updated_at: 1,
                }],
            })));
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            expect(await screen.findByRole('radio', { name: /openai/i })).toBeChecked();
            expect(screen.getByRole('radio', { name: /gemini/i })).not.toBeChecked();
        });

        it('opens where the table stopped, not back at a key it already has', async () => {
            server.use(...handlers(settings({
                credentials: [{
                    provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: 'jH-Q',
                    verify_status: 'OK', verify_error: null, last_verified_at: 1, updated_at: 1,
                }],
                missing_providers: [],
            })));
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            expect(await screen.findByRole('heading', { level: 2 })).toHaveTextContent(
                /quali modelli|which models/i,
            );
        });

        it('offers the table\u2019s computer only when the machine answers for Ollama', async () => {
            // A server with no computer of its own attached was shown «the
            // table's computer» as a choice, and choosing it pointed a phase at
            // nothing. The status endpoint says NOT_CONFIGURED here.
            server.use(...handlers(settings({
                credentials: [{
                    provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: 'jH-Q',
                    verify_status: 'OK', verify_error: null, last_verified_at: 1, updated_at: 1,
                }],
                missing_providers: [],
            })));
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            await screen.findAllByRole('combobox', { name: /servizio ia|ai service/i });
            expect(screen.getAllByRole('option', { name: /gemini/i }).length).toBeGreaterThan(0);
            expect(screen.queryByRole('option', { name: /computer/i })).not.toBeInTheDocument();
        });

        it('offers it once that machine says it serves Ollama', async () => {
            server.use(
                // First match wins, so the machine's own answer goes ahead of
                // the default NOT_CONFIGURED one.
                jsonGet('/guilds/g1/ai-settings/transcription/status', {
                    status: 'OK', detail: null, checked_at: 1, health: null,
                    capabilities: { app: true, asr: true, ollama: true, ollama_detail: null },
                }),
                ...handlers(settings({
                    credentials: [{
                        provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: 'jH-Q',
                        verify_status: 'OK', verify_error: null, last_verified_at: 1, updated_at: 1,
                    }],
                    missing_providers: [],
                })),
            );
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            expect(await screen.findAllByRole('option', { name: /computer/i })).not.toHaveLength(0);
        });

        it('picks the only verified service instead of asking a question with one answer', async () => {
            // Reported from a real table (#000002): one Gemini key, no models
            // chosen yet, and the step came up on «choose a verified service»
            // whose list had exactly one entry.
            server.use(...handlers(settings({
                credentials: [{
                    provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: 'jH-Q',
                    verify_status: 'OK', verify_error: null, last_verified_at: 1, updated_at: 1,
                }],
                missing_providers: [],
            })));
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            const selects = await screen.findAllByRole('combobox', { name: /servizio ia|ai service/i });
            await waitFor(() => expect(selects[0]).toHaveValue('gemini'));
        });

        it('keeps the model it worked out when the settings are fetched again', async () => {
            // A window regaining focus is enough to refetch, and the step used to
            // re-hydrate from that answer every time — writing the stored value,
            // still empty, over the model it had just chosen. From the outside the
            // model select emptied itself while you were looking at it.
            const model = (id: string, recommended: boolean) => ({
                id, label: null, recommended,
                input_per_million: 1, output_per_million: 2, per_minute_usd: null,
                per_image_usd: null, context_tokens: 1000, runs_on_your_hardware: false,
                included_in_subscription: false, size_on_disk_mb: null,
            });
            let fetched = 0;
            // Overrides first: msw takes the first handler that matches, and
            // `handlers()` carries its own, empty, model list.
            server.use(
                jsonGet('/guilds/g1/ai-settings/models', {
                    provider: 'gemini',
                    quality: [model('gemini-3-pro', true), model('gemini-3-flash', false)],
                    fast: [model('gemini-3-flash', true)],
                    transcription: [], image: [], refreshed_at: null, source: 'catalog',
                }),
                http.get('/api/v1/guilds/g1/ai-settings', () => {
                    fetched++;
                    // The answer CHANGES between reads, as it does in life: the key
                    // gets checked again and carries a new timestamp. React Query
                    // shares an unchanged object, so a reply identical to the last
                    // one would not re-render anything and would prove nothing.
                    return HttpResponse.json(settings({
                        credentials: [{
                            provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: 'jH-Q',
                            verify_status: 'OK', verify_error: null,
                            last_verified_at: fetched, updated_at: fetched,
                        }],
                        missing_providers: [],
                    }));
                }),
                ...handlers(),
            );
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            const selects = await screen.findAllByRole('combobox', { name: /modello da usare|model to use/i });
            // Empty until somebody chooses: the model is the decision this step
            // exists to take, and one already filled in is one nobody reads.
            expect(selects[0]).toHaveValue('');

            const user = userEvent.setup();
            await screen.findAllByRole('option', { name: /gemini-3-flash/i });
            await user.selectOptions(selects[0], 'gemini-3-flash');
            expect(selects[0]).toHaveValue('gemini-3-flash');

            const before = fetched;
            window.dispatchEvent(new Event('visibilitychange'));
            await waitFor(() => expect(fetched).toBeGreaterThan(before));
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(selects[0]).toHaveValue('gemini-3-flash');
        });

        it('defaults a new Gemini table to direct transcription', async () => {
            server.use(...handlers(settings({
                quality: { provider: 'gemini', model: 'gemini-3-pro' },
                fast: { provider: 'gemini', model: 'gemini-3-flash' },
                credentials: [{
                    provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: 'jH-Q',
                    verify_status: 'OK', verify_error: null, last_verified_at: 1, updated_at: 1,
                }],
                missing_providers: [],
            })));
            const user = userEvent.setup();
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            await user.click(await screen.findByRole('radio', { name: /google gemini/i }));

            expect(screen.queryByText(/come trascrive gemini|how gemini transcribes/i))
                .not.toBeInTheDocument();
            expect(screen.getByText(/modello di trascrizione|transcription model/i)).toBeInTheDocument();
            expect(screen.queryByText(/modello batch|batch model/i)).not.toBeInTheDocument();

            // And the step heads itself: the shared section used to print its
            // own title under the wizard's, twice over with the same sentence.
            expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1);
        });

        it('keeps the model in the catalogue: no hand-typed id, no leftover from another provider', async () => {
            // A qwen id saved when the table pointed at its own machine was
            // surviving under Google Gemini as «another model…», which reads as
            // a select nobody refreshed.
            let saved: Record<string, unknown> | null = null;
            server.use(
                jsonGet('/guilds/g1/ai-settings/models', {
                    provider: 'gemini',
                    quality: [{
                        id: 'gemini-3-pro', label: 'gemini-3-pro', recommended: true,
                        input_per_million: 1, output_per_million: 5,
                        per_minute_usd: null, per_image_usd: null, context_tokens: 1_000_000,
                        runs_on_your_hardware: false, included_in_subscription: false,
                        size_on_disk_mb: null,
                    }],
                    fast: [{
                        id: 'gemini-3-pro', label: 'gemini-3-pro', recommended: true,
                        input_per_million: 1, output_per_million: 5,
                        per_minute_usd: null, per_image_usd: null, context_tokens: 1_000_000,
                        runs_on_your_hardware: false, included_in_subscription: false,
                        size_on_disk_mb: null,
                    }],
                    transcription: [], image: [], refreshed_at: null, source: 'catalog',
                }),
                ...handlers(settings({
                    quality: { provider: 'gemini', model: 'qwen3:14b' },
                    credentials: [{
                        provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: 'jH-Q',
                        verify_status: 'OK', verify_error: null, last_verified_at: 1, updated_at: 1,
                    }],
                    missing_providers: [],
                })),
                http.put('/api/v1/guilds/g1/ai-settings', async ({ request }) => {
                    saved = (await request.json()) as Record<string, unknown>;
                    return HttpResponse.json(settings());
                }),
            );
            const user = userEvent.setup();
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            await screen.findAllByRole('option', { name: /gemini-3-pro/i });
            expect(screen.queryByDisplayValue('qwen3:14b')).not.toBeInTheDocument();
            expect(screen.queryByRole('option', { name: /un altro modello|another model/i }))
                .not.toBeInTheDocument();

            // The other group has a service but no model yet, and the step holds
            // the Save until every service picked has one.
            const models = screen.getAllByRole('combobox', { name: /modello da usare|model to use/i });
            await user.selectOptions(models[1], 'gemini-3-pro');

            await user.click(screen.getByRole('button', { name: /^salva$|^save$/i }));
            expect(saved).toMatchObject({ quality: { provider: 'gemini', model: 'gemini-3-pro' } });
        });

        it('takes a stored key back, after asking', async () => {
            let removed = false;
            server.use(
                ...handlers(settings({
                    credentials: [{
                        provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: 'jH-Q',
                        verify_status: 'OK', verify_error: null, last_verified_at: 1, updated_at: 1,
                    }],
                    missing_providers: [],
                })),
                http.delete('/api/v1/guilds/g1/ai-settings/credentials/gemini', () => {
                    removed = true;
                    return new HttpResponse(null, { status: 204 });
                }),
            );
            const user = userEvent.setup();
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            // The wizard opens on the models step once a key is verified, so
            // the key step is reached the way somebody reaches it: by going back.
            await user.click(await screen.findByRole('button', { name: /indietro|back/i }));
            await user.click(await screen.findByRole('button', { name: /rimuovi|remove/i }));
            await user.click(screen.getAllByRole('button', { name: /rimuovi|remove/i }).at(-1)!);

            await waitFor(() => expect(removed).toBe(true));
        });

        it('sends a machine with no speech model to the page that installs one', async () => {
            server.use(
                jsonGet('/guilds/g1/ai-settings/transcription/status', {
                    status: 'OK', detail: null, checked_at: 1, health: null,
                    capabilities: { app: true, asr: false, ollama: true, ollama_detail: null },
                }),
                ...handlers(settings({
                    quality: { provider: 'gemini', model: 'gemini-3-pro' },
                    fast: { provider: 'gemini', model: 'gemini-3-flash' },
                    credentials: [{
                        provider: 'gemini', secret_key: 'gemini.apiKey', configured: true, hint: 'jH-Q',
                        verify_status: 'OK', verify_error: null, last_verified_at: 1, updated_at: 1,
                    }],
                    missing_providers: [],
                })),
            );
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            // The audio step, where the companion app cannot be chosen: saying
            // why and stopping there leaves the reader to find the page that
            // fixes it.
            const remote = await screen.findByRole('radio', { name: /companion app/i });
            expect(remote).toBeDisabled();
            expect(screen.getByRole('link', { name: /server remoto|remote server/i }))
                .toHaveAttribute('href', '/guilds/g1/remote');
        });

        it('never asks for a bucket: that is the other wizard', async () => {
            server.use(...handlers());
            renderWithProviders(<GuildSetupWizard />, { route: KEYS_ROUTE, path: PATH });

            await screen.findByRole('heading', { level: 2 });
            expect(screen.queryByRole('combobox', { name: /provider/i })).not.toBeInTheDocument();
        });
    });

    describe('the storage wizard', () => {
        const STORAGE_ROUTE = '/guilds/g1/setup?w=storage';

        it('opens on the bucket form', async () => {
            server.use(...handlers());
            renderWithProviders(<GuildSetupWizard />, { route: STORAGE_ROUTE, path: PATH });

            expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(
                /archiviazione|storage/i,
            );
            expect(await screen.findByRole('combobox', { name: /provider/i })).toBeInTheDocument();
        });

        it('walks the same form a step at a time: bucket, keys, cleanup', async () => {
            // The same three-step shape as the keys wizard, and the same form
            // the settings page shows all at once — not a second copy of it.
            const user = userEvent.setup();
            server.use(...handlers());
            renderWithProviders(<GuildSetupWizard />, { route: STORAGE_ROUTE, path: PATH });

            await screen.findByRole('combobox', { name: /provider/i });
            expect(screen.getByRole('list', { name: /archiviazione|storage/i })).toBeInTheDocument();
            expect(screen.queryByPlaceholderText(/incollala|paste it here/i)).not.toBeInTheDocument();

            await user.click(screen.getByRole('button', { name: /avanti|next/i }));
            expect(screen.getByPlaceholderText(/incollala|paste it here/i)).toBeInTheDocument();
            expect(screen.queryByRole('combobox', { name: /provider/i })).not.toBeInTheDocument();

            await user.click(screen.getByRole('button', { name: /avanti|next/i }));
            expect(screen.getByRole('group', { name: /pulizia automatica|automatic cleanup/i })).toBeInTheDocument();
            expect(screen.queryByPlaceholderText(/incollala|paste it here/i)).not.toBeInTheDocument();
        });

        it('never asks for an AI key: that is the other wizard', async () => {
            server.use(...handlers());
            renderWithProviders(<GuildSetupWizard />, { route: STORAGE_ROUTE, path: PATH });

            await screen.findByRole('heading', { level: 1 });
            expect(screen.queryByPlaceholderText(/incolla la chiave|paste the key/i)).not.toBeInTheDocument();
        });
    });
});
