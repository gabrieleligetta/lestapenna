import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StorageMigrationWizard } from './StorageMigrationWizard';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, server } from '../test/server';
import type { StorageProvider, StorageSettings } from '../api/types';

const ROUTE = '/guilds/g1/ai';
const PATH = '/guilds/:guildId/ai';

const CURRENT: StorageSettings = {
    provider: 'backblaze',
    endpoint_fields: { region: 'eu-central-003' },
    bucket: 'bucket-vecchio',
    access_key_id: '0035f00d',
    endpoint: 'https://s3.eu-central-003.backblazeb2.com',
    secret_configured: true,
    secret_hint: 'a91c',
    managed_change_required: true,
    active_profile_id: 'profile-1',
    verify_status: 'OK',
    verify_error: null,
    last_verified_at: 1,
    janitor: {
        enabled: true, quota_gb: 10, raw_audio_retention_days: 30,
        decided_by: 'il-dm', decided_at: 1_700_000_000_000,
    },
    usable: true,
};

const PROVIDERS: StorageProvider[] = [
    {
        id: 'backblaze',
        label: 'Backblaze B2',
        description: 'Ten gigabytes free.',
        free_tier_gb: 10,
        card_at_signup: false,
        console_url: 'https://www.backblaze.com',
        credential_hint: { accessKeyId: 'keyID', secret: 'applicationKey' },
        fields: [{
            name: 'region', kind: 'select', label: 'Region', hint: null, placeholder: null,
            optional: false, options: [{ value: 'eu-central-003', label: 'eu-central-003' }],
        }],
    },
    {
        id: 'other',
        label: 'Another S3-compatible store',
        description: 'Anything else that speaks S3.',
        free_tier_gb: null,
        card_at_signup: false,
        console_url: 'https://min.io',
        credential_hint: { accessKeyId: 'access key', secret: 'secret key' },
        fields: [{
            name: 'endpoint', kind: 'text', label: 'Endpoint', hint: 'https:// included',
            placeholder: 'https://s3.example.com', optional: false, options: null,
        }],
    },
];

function handlers(sent: { body?: Record<string, unknown> }) {
    return [
        jsonGet('/guilds/g1/ai-settings/storage', CURRENT),
        jsonGet('/guilds/g1/ai-settings/storage-providers', PROVIDERS),
        jsonGet('/guilds/g1/ai-settings/storage/usage', {
            bytes: 9 * 1024 * 1024, objects: 109, percent_used: 0, error: null,
        }),
        jsonGet('/guilds/g1/ai-settings/storage/profiles', [{
            id: 'profile-1', provider: 'backblaze', provider_label: 'Backblaze B2',
            bucket: 'bucket-vecchio', endpoint: CURRENT.endpoint, status: 'active', verify_status: 'OK',
            created_at: 1, updated_at: 1,
            inventory: {
                state: 'completed', indexed_at: 1, objects: 109, bytes: 9 * 1024 * 1024,
                owned_objects: 109, owned_bytes: 9 * 1024 * 1024,
                exclusive_objects: 109, exclusive_bytes: 9 * 1024 * 1024,
                probable_duplicates: 0, confirmed_duplicates: 0, conflicts: 0,
                unassigned_objects: 0, categories: {}, error: null,
            },
        }]),
        http.post('/api/v1/guilds/g1/ai-settings/storage/migrations', async ({ request }) => {
            sent.body = (await request.json()) as Record<string, unknown>;
            return HttpResponse.json({
                id: 'change-1', resource: 'object-storage', action: 'migrate', state: 'copying',
                dependencies: 0, error_key: null, error: null, created_at: 1,
            });
        }),
    ];
}

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function open() {
    renderWithProviders(
        <StorageMigrationWizard guildId="g1" onClose={() => undefined} />,
        { route: ROUTE, path: PATH },
    );
}

