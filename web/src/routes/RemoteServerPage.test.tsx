import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RemoteServerPage } from './RemoteServerPage';
import { renderWithProviders } from '../test/renderWithProviders';
import { jsonGet, server } from '../test/server';
import type { TranscriptionSettings, WakeMethod } from '../api/types';

const ROUTE = '/guilds/g1/remote';
const PATH = '/guilds/:guildId/remote';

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
        cloud: { provider: 'openai', model: 'gpt-4o-mini-transcribe', concurrency: 2 },
        batch: { model: 'gemini-3.7-flash' },
        usable: true,
        reason: null,
        cloud_usd_per_minute: null,
        ...overrides,
    };
}

const WAKE_METHODS: WakeMethod[] = [
    { id: 'udp', label: 'Magic packet', description: 'On the same LAN.', fields: [] },
    {
        id: 'iliadbox',
        label: 'Iliadbox / Freebox router API',
        description: 'Has the router emit the magic packet.',
        fields: [
            { name: 'router_url', kind: 'text', label: 'Router address', hint: null, required: true, placeholder: null, secret: false },
            { name: 'password', kind: 'text', label: 'Router admin password', hint: null, required: true, placeholder: null, secret: true },
        ],
    },
];

function baseHandlers(transcriptionBody = transcription()) {
    return [
        jsonGet('/guilds/g1', { id: 'g1', name: 'My table', icon: null, canManage: true, deck: { motif: null, ground: null, metal: null } }),
        jsonGet('/guilds/g1/ai-settings/transcription', transcriptionBody),
        jsonGet('/guilds/g1/ai-settings/wake-methods', WAKE_METHODS),
        // A machine that does not answer is the default state of the fixture,
        // as it is of a real one. Individual tests override it.
        jsonGet('/guilds/g1/ai-settings/transcription/status', {
            status: 'UNREACHABLE', detail: null, checked_at: 1, health: null,
            capabilities: { app: false, asr: false, ollama: false, ollama_detail: null },
        }),
    ];
}

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

/**
 * One page for one computer.
 *
 * These tests used to live on the AI settings page, where the machine was drawn
 * only while `engine === 'remote'` — which is exactly the bug this page exists
 * to fix, so they belong here now.
 */
