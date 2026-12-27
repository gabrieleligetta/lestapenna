import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StorageSettings } from './StorageSettings';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, server } from '../test/server';
import type { StorageProvider, StorageSettings as StorageSettingsBody } from '../api/types';

const ROUTE = '/guilds/g1/ai';
const PATH = '/guilds/:guildId/ai';

function storage(overrides: Partial<StorageSettingsBody> = {}): StorageSettingsBody {
    return {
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
        ...overrides,
    };
}

const CONFIGURED = storage({
    provider: 'backblaze',
    endpoint_fields: { region: 'eu-central-003' },
    bucket: 'registrazioni-del-tavolo',
    access_key_id: '0035f00d',
    endpoint: 'https://s3.eu-central-003.backblazeb2.com',
    secret_configured: true,
    secret_hint: 'a91c',
    verify_status: 'OK',
    janitor: {
        enabled: true, quota_gb: 10, raw_audio_retention_days: 30,
        decided_by: 'il-dm', decided_at: 1_700_000_000_000,
    },
    usable: true,
});

const PROVIDERS: StorageProvider[] = [
    {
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
    },
    {
        id: 'r2',
        label: 'Cloudflare R2',
        description: '10 GB free and no egress charge.',
        free_tier_gb: 10,
        card_at_signup: true,
        console_url: 'https://dash.cloudflare.com/',
        credential_hint: { accessKeyId: 'From «Manage API tokens».', secret: 'Shown once.' },
        fields: [{
            name: 'accountId', kind: 'text', label: 'Account ID', hint: null,
            placeholder: '0123', options: null, optional: false,
        }],
    },
];

function handlers(body: StorageSettingsBody) {
    return [
        jsonGet('/guilds/g1/ai-settings/storage', body),
        jsonGet('/guilds/g1/ai-settings/storage-providers', PROVIDERS),
        jsonGet('/guilds/g1/ai-settings/storage/usage', {
            bytes: 2 * 1024 ** 3, objects: 412, percent_used: 20, error: null,
        }),
    ];
}

