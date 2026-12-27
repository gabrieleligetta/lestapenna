/**
 * The bucket a migration left behind.
 *
 * It stays a read target — the objects written before the move may live only
 * there — and until this section existed nothing in the application admitted
 * it. The two things asserted here are the two that make the decision possible:
 * that the old bucket is named at all, and that stopping the reads says first
 * what is only on it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StoragePreviousBuckets } from './StoragePreviousBuckets';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, server } from '../test/server';
import type { StorageProfile } from '../api/types';

const ACTIVE: StorageProfile = {
    id: 'profile-nuovo', provider: 'other', provider_label: 'Another S3-compatible store',
    bucket: 'bucket-nuovo', endpoint: 'http://100.64.0.1:3900', status: 'active',
    verify_status: 'OK', created_at: 2, updated_at: 2,
};

const REPLACED: StorageProfile = {
    id: 'profile-vecchio', provider: 'backblaze', provider_label: 'Backblaze B2',
    bucket: 'bucket-vecchio', endpoint: 'https://s3.eu-central-003.backblazeb2.com', status: 'fallback',
    verify_status: 'OK', created_at: 1, updated_at: 1_700_000_000_000,
    inventory: {
        state: 'completed', indexed_at: 1, objects: 3, bytes: 6 * 1024 * 1024,
        owned_objects: 3, owned_bytes: 6 * 1024 * 1024,
        exclusive_objects: 3, exclusive_bytes: 6 * 1024 * 1024,
        probable_duplicates: 0, confirmed_duplicates: 0, conflicts: 0,
        unassigned_objects: 0, categories: {}, error: null,
    },
};

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function show(profiles: StorageProfile[], extra: Parameters<typeof server.use> = []) {
    server.use(jsonGet('/guilds/g1/ai-settings/storage/profiles', profiles), ...extra);
    renderWithProviders(<StoragePreviousBuckets guildId="g1" readOnly={false} />, {
        route: '/guilds/g1/ai', path: '/guilds/:guildId/ai',
    });
}

describe('the buckets a table no longer writes to', () => {
    it('says nothing when the only bucket is the one in use', async () => {
        show([ACTIVE]);

        await waitFor(() => expect(screen.queryByText('bucket-nuovo')).not.toBeInTheDocument());
    });

    it('names the replaced bucket and admits it is still being read', async () => {
        show([ACTIVE, REPLACED]);

        expect(await screen.findByText('bucket-vecchio')).toBeInTheDocument();
        expect(screen.getByText('Still read from')).toBeInTheDocument();
        // The bucket in use belongs to the form above, not to this list.
        expect(screen.queryByText('bucket-nuovo')).not.toBeInTheDocument();
    });

    it('counts what is only there before offering to stop reading it', async () => {
        show([ACTIVE, REPLACED], [jsonGet(
            '/guilds/g1/ai-settings/storage/profiles/profile-vecchio/exclusive',
            { objects: 3, bytes: 6 * 1024 * 1024, samples: ['recordings/a.flac'], error: null },
        )]);

        expect(await screen.findByText(/3 table files, 6 MB/)).toBeInTheDocument();
        expect(screen.getByText(/3 only here/)).toBeInTheDocument();
    });

    it('asks before it stops reading, and detaches without deleting', async () => {
        let sent: unknown = null;
        show([ACTIVE, REPLACED], [http.put(
            '/api/v1/guilds/g1/ai-settings/storage/profiles/profile-vecchio',
            async ({ request }) => {
                sent = await request.json();
                return HttpResponse.json([ACTIVE, { ...REPLACED, status: 'detached' }]);
            },
        )]);

        await userEvent.click(await screen.findByRole('button', { name: 'Stop reading it' }));
        // The question is the whole safeguard: anything that exists only there
        // stops playing, and that is not obvious from the button.
        expect(await screen.findByText(/stops being playable/)).toBeInTheDocument();

        await userEvent.click(screen.getAllByRole('button', { name: 'Stop reading it' })[1]);

        await waitFor(() => expect(sent).toEqual({ status: 'detached' }));
    });
});
