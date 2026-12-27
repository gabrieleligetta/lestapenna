import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CampaignSetupPage } from './CampaignSetupPage';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, server } from '../test/server';

const PATH = '/guilds/:guildId/campaigns/:campaignId/setup';
const route = (campaignId: string | number) => `/guilds/g1/campaigns/${campaignId}/setup`;

/** A campaign with its world filled in and a table of four. */
const READY_WORLD = {
    id: 7, name: 'Il Trono', isActive: true, worldConfigured: true, expectedPlayers: 4,
    canConfigure: true, narrators: 1,
};

function handlers(
    campaigns: unknown[] = [READY_WORLD],
    embeddingModel: string | null = 'gemini-embedding-001',
    embeddingConfirmed = true,
    membershipRole: 'MASTER' | 'PLAYER' = 'MASTER',
) {
    return [
        jsonGet('/guilds/g1', {
            id: 'g1', name: 'The Long Rest', icon: null, canManage: true,
            deck: { motif: null, ground: null, metal: null },
            discord: { commandChannel: true, summaryChannel: true, recapEmails: false },
        }),
        jsonGet('/guilds/g1/campaigns', campaigns),
        jsonGet('/campaigns/7/ai-settings/embedding', {
            model: embeddingModel, confirmed: embeddingConfirmed,
            dimension: embeddingModel ? 3072 : null, fragments: 0,
            recommended_model: 'gemini-embedding-001',
            options: [{
                model: 'gemini-embedding-001', provider: 'gemini',
                dimension: 3072, usd_per_million_tokens: 0.15, recommended: true,
            }],
        }),
        jsonGet('/campaigns/7/voice', { bot_in_voice: false, present: [] }),
        jsonGet('/campaigns/7/party', {
            dm: { userId: 'u-dm', displayName: 'Morgan', username: 'morgan' },
            name: 'The Company', factionShortId: null, alignmentSource: 'campaign',
            alignment: {
                moral: { score: 0, label: 'NEUTRAL' },
                ethical: { score: 0, label: 'NEUTRAL' },
                cell: 'TN',
            },
            members: [],
        }),
        overview(7),
        jsonGet('/campaigns/7/settings', {
            id: 7, name: 'Il Trono', language: 'it', current_year: 1492,
            current_macro_location: 'Waterdeep', current_micro_location: 'Taverna',
            origin_year: 0, origin_event: 'La Caduta', expected_players: 4,
            party_name: 'I Corvi', allow_auto_character_update: false, art_direction: null,
        }),
        jsonGet('/me', { id: 'u-me', username: 'aldric', globalName: 'Aldric', avatar: null }),
        jsonGet('/campaigns/7/members/me', {
            enrolled: true, role: membershipRole, recap_email: null,
        }),
        jsonGet('/campaigns/7/members', [
            {
                user_id: 'u-dm', role: 'MASTER', enrolled: true, character_name: null,
                display_name: 'Morgan', username: 'morgan', avatar: null,
            },
        ]),
        jsonGet('/campaigns/7/characters/me/all', membershipRole === 'PLAYER' ? [{
            short_id: 'didd1', id: 1, status: 'ACTIVE', retired_at: null,
            user_id: 'u-me', character_name: 'Aldric', race: null, class: null,
            description: null, description_is_manual: false, is_manual: false,
        }] : []),
    ];
}

/**
 * The campaign as the reader sees it. `canManageMembers` is the answer this page
 * is gated on: a master of the campaign, or an administrator of the server.
 */
function overview(id: number, canManageMembers = true) {
    return jsonGet(`/campaigns/${id}`, {
        id, name: 'Il Trono', myRole: canManageMembers ? 'MASTER' : 'PLAYER',
        canWrite: true, canManageMembers,
        currentYear: 1492, currentLocation: null,
        partyAlignment: { moral: null, ethical: null }, party: [], lastSession: null,
        counts: {
            sessions: 0, openQuests: 0, npcs: 0, locations: 0,
            factions: 0, inventory: 0, artifacts: 0, bestiary: 0,
        },
    });
}

/**
 * The party as it comes back with `count` people who have a name, `masters` of
 * whom say they run the table. A real table has exactly one.
 */