describe('moving the archive', () => {
    it('carries the destination across the steps and sends it once', async () => {
        // The whole reason this is a wizard: the destination is described on one
        // step and the key pasted on another, so walking back to fix the bucket
        // must not empty what was already typed.
        const user = userEvent.setup();
        const sent: { body?: Record<string, unknown> } = {};
        server.use(...handlers(sent));
        open();

        await user.selectOptions(await screen.findByRole('combobox', { name: /provider/i }), 'other');
        await user.type(screen.getByPlaceholderText('https://s3.example.com'), 'http://100.64.0.1:3900');
        await user.type(screen.getByPlaceholderText('my-table-recordings'), 'bucket-nuovo');
        await user.type(screen.getByRole('textbox', { name: /access key id/i }), 'GK31c2f2');
        await user.click(screen.getByRole('button', { name: /^next$/i }));

        await user.type(await screen.findByPlaceholderText(/incollala qui|paste it here/i), 'la-secret');
        await user.click(screen.getByRole('button', { name: /^back$/i }));
        // Back on step one, everything typed is still there.
        expect(screen.getByPlaceholderText('my-table-recordings')).toHaveValue('bucket-nuovo');

        await user.click(screen.getByRole('button', { name: /^next$/i }));
        await user.click(screen.getByRole('button', { name: /^next$/i }));
        expect(await screen.findByText(/bucket-vecchio.*bucket-nuovo/)).toBeInTheDocument();
        expect(screen.getByText(/109/)).toBeInTheDocument();
        await user.click(screen.getByRole('radio', { name: /bring the data/i }));

        await user.click(screen.getByRole('button', { name: /check and change archive/i }));

        await waitFor(() => expect(sent.body).toEqual({
            provider: 'other',
            endpoint_fields: { endpoint: 'http://100.64.0.1:3900' },
            bucket: 'bucket-nuovo',
            access_key_id: 'GK31c2f2',
            secret_access_key: 'la-secret',
            mode: 'copy',
        }));
    });

    it('calls the same bucket what it is: a key change, with nothing to copy', async () => {
        const user = userEvent.setup();
        const sent: { body?: Record<string, unknown> } = {};
        server.use(...handlers(sent));
        open();

        await user.selectOptions(await screen.findByRole('combobox', { name: /provider/i }), 'backblaze');
        await user.selectOptions(screen.getByRole('combobox', { name: /region/i }), 'eu-central-003');
        await user.type(screen.getByPlaceholderText('my-table-recordings'), 'bucket-vecchio');
        await user.type(screen.getByRole('textbox', { name: /access key id/i }), '0035f00d');
        await user.click(screen.getByRole('button', { name: /^next$/i }));
        await user.type(await screen.findByPlaceholderText(/incollala qui|paste it here/i), 'la-secret');
        await user.click(screen.getByRole('button', { name: /^next$/i }));

        // No promise about copying files that are already where they belong.
        expect(await screen.findByText(/nothing has to be copied/i)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /check and replace the key/i })).toBeInTheDocument();
    });

    it('will not start until the destination key is there, and says so', async () => {
        const user = userEvent.setup();
        const sent: { body?: Record<string, unknown> } = {};
        server.use(...handlers(sent));
        open();

        await user.selectOptions(await screen.findByRole('combobox', { name: /provider/i }), 'other');
        await user.type(screen.getByPlaceholderText('https://s3.example.com'), 'https://s3.example.com');
        await user.type(screen.getByPlaceholderText('my-table-recordings'), 'bucket-nuovo');
        await user.type(screen.getByRole('textbox', { name: /access key id/i }), 'GK31c2f2');
        await user.click(screen.getByRole('button', { name: /^next$/i }));
        await user.click(screen.getByRole('button', { name: /^next$/i }));

        // A grey button that explains nothing is the failure this app has
        // already fixed once, on the step before this one.
        expect(await screen.findByText(/paste the destination key/i)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /check and change archive/i })).toBeDisabled();
        expect(sent.body).toBeUndefined();
    });
});
