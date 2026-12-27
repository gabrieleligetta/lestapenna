import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EntityProfilePanel } from './EntityProfilePanel';
import { renderWithProviders } from '../test/renderWithProviders';
import { HttpResponse, http, server } from '../test/server';

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const PROFILE_URL = '/api/v1/campaigns/1/npc/astr1/profile';

const DOSSIER = {
    kind: 'person' as const,
    fields: ['hair.colour', 'eyes', 'personality.manner'],
    manual_fields: [] as string[],
    appearance: { hair: { colour: 'white' } },
    appearance_text: 'hair: colour white, style swept back',
    personality: { manner: 'stiff and formal' },
    personality_text: null,
    evidence: [
        {
            trait: 'hair.colour',
            quote: 'ha i capelli bianchi',
            source: 'transcript' as const,
            session_id: '12',
        },
    ],
    confidence: 'HIGH' as const,
    is_manual: false,
    provider: 'gemini',
    model: 'gemini-3-flash-preview',
    generated_at: 1,
    stale_since_session_id: null,
};

function panel() {
    return <EntityProfilePanel campaignId="1" entityType="npc" entityId="astr1" canEdit />;
}

describe('EntityProfilePanel', () => {
    it('says an unanalysed subject is unrecorded instead of showing nothing', async () => {
        server.use(http.get(PROFILE_URL, () => HttpResponse.json({
            ...DOSSIER,
            appearance: null,
            appearance_text: null,
            personality: null,
            evidence: [],
            confidence: null,
        })));

        renderWithProviders(panel());

        expect(await screen.findByText(/nothing recorded yet/i)).toBeInTheDocument();
    });

    it('shows each trait with the words it came from', async () => {
        server.use(http.get(PROFILE_URL, () => HttpResponse.json(DOSSIER)));
        const user = userEvent.setup();

        renderWithProviders(panel());

        expect(await screen.findByText(/colour white/)).toBeInTheDocument();
        expect(screen.getByText('stiff and formal')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: /where this comes from/i }));
        expect(screen.getByText('ha i capelli bianchi')).toBeInTheDocument();
        expect(screen.getByText(/the recording/)).toBeInTheDocument();
    });

    it('does not spend before the estimate has been confirmed', async () => {
        let analysed = false;
        server.use(
            http.get(PROFILE_URL, () => HttpResponse.json({ ...DOSSIER, appearance: null, appearance_text: null, personality: null, evidence: [] })),
            http.get(`${PROFILE_URL}/analyze/estimate`, () => HttpResponse.json({
                provider: 'gemini',
                model: 'gemini-3-flash-preview',
                billable: true,
                pricing_available: true,
                estimated_cost_usd: { min: 0.002, max: 0.01 },
                estimated_cost_eur: { min: 0.002, max: 0.009 },
                exchange_rate: { source: 'ECB', usd_per_eur: 1.1, rate_date: null, fetched_at: null },
            })),
            /*
             * 202 and a job id, which is what the server actually answers. This mock used to
             * return the finished dossier, and the panel was written to match the mock: on
             * production it read `kept_fields.length` off a body that carries neither field,
             * threw, and left the panel showing the empty state while the job quietly wrote a
             * full record a few seconds later.
             */
            http.post(`${PROFILE_URL}/analyze`, () => {
                analysed = true;
                return HttpResponse.json({ job_id: 'job-1', status: 'queued' }, { status: 202 });
            }),
            http.get('/api/v1/campaigns/1/ai-jobs/job-1', () => HttpResponse.json({
                id: 'job-1', campaign_id: 1, guild_id: 'g1', kind: 'appearance',
                target_type: 'npc', target_key: 'astr1', target_label: 'Astrid',
                requested_by: 'u1', status: 'succeeded',
                error_kind: null, error_message: null,
                provider: 'gemini', model: 'gemini-3-flash-preview',
                cost_usd: 0.004, cost_eur: 0.0036, pricing_available: true, charged: true,
                seen_at: null, attempts: 1, next_attempt_at: null,
                created_at: 1, finished_at: 2, expires_at: null,
                result: { not_recorded: ['eyes'], kept_fields: [], fields: 3 },
            })),
        );
        const user = userEvent.setup();

        renderWithProviders(panel());
        await user.click(await screen.findByRole('button', { name: /analyse the campaign/i }));

        // The modal is up and nothing has been called yet: this is the whole
        // point of the confirmation on an action that spends somebody's money.
        expect(await screen.findByRole('dialog')).toBeInTheDocument();
        expect(analysed).toBe(false);

        await user.click(screen.getByRole('button', { name: /confirm and use ai/i }));
        await waitFor(() => expect(analysed).toBe(true));
        // And the gaps come back when the job reports them, rather than never arriving.
        expect(await screen.findByText(/eyes/)).toBeInTheDocument();
    });

    it('says what went wrong when the analysis fails instead of sitting still', async () => {
        server.use(
            http.get(PROFILE_URL, () => HttpResponse.json({ ...DOSSIER, appearance: null, appearance_text: null, personality: null, evidence: [] })),
            http.get(`${PROFILE_URL}/analyze/estimate`, () => HttpResponse.json({
                provider: 'gemini', model: 'gemini-3-flash-preview', billable: true,
                pricing_available: true,
                estimated_cost_usd: { min: 0.002, max: 0.01 },
                estimated_cost_eur: { min: 0.002, max: 0.009 },
                exchange_rate: { source: 'ECB', usd_per_eur: 1.1, rate_date: null, fetched_at: null },
            })),
            http.post(`${PROFILE_URL}/analyze`, () =>
                HttpResponse.json({ job_id: 'job-2', status: 'queued' }, { status: 202 })),
            http.get('/api/v1/campaigns/1/ai-jobs/job-2', () => HttpResponse.json({
                id: 'job-2', campaign_id: 1, guild_id: 'g1', kind: 'appearance',
                target_type: 'npc', target_key: 'astr1', target_label: 'Astrid',
                requested_by: 'u1', status: 'failed',
                error_kind: 'provider', error_message: 'Il provider non ha risposto.',
                provider: 'gemini', model: 'gemini-3-flash-preview',
                cost_usd: null, cost_eur: null, pricing_available: false, charged: false,
                seen_at: null, attempts: 1, next_attempt_at: null,
                created_at: 1, finished_at: 2, expires_at: null, result: null,
            })),
        );
        const user = userEvent.setup();

        renderWithProviders(panel());
        await user.click(await screen.findByRole('button', { name: /analyse the campaign/i }));
        await user.click(await screen.findByRole('button', { name: /confirm and use ai/i }));

        expect(await screen.findByText(/Il provider non ha risposto/)).toBeInTheDocument();
    });

    it('lets a person fill in a field the analysis left empty, with no model called', async () => {
        let patched: any = null;
        server.use(
            http.get(PROFILE_URL, () => HttpResponse.json(DOSSIER)),
            http.patch(PROFILE_URL, async ({ request }) => {
                patched = await request.json();
                return HttpResponse.json(DOSSIER);
            }),
        );
        const user = userEvent.setup();

        renderWithProviders(panel());
        await user.click(await screen.findByRole('button', { name: /correct it/i }));

        // The whole vocabulary is offered, not only what the AI happened to
        // fill: the empty fields are exactly the ones a person can answer.
        const eyes = screen.getByLabelText(/eyes/i);
        await user.type(eyes, 'amber');
        await user.click(screen.getByRole('button', { name: /^save$/i }));

        await waitFor(() => expect(patched).not.toBeNull());
        // Only what changed: sending every field would claim ownership of the
        // ones the analysis found and the person merely looked at.
        expect(patched).toEqual({ fields: { eyes: 'amber' } });
    });

    it('marks a dossier the campaign has moved past, without redoing it on its own', async () => {
        server.use(http.get(PROFILE_URL, () => HttpResponse.json({
            ...DOSSIER,
            stale_since_session_id: 'session-42',
        })));

        renderWithProviders(panel());

        expect(await screen.findByText(/out of date/i)).toBeInTheDocument();
        expect(screen.getByText(/would spend on your provider account/i)).toBeInTheDocument();
    });

    it('groups fields, describes their provenance, and saves only the edited list', async () => {
        let patched: unknown;
        const dossier = {
            ...DOSSIER,
            fields: ['race', 'hair.colour', 'eyes', 'weapons', 'personality.manner'],
            manual_fields: ['weapons'],
            appearance: { ...DOSSIER.appearance, weapons: ['Long sword'] },
        };
        server.use(
            http.get(PROFILE_URL, () => HttpResponse.json(dossier)),
            http.patch(PROFILE_URL, async ({ request }) => {
                patched = await request.json();
                return HttpResponse.json(dossier);
            }),
        );
        const user = userEvent.setup();
        renderWithProviders(panel());
        await user.click(await screen.findByRole('button', { name: /correct it/i }));

        expect(within(screen.getByRole('group', { name: 'Appearance' })).getByLabelText('race')).toBeInTheDocument();
        const face = screen.getByRole('group', { name: 'Face and hair' });
        expect(within(face).getByLabelText('hair colour')).toHaveAccessibleDescription(/found by the analysis/i);
        expect(within(screen.getByRole('group', { name: 'Manner' })).getByLabelText('manner')).toBeInTheDocument();
        const weapons = within(screen.getByRole('group', { name: 'Clothing and equipment' })).getByRole('textbox', { name: 'weapons' });
        expect(weapons.tagName).toBe('TEXTAREA');
        expect(weapons).toHaveAccessibleDescription(/written by you/i);
        await user.clear(weapons);
        await user.type(weapons, 'Bow, Dagger');
        await user.click(screen.getByRole('button', { name: /^save$/i }));
        await waitFor(() => expect(patched).toEqual({ fields: { weapons: ['Bow', 'Dagger'] } }));
    });
});