function party(count: number, masters = 1) {
    return jsonGet('/campaigns/7/party', {
        dm: masters === 1
            ? { userId: 'u-dm', displayName: 'Morgan', username: 'morgan' }
            : null,
        name: 'The Company', factionShortId: null, alignmentSource: 'campaign',
        alignment: {
            moral: { score: 0, label: 'NEUTRAL' },
            ethical: { score: 0, label: 'NEUTRAL' },
            cell: 'TN',
        },
        members: Array.from({ length: Math.max(0, count - masters) }, (_, index) => ({
            id: index + 1,
            shortId: `char${index}`,
            userId: `u${index}`,
            name: `Name ${index}`,
            race: null,
            class: null,
            role: null,
            hasBio: true,
            alignment: {
                moral: { score: 0, label: 'NEUTRAL' },
                ethical: { score: 0, label: 'NEUTRAL' },
                cell: 'TN',
            },
        })),
    });
}

describe('CampaignSetupPage', () => {
    beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
    afterEach(() => server.resetHandlers());
    afterAll(() => server.close());

    it('takes the campaign from the path instead of guessing which one', async () => {
        // The old page held all four steps and had to work out which campaign
        // the last two were about: the query string, else the one being played,
        // else whichever came back first — and it said so nowhere.
        server.use(overview(9), ...handlers([
            READY_WORLD,
            { id: 9, name: 'La Corona', isActive: false, worldConfigured: false, expectedPlayers: 4, canConfigure: true, narrators: 1 },
        ]));
        renderWithProviders(<CampaignSetupPage />, { route: route(9), path: PATH });

        expect(await screen.findByRole('heading', { level: 1, name: 'La Corona' })).toBeInTheDocument();
    });

    it('lets somebody merely at the table read the world and fill in their own sheet', async () => {
        // Step four is their own name, without which the Bard skips their voice,
        // so this page is not an administrator's. Step three is the world, which
        // is a master's — and the same guard says so behind it.
        server.use(...handlers([{ ...READY_WORLD, canConfigure: false }], 'gemini-embedding-001', true, 'PLAYER'));
        renderWithProviders(<CampaignSetupPage />, { route: route(7), path: PATH });

        expect(await screen.findByText(/solo un master|only a master/i)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /modifica la campagna|edit the campaign/i }))
            .not.toBeInTheDocument();
        // Their first character was completed in the wizard; setup now links
        // to its sheet instead of keeping a second editor alive here.
        expect(await screen.findByRole('link', { name: /edit|modifica/i })).toHaveAttribute(
            'href', '/guilds/g1/campaigns/7/characters/didd1',
        );
    });

    it('counts the characters against the size the table declared', async () => {
        // The roster says who has turned up; the campaign says how many are
        // meant to. Without the second number the step could only report
        // presence, never absence — and absence is what costs a transcript.
        server.use(party(1), ...handlers());
        renderWithProviders(<CampaignSetupPage />, { route: route(7), path: PATH });

        expect(await screen.findByText(/1 su 4|1 of 4/i)).toBeInTheDocument();
    });

    it("asks for the campaign's memory here, where the campaign is", async () => {
        // It writes the memory of ONE campaign and is fixed at its first
        // indexing. It used to be asked in the server's key step, where it made
        // that step report itself as owed for something that was not the
        // server's at all.
        server.use(...handlers([READY_WORLD], null));
        renderWithProviders(<CampaignSetupPage />, { route: route(7), path: PATH });

        expect(await screen.findByRole('option', { name: /gemini-embedding-001/ })).toBeInTheDocument();
    });

    it('makes the campaign when the path says «new», and moves on to it', async () => {
        let created: Record<string, unknown> | null = null;
        server.use(
            ...handlers([]),
            http.post('/api/v1/guilds/g1/campaigns', async ({ request }) => {
                created = (await request.json()) as Record<string, unknown>;
                return HttpResponse.json({ id: 42, name: 'La Corona' }, { status: 201 });
            }),
        );
        const user = userEvent.setup();
        renderWithProviders(<CampaignSetupPage />, { route: route('new'), path: PATH });

        // The spoken language starts empty: it drives transcription and the
        // language of the recaps, and nobody reads a field already filled in.
        const language = await screen.findByRole('combobox', { name: /lingua parlata|spoken language/i });
        expect(language).toHaveValue('');
        expect(screen.getByRole('button', { name: 'New campaign' })).toBeDisabled();

        await user.type(screen.getByLabelText(/^Campaign name/), 'La Corona');
        await user.selectOptions(language, 'it');
        await user.type(screen.getByLabelText(/^Current year/), '1482');
        await user.type(screen.getByLabelText(/^Party name/), 'I Corvi');
        await user.type(screen.getByLabelText(/^Founding event/), 'La Caduta');
        await user.type(screen.getByLabelText(/^Year of that event/), '0');
        await user.type(screen.getByLabelText(/^People at the table/), '4');
        await user.type(screen.getByLabelText(/^Region or city/), 'Waterdeep');
        await user.type(screen.getByLabelText(/^Place/), 'Taverna');
        await user.click(screen.getByRole('button', { name: 'New campaign' }));

        await waitFor(() => expect(created).toMatchObject({
            name: 'La Corona', current_year: 1482, party_name: 'I Corvi',
            origin_event: 'La Caduta', origin_year: 0, expected_players: 4,
            current_macro_location: 'Waterdeep', current_micro_location: 'Taverna',
        }));
    });

    it('says the Bard can record only when both steps are done', async () => {
        server.use(party(4), ...handlers());
        renderWithProviders(<CampaignSetupPage />, { route: route(7), path: PATH });

        expect(await screen.findByText(/può registrare|can record/i)).toBeInTheDocument();

        // And the last thing to do is not on this site: it is said in a dialog
        // nobody can walk past, and the way out of it is the campaign.
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText(/\/ascolta|\/listen/)).toBeInTheDocument();
        expect(within(dialog).getByRole('button', { name: /vai alla campagna|go to the campaign/i }))
            .toBeInTheDocument();
    });

    it('does not call a table of one finished, however many names it has', async () => {
        // The number counts whoever runs it, so «1» is a table with nobody
        // playing at it — and the DM's own sheet used to satisfy the last step
        // and raise the «everything is ready» dialog over a campaign with no
        // players configured at all.
        server.use(party(1), ...handlers([{ ...READY_WORLD, expectedPlayers: 1 }]));
        renderWithProviders(<CampaignSetupPage />, { route: route(7), path: PATH });

        expect(await screen.findByText(/non registra|will not record/i)).toBeInTheDocument();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('waits for somebody to say they run the table', async () => {
        // Without it every voice in the transcript is a player and nobody is the
        // one describing the room — and `$listen` refuses for the same reason,
        // so this page must not call it done.
        server.use(party(4), ...handlers([{ ...READY_WORLD, narrators: 0 }]));
        renderWithProviders(<CampaignSetupPage />, { route: route(7), path: PATH });

        expect(await screen.findByText(/master.*non.*assegnato|campaign dm.*not.*assigned/i))
            .toBeInTheDocument();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('refuses two people running the same table', async () => {
        // Two sheets answering to one name: every line either speaks is
        // attributed to whichever the lookup finds first.
        server.use(party(4), ...handlers([{ ...READY_WORLD, narrators: 2 }]));
        renderWithProviders(<CampaignSetupPage />, { route: route(7), path: PATH });

        expect(await screen.findByText(/2 persone dicono|2 people say/i)).toBeInTheDocument();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('stays owed while the memory has no model, whatever the world says', async () => {
        server.use(party(4), ...handlers([READY_WORLD], null));
        renderWithProviders(<CampaignSetupPage />, { route: route(7), path: PATH });

        expect(await screen.findByText(/non registra|will not record/i)).toBeInTheDocument();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('stays owed when production has an automatic legacy pin that nobody confirmed', async () => {
        server.use(party(4), ...handlers([READY_WORLD], 'gemini-embedding-001', false));
        renderWithProviders(<CampaignSetupPage />, { route: route(7), path: PATH });

        expect(await screen.findByText(/old pipeline.*nobody has confirmed/i)).toBeInTheDocument();
        expect(screen.getByLabelText(/choose what to index with/i)).toHaveValue('gemini-embedding-001');
        expect(screen.getByText(/will not record/i)).toBeInTheDocument();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('names the voice channel each person is standing in', async () => {
        // Every voice channel of the server comes back here, not just the one
        // about to be recorded — the page cannot know which that is. Without the
        // channel on the row, the two people idling in another channel read as
        // nameless voices of this table, and the master goes chasing a problem
        // that is not there.
        server.use(party(4), jsonGet('/campaigns/7/voice', {
            bot_in_voice: false,
            present: [
                { user_id: 'u-me', display_name: 'Aldric', channel_name: 'Tavolo D&D', has_character: true },
                { user_id: 'u-x', display_name: 'Marco', channel_name: 'Chiacchiere', has_character: false },
            ],
        }), ...handlers());
        renderWithProviders(<CampaignSetupPage />, { route: route(7), path: PATH });

        const roster = await screen.findByRole('region', { name: /in vocale adesso|in voice right now/i });
        expect(within(roster).getByText(/Tavolo D&D/)).toBeInTheDocument();
        expect(within(roster).getByText(/Chiacchiere/)).toBeInTheDocument();
    });
});