describe('RemoteServerPage', () => {
    it('shows the machine even when the table transcribes somewhere else', async () => {
        // The whole point: this table sends its audio to a Gemini batch, and
        // its computer is still a computer — Ollama answers from that address.
        server.use(...baseHandlers(transcription({ engine: 'batch' })));
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByDisplayValue('http://100.64.0.1:3001')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /ricontrolla|check again/i })).toBeInTheDocument();
    });

    it('says it is experimental and what has to be installed', async () => {
        const user = userEvent.setup();
        server.use(...baseHandlers());
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        expect(await screen.findAllByText(/sperimentale|experimental/i)).not.toHaveLength(0);
        await user.click(screen.getByRole('button', { name: /how it works: the machine/i }));
        expect(screen.getByText(/lesta-penna-ai-server/)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: /companion/i })).toHaveAttribute(
            'href',
            expect.stringContaining('SELF-HOSTING.md'),
        );
    });

    it('does not ask for an Ollama address: it is one machine behind one door', async () => {
        // It used to be a second field, and before that a guess at port 11434
        // on the same host — which needed a second thing to be reachable, and
        // was silently wrong when it was not. The companion app proxies Ollama
        // now, so the address here is the only one there is.
        server.use(...baseHandlers(transcription({
            remote: { ...transcription().remote, ollama_url: 'http://100.64.0.1:11434/v1' } as never,
        })));
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        await screen.findByDisplayValue('http://100.64.0.1:3001');
        expect(screen.queryByDisplayValue('http://100.64.0.1:11434/v1')).toBeNull();
    });

    it('reports what the machine can do, not just that it answered', async () => {
        // "On" never said whether the thing you were about to use was among the
        // things that were on. Ollama usually was not, and nothing said so.
        server.use(
            jsonGet('/guilds/g1/ai-settings/transcription/status', {
                status: 'OK', detail: null, checked_at: 1, health: null,
                capabilities: {
                    app: true, asr: true, ollama: false,
                    ollama_detail: 'connect ECONNREFUSED 127.0.0.1:11434',
                },
            }),
            ...baseHandlers(),
        );
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByText(/trascrizione|speech-to-text/i)).toBeInTheDocument();
        expect(screen.getByText('Ollama')).toBeInTheDocument();
        expect(screen.getByText(/ECONNREFUSED/)).toBeInTheDocument();
    });

    it('draws the fields the wake method declares', async () => {
        // The page knows nothing about routers: the fields come from the server,
        // so adding a way to switch a computer on does not touch this file.
        server.use(...baseHandlers(transcription({
            remote: {
                ...transcription().remote,
                wake: {
                    mac_address: 'AA:BB:CC:DD:EE:FF',
                    method: 'iliadbox',
                    options: {},
                    configured_secrets: [],
                },
            },
        })));
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByText('Router address')).toBeInTheDocument();
        expect(screen.getByText('Router admin password')).toBeInTheDocument();
    });

    it('offers the magic packet without asking for any credential', async () => {
        // The reason this panel came back: `udp` declares no fields at all, so
        // nothing on screen asks for a router password.
        server.use(...baseHandlers());
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByText(/accensione a pc spento|switching it on when it is off/i))
            .toBeInTheDocument();
        expect(screen.queryByText('Router admin password')).toBeNull();
    });

    // Switching on a machine that is on, or off one that is already off, are the
    // two presses that can only disappoint. The panel knows which is which
    // because it has just probed the machine.
    function readyToBeSwitched() {
        return transcription({
            remote: {
                ...transcription().remote,
                shutdown_enabled: true,
                shutdown_token_configured: true,
                wake: {
                    mac_address: 'AA:BB:CC:DD:EE:FF',
                    method: 'udp',
                    options: {},
                    configured_secrets: [],
                },
            },
        });
    }

    it('offers only «turn it on» while the machine is off', async () => {
        server.use(...baseHandlers(readyToBeSwitched()));
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByRole('button', { name: /^accendi$|^turn it on$/i })).toBeEnabled();
        expect(screen.getByRole('button', { name: /^spegni$|^shut it down$/i })).toBeDisabled();
    });

    it('offers only «shut it down» while the machine is on', async () => {
        server.use(
            jsonGet('/guilds/g1/ai-settings/transcription/status', {
                status: 'OK', detail: null, checked_at: 1, health: null,
                capabilities: { app: true, asr: true, ollama: true, ollama_detail: null },
            }),
            ...baseHandlers(readyToBeSwitched()),
        );
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        // The probe answers after the first paint: the buttons are right only
        // once it has, so this waits for the state rather than the element.
        await waitFor(() => {
            expect(screen.getByRole('button', { name: /^spegni$|^shut it down$/i })).toBeEnabled();
        });
        expect(screen.getByRole('button', { name: /^accendi$|^turn it on$/i })).toBeDisabled();
    });

    it('says whether it is on, and what it is running', async () => {
        // The one fact somebody opens this page for before a session.
        server.use(jsonGet('/guilds/g1/ai-settings/transcription/status', {
            status: 'OK',
            detail: null,
            checked_at: Date.parse('2026-08-13T12:04:00Z'),
            capabilities: { app: true, asr: true, ollama: true, ollama_detail: null },
            health: {
                gpu: true, accelerator: 'RTX 5060 TI (CUDA)', model: 'large-v3',
                cpu: null, cpu_cores: null, total_memory: null, free_memory: null, uptime_seconds: 4_200,
            },
        }), ...baseHandlers());
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByText(/^acceso$|^on$/i)).toBeInTheDocument();
        // Accelerator and loaded model on one line: "on" alone does not tell
        // you whether the machine is running the model you chose.
        expect(screen.getByText(/RTX 5060 TI.*large-v3/)).toBeInTheDocument();
        expect(screen.getByText(/1h 10m/)).toBeInTheDocument();
    });

    it('renders a switched-off machine as a state, not a failure', async () => {
        server.use(...baseHandlers());
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        // Being off is the normal state of somebody's home computer.
        const badge = await screen.findByText(/^spento$|^off$/i);
        expect(badge).toHaveClass('badge-neutral');
    });

    it('will not shut down a machine with no shutdown token stored', async () => {
        server.use(
            jsonGet('/guilds/g1/ai-settings/transcription/status', {
                status: 'OK', detail: null, checked_at: 1, health: null,
                capabilities: { app: true, asr: true, ollama: false, ollama_detail: null },
            }),
            ...baseHandlers(transcription({
                remote: {
                    ...transcription().remote,
                    auth_token_configured: true,
                    shutdown_enabled: true,
                    wake: { mac_address: 'AA:BB:CC:DD:EE:FF', method: 'udp', options: {}, configured_secrets: [] },
                },
            })),
        );
        renderWithProviders(<RemoteServerPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByRole('button', { name: /^spegni$|^shut it down$/i })).toBeDisabled();
        // And it says which field fixes it, next to the button.
        expect(screen.getByText(/token di spegnimento qui sotto|shutdown token below/i)).toBeInTheDocument();
    });
});
