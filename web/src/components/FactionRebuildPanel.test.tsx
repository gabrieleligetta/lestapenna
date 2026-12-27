import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../test/renderWithProviders';
import { server, http, HttpResponse } from '../test/server';
import { FactionRebuildPanel } from './FactionRebuildPanel';

const base = '/api/v1/campaigns/1/factions/abcde';
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('faction historical rebuild', () => {
    it('starts paid work only after the estimate is shown and confirmed', async () => {
        let starts = 0;
        server.use(
            http.get(`${base}/rebuild-suggestions`, () => HttpResponse.json([])),
            http.get(`${base}/rebuild-estimate`, () => HttpResponse.json({
                status: 'READY', provider: 'gemini', model: 'gemini-test', fragment_count: 12,
                billable: true, pricing_available: true,
                estimated_tokens: { input_min: 100, input_max: 200, output_min: 20, output_max: 40 },
                estimated_cost_usd: { min: 0.01, max: 0.03 },
                estimated_cost_eur: null,
            })),
            http.post(`${base}/rebuild`, () => { starts++; return HttpResponse.json({ job_id: 'job-1' }, { status: 202 }); }),
        );
        const user = userEvent.setup();
        renderWithProviders(<FactionRebuildPanel campaignId="1" shortId="abcde" canWrite />, { locale: 'it' });
        await user.click(screen.getByRole('button', { name: 'Ricostruisci dai registri' }));
        expect(await screen.findByText('gemini · gemini-test')).toBeInTheDocument();
        expect(starts).toBe(0);
        await user.click(screen.getByRole('button', { name: 'Conferma e usa IA' }));
        await waitFor(() => expect(starts).toBe(1));
    });

    it('resolves one cited proposal at a time', async () => {
        const resolved: string[] = [];
        server.use(
            http.get(`${base}/rebuild-suggestions`, () => HttpResponse.json([
                { id: 1, kind: 'MEMBER', entity_type: 'npc', entity_short_id: 'npc01',
                    entity_name: 'Astrid', role: 'ALLY', session_id: null, reputation_change: null,
                    reason: 'Aiuta il gruppo', fragment_id: 9, quote: 'Astrid aiuta il gruppo.' },
                { id: 2, kind: 'REPUTATION', entity_type: null, entity_short_id: null,
                    entity_name: null, role: null, session_id: 'session-1', reputation_change: 2,
                    reason: 'Il patto riesce', fragment_id: 10, quote: 'Il patto fu rispettato.' },
            ])),
            http.post(`${base}/rebuild-suggestions/:id/:action`, ({ params }) => {
                resolved.push(`${params.id}/${params.action}`);
                return HttpResponse.json({ status: 'APPLIED' });
            }),
        );
        const user = userEvent.setup();
        renderWithProviders(<FactionRebuildPanel campaignId="1" shortId="abcde" canWrite />, { locale: 'it' });
        expect(await screen.findByText('Astrid')).toBeInTheDocument();
        expect(screen.getByText(/Astrid aiuta il gruppo/)).toBeInTheDocument();
        await user.click(screen.getAllByRole('button', { name: 'Ignora' })[0]);
        await waitFor(() => expect(resolved).toEqual(['1/dismiss']));
    });
});