function render(body = storage(), locale: 'en' | 'it' = 'en') {
    server.use(...handlers(body));
    renderWithProviders(
        <StorageSettings guildId="g1" readOnly={false} />,
        { route: ROUTE, path: PATH, locale },
    );
}

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('bringing a bucket', () => {
    it('says recording cannot start while there is none', async () => {
        render();
        expect(await screen.findByText(/non ha ancora uno spazio|has no storage yet/i)).toBeInTheDocument();
    });

    it('says what actually decides — free space and whether it wants a card — where it fits', async () => {
        // Not in the option: an `<option>` is the one piece of text in a form
        // that cannot wrap, so three facts in one got truncated. The option
        // carries the name; the two facts go under the select, with room.
        const user = userEvent.setup();
        // A table still choosing: once an archive holds files its address stops
        // being a field and becomes the migration wizard, so the select that
        // this test is about only exists before that.
        render({ ...CONFIGURED, secret_configured: false, managed_change_required: false });
        const select = await screen.findByRole('combobox', { name: /provider/i });

        expect(screen.getByRole('option', { name: 'Backblaze B2' })).toBeInTheDocument();
        // The fixture's own description repeats the words, so the assertion is
        // that the line exists, not that it is unique on the page.
        expect(screen.getAllByText(/10 GB.*niente carta|10 GB.*no card/i).length).toBeGreaterThan(0);

        await user.selectOptions(select, 'r2');
        expect((await screen.findAllByText(/chiede la carta|asks for a card/i)).length)
            .toBeGreaterThan(0);
    });

    it('never asks anyone to type an endpoint', async () => {
        // The address is built server-side from the fields the provider declares:
        // a free-text endpoint is exactly the input that would have to be trusted.
        render(CONFIGURED);
        await screen.findByDisplayValue('registrazioni-del-tavolo');

        expect(screen.queryByRole('textbox', { name: /endpoint/i })).not.toBeInTheDocument();
        expect(screen.getByText(/s3\.eu-central-003\.backblazeb2\.com/)).toBeInTheDocument();
    });

    it('keeps the bucket typed on the first step, without waiting for the key', async () => {
        // The wizard asks for the bucket on one step and the access key on the
        // next. Storing only whole configurations meant the first step was lost
        // to a closed tab — while the key wizard, two boxes up, stores each key
        // the moment it is pasted. The server keeps the draft and simply does not
        // count the table as able to record until the rest arrives.
        const user = userEvent.setup();
        const sent: Record<string, unknown>[] = [];
        server.use(http.put('/api/v1/guilds/g1/ai-settings/storage', async ({ request }) => {
            sent.push((await request.json()) as Record<string, unknown>);
            return HttpResponse.json(CONFIGURED);
        }));

        render();
        await user.selectOptions(await screen.findByRole('combobox', { name: /provider/i }), 'backblaze');
        await user.type(
            await screen.findByRole('textbox', { name: /nome del bucket|bucket name/i }),
            'il-mio-bucket',
        );

        await waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 3000 });
        expect(sent[sent.length - 1]).toMatchObject({
            provider: 'backblaze', bucket: 'il-mio-bucket', access_key_id: '',
        });

        await user.type(await screen.findByRole('textbox', { name: /access key id/i }), '0035f00d');
        await waitFor(
            () => expect(sent[sent.length - 1]).toMatchObject({ access_key_id: '0035f00d' }),
            { timeout: 3000 },
        );
    });

    it('describes the provider in the reader\u2019s language, not the registry\u2019s', async () => {
        // The provider list is server-side so a contributor adds a store without
        // touching the UI \u2014 which also means its prose arrives in English, and
        // was landing verbatim in an Italian page.
        const user = userEvent.setup();
        render(storage(), 'it');
        await user.selectOptions(
            await screen.findByRole('combobox', { name: /provider/i }),
            'backblaze',
        );

        expect(screen.getByText(/senza scadenza e senza carta/i)).toBeInTheDocument();
        // The fixture's own English, straight from the registry, is gone.
        expect(screen.queryByText(/no card asked at signup/i)).not.toBeInTheDocument();
        expect(screen.getByText(/^Regione$/)).toBeInTheDocument();
    });

    it('says a refusal in that language too, from the code the server sends', async () => {
        const user = userEvent.setup();
        render({ ...CONFIGURED, secret_configured: false, managed_change_required: false }, 'it');
        server.use(http.put('/api/v1/guilds/g1/ai-settings/storage', () => HttpResponse.json(
            { message: 'That is not a valid bucket name', code: 'BUCKET_INVALID' },
            { status: 400 },
        )));

        const field = await screen.findByDisplayValue('registrazioni-del-tavolo');
        // Autosave: the edit itself is what asks the server, and the refusal has to
        // come back translated all the same.
        await user.type(field, '!');

        expect(await screen.findByRole('alert', undefined, { timeout: 3000 }))
            .toHaveTextContent(/non \u00e8 un nome di bucket valido/i);
    });

    it('shows that the secret is stored without ever showing it', async () => {
        render(CONFIGURED);
        expect(await screen.findByText(/a91c/)).toBeInTheDocument();
    });

    it('reports how full the bucket is, with what was declared', async () => {
        render(CONFIGURED);
        expect(await screen.findByText(/412/)).toBeInTheDocument();
        expect(screen.getByText(/20%/)).toBeInTheDocument();
    });
});

