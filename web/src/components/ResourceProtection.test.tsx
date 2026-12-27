import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ResourceChangePanel } from './ResourceChangePanel';
import { ResourceProtectionNotice } from './ResourceProtectionNotice';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, server } from '../test/server';
import type { ResourceChange, ResourceStatus } from '../api/types';

const path = '/guilds/g1/resource-status';
const change = (overrides: Partial<ResourceChange> = {}): ResourceChange => ({
    id: 'storage-change', resource: 'object-storage', action: 'migrate', state: 'paused',
    dependencies: 0, error_key: null, error: null, created_at: 1, ...overrides,
});
const status = (changes: ResourceChange[]): ResourceStatus => ({ state: 'maintenance', incidents: [], changes });

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('resource protection', () => {
    it('says why a change stopped in the reader\'s language, not the server\'s', async () => {
        // A sentence the server writes travels as a key; a provider's own words
        // cannot be translated by anybody and are shown as they came.
        server.use(jsonGet(path, status([
            change({ state: 'paused', error_key: 'archiveDestinationOccupied' }),
            change({ id: 'ai-change', resource: 'ai:openai', action: 'replace', state: 'failed',
                error: 'Incorrect API key provided' }),
        ])));
        renderWithProviders(<ResourceChangePanel guildId="g1" canManage />);

        expect(await screen.findByText(/already contains different files/)).toBeInTheDocument();
        expect(screen.getByText('Incorrect API key provided')).toBeInTheDocument();
    });

    it('shows every resource change and only offers supported resume controls', async () => {
        server.use(jsonGet(path, status([
            change(), change({ id: 'ai-change', resource: 'ai:anthropic', action: 'remove', state: 'blocked', dependencies: 2 }),
        ])));
        renderWithProviders(<ResourceChangePanel guildId="g1" canManage />);
        expect(await screen.findByText('Archive migration')).toBeInTheDocument();
        expect(screen.getByText('Credential removal')).toBeInTheDocument();
        expect(screen.getByText(/anthropic/)).toBeInTheDocument();
        expect(screen.getAllByRole('button', { name: 'Resume' })).toHaveLength(1);
        expect(screen.getAllByRole('button', { name: 'Cancel change' })).toHaveLength(2);
    });

    it('resumes a paused migration and refreshes its visible state', async () => {
        let current = change();
        server.use(
            http.get(`/api/v1${path}`, () => HttpResponse.json(status([current]))),
            http.post('/api/v1/guilds/g1/resource-changes/storage-change/resume', () => {
                current = change({ state: 'copying' });
                return HttpResponse.json(current);
            }),
        );
        renderWithProviders(<ResourceChangePanel guildId="g1" canManage />);
        await userEvent.click(await screen.findByRole('button', { name: 'Resume' }));
        expect(await screen.findByText('Copying files')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
    });

    it('requires confirmation to cancel and preserves a failed request for retry', async () => {
        const cancel = vi.fn();
        server.use(
            jsonGet(path, status([change()])),
            http.post('/api/v1/guilds/g1/resource-changes/storage-change/cancel', () => {
                cancel();
                return HttpResponse.json({ message: 'Migration is busy' }, { status: 409 });
            }),
        );
        renderWithProviders(<ResourceChangePanel guildId="g1" canManage />);
        await userEvent.click(await screen.findByRole('button', { name: 'Cancel change' }));
        expect(cancel).not.toHaveBeenCalled();
        const modal = screen.getByRole('dialog');
        await userEvent.click(within(modal).getByRole('button', { name: 'Cancel change' }));
        expect(await within(modal).findByText('Migration is busy')).toBeInTheDocument();
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('keeps readers informed without write controls', async () => {
        server.use(jsonGet(path, status([change()])));
        renderWithProviders(<ResourceChangePanel guildId="g1" canManage={false} />);
        expect(await screen.findByText('Archive migration')).toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('refreshes settings and server lists when the worker completes a change', async () => {
        let current = status([change({ state: 'copying' })]);
        server.use(http.get(`/api/v1${path}`, () => HttpResponse.json(current)));
        const { queryClient } = renderWithProviders(<ResourceChangePanel guildId="g1" canManage />);
        await screen.findByText('Archive migration');
        queryClient.setQueryData(['guilds', 'g1', 'ai-settings', 'storage'], { active_profile_id: 'old' });
        queryClient.setQueryData(['me', 'guilds'], []);
        current = { state: 'healthy', incidents: [], changes: [] };
        await act(async () => { await queryClient.invalidateQueries({ queryKey: ['guilds', 'g1', 'resource-status'] }); });
        expect(queryClient.getQueryState(['guilds', 'g1', 'ai-settings', 'storage'])?.isInvalidated).toBe(true);
        expect(queryClient.getQueryState(['me', 'guilds'])?.isInvalidated).toBe(true);
        await waitFor(() => expect(screen.queryByText('Archive migration')).not.toBeInTheDocument());
    });

    it('acknowledges the incident while leaving the banner and repair link visible', async () => {
        const acknowledged = vi.fn();
        server.use(
            jsonGet(path, { state: 'degraded', changes: [], incidents: [{
                id: 'incident', resource: 'ai:openai', reason: 'AUTH_FAILED', detail: null,
                opened_at: 1, acknowledged: false, repair_url: '/guilds/g1/ai?tab=keys',
            }] }),
            http.post('/api/v1/guilds/g1/resource-incidents/incident/acknowledge', () => {
                acknowledged();
                return new HttpResponse(null, { status: 204 });
            }),
        );
        renderWithProviders(<ResourceProtectionNotice guildId="g1" />);
        const modal = await screen.findByRole('dialog');
        await userEvent.click(within(modal).getByRole('button', { name: 'Continue read-only' }));
        await waitFor(() => expect(acknowledged).toHaveBeenCalledOnce());
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.getByText('System degraded')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Fix the problem' })).toHaveAttribute('href', '/guilds/g1/ai?tab=keys');
    });

    /**
     * `reason` rode on the wire unread, so one sentence — «a critical credential
     * is missing or unavailable» — covered a spent account, a revoked key and a
     * deleted bucket. Two of the three are not missing and one is not a
     * credential, and the table had no way to tell which errand it was.
     */
    it.each([
        ['QUOTA_EXHAUSTED', 'ai:openai', /credit .*has run out/i, /missing or unavailable/i],
        ['AUTH_FAILED', 'ai:openai', /refusing this table.s key/i, /credit/i],
        ['BUCKET_INVALID', 'object-storage', /cannot be found/i, /credit/i],
    ])('tells the table what actually broke for %s', async (reason, resource, expected, notExpected) => {
        server.use(jsonGet(path, { state: 'degraded', changes: [], incidents: [{
            id: 'incident', resource, reason, detail: null,
            opened_at: 1, acknowledged: true, repair_url: '/guilds/g1/ai?tab=keys',
        }] }));
        renderWithProviders(<ResourceProtectionNotice guildId="g1" />);

        expect(await screen.findByText(expected)).toBeInTheDocument();
        expect(screen.queryByText(notExpected)).not.toBeInTheDocument();
    });
});