describe('the cleanup switch', () => {
    it('does not switch deletion off on the click alone', async () => {
        const user = userEvent.setup();
        render(CONFIGURED);

        const toggle = await screen.findByRole('checkbox');
        await user.click(toggle);

        // What appears is the question, not the new state: this authorises the
        // retention of other people's voices, so it is confirmed.
        expect(await screen.findByRole('dialog')).toHaveTextContent(
            /non verrà rimosso più niente|nothing will ever be removed/i,
        );
        expect(toggle).toBeChecked();
    });

    it('asks a different question in the other direction', async () => {
        const user = userEvent.setup();
        render(storage({
            ...CONFIGURED,
            janitor: { ...CONFIGURED.janitor, enabled: false },
        }));

        await user.click(await screen.findByRole('checkbox'));

        // Turning it on authorises this software to delete from an account that
        // is not ours, which is a different thing to be told.
        expect(await screen.findByRole('dialog')).toHaveTextContent(
            /cancellerà file dal tuo bucket|delete files from your bucket/i,
        );
    });

    it('is the one thing on the page that has to be pressed', async () => {
        // Everything else here is a value and saves itself. This is a decision —
        // who takes on the retention of other people's voices — so it is recorded
        // against a person, and the setup page counts the wizard unfinished until
        // somebody has pressed it.
        const user = userEvent.setup();
        let sent: Record<string, unknown> | null = null;
        render(CONFIGURED);
        server.use(http.put('/api/v1/guilds/g1/ai-settings/storage', async ({ request }) => {
            sent = (await request.json()) as Record<string, unknown>;
            return HttpResponse.json(CONFIGURED);
        }));

        await user.click(await screen.findByRole('button', { name: /^salva$|^save$/i }));

        await waitFor(() => expect(sent).not.toBeNull());
        expect((sent as any).janitor.decided).toBe(true);
    });

    it('sends the choice once it is confirmed, and with the quota beside it', async () => {
        const user = userEvent.setup();
        let sent: Record<string, unknown> | null = null;
        render(CONFIGURED);
        server.use(http.put('/api/v1/guilds/g1/ai-settings/storage', async ({ request }) => {
            sent = await request.json() as Record<string, unknown>;
            return HttpResponse.json(CONFIGURED);
        }));

        await user.click(await screen.findByRole('checkbox'));
        await user.click(await screen.findByRole('button', { name: /confermo questa scelta|confirm this choice/i }));

        await waitFor(() => expect(sent).not.toBeNull(), { timeout: 3000 });
        expect((sent as any).janitor.enabled).toBe(false);
    });

    it('records who decided, so the choice is not anonymous', async () => {
        render(CONFIGURED);
        expect(await screen.findByText(/il-dm/)).toBeInTheDocument();
    });

    /**
     * A Backblaze daily cap opens no incident — nothing is broken — so the
     * degraded banner stays quiet and the connection test passes. Before this
     * line the page looked perfectly healthy while an evening of audio sat on
     * local disk, and the only place that said so was Discord.
     */
    describe('recordings that have not reached the bucket', () => {
        const withBacklog = (backlog: StorageSettingsBody['backlog']) =>
            render(storage({ ...CONFIGURED, backlog }));

        it('says nothing at all when nothing is waiting', async () => {
            withBacklog({ waiting: 0, blocked: 0, reason: null, resumes_at: null });
            await screen.findByText(/il-dm/);
            expect(screen.queryByText(/in attesa di essere archiviate|waiting to be filed/i))
                .not.toBeInTheDocument();
        });

        it('names the free daily allowance, and when it comes back', async () => {
            withBacklog({
                waiting: 9, blocked: 0, reason: 'daily_cap',
                resumes_at: Date.UTC(2026, 8, 17, 7, 0),
            });
            const line = await screen.findByText(/chiamate gratuite|free daily calls/i);
            expect(line.textContent).toContain('9');
        });

        it('asks for a person only when nothing will retry on its own', async () => {
            withBacklog({ waiting: 4, blocked: 4, reason: 'authentication', resumes_at: null });
            expect(await screen.findByText(/non possono essere archiviate|cannot be filed/i)).toBeInTheDocument();
        });
    });

    it('says what keeps running even with the cleanup off', async () => {
        // Orphaned uploads and a deletion asked for are not retention, and a
        // table must not be left believing nothing at all happens.
        render(storage({ ...CONFIGURED, janitor: { ...CONFIGURED.janitor, enabled: false } }));
        expect(await screen.findByText(/upload temporanei|temporary uploads/i)).toBeInTheDocument();
    });
});
