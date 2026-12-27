import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { screen, within } from '@testing-library/react';
import { PartyPage } from './PartyPage';
import { CampaignProvider } from '../context/CampaignContext';
import { renderWithProviders } from '../test/renderWithProviders';
import { server, jsonGet } from '../test/server';
import type { CampaignOverview, Party } from '../api/types';

const OVERVIEW = {
    id: 1,
    name: 'Ashes of Vaelor',
    myRole: 'PLAYER',
    canWrite: true,
    canManageMembers: false,
    currentYear: null,
    currentLocation: null,
    partyAlignment: { moral: null, ethical: null },
    party: [],
    lastSession: null,
    counts: { sessions: 0, openQuests: 0, npcs: 0, locations: 0, factions: 0, inventory: 0, artifacts: 0, bestiary: 0 },
} as CampaignOverview;

const PARTY = {
    dm: { userId: 'dm-1', displayName: 'Morgan', username: 'morgan' },
    name: 'The Ashen Hand',
    factionShortId: 'gdb6h',
    alignmentSource: 'faction' as const,
    alignment: {
        moral: { score: 60, label: 'GOOD' as const },
        ethical: { score: -40, label: 'CHAOTIC' as const },
        cell: 'CHAOTIC_GOOD',
    },
    members: [
        {
            // The character is what the link carries; the player is who is behind it.
            id: 1,
            shortId: 'aria1',
            userId: 'pc-1',
            name: 'Aria',
            race: 'Human',
            class: 'Bard',
            role: 'LEADER',
            alignment: {
                moral: { score: 70, label: 'GOOD' as const },
                ethical: { score: 5, label: 'NEUTRAL' as const },
                cell: 'NEUTRAL_GOOD',
            },
            hasBio: true,
        },
        {
            shortId: 'zora1',
            id: 2,
            userId: 'pc-2',
            name: 'Zora',
            race: null,
            class: null,
            role: null,
            alignment: {
                moral: { score: 0, label: 'NEUTRAL' as const },
                ethical: { score: 0, label: 'NEUTRAL' as const },
                cell: 'NEUTRAL_NEUTRAL',
            },
            hasBio: false,
        },
    ],
};

function renderParty() {
    return renderWithProviders(
        <CampaignProvider value={{ guildId: 'g1', campaignId: '1', overview: OVERVIEW }}>
            <PartyPage />
        </CampaignProvider>,
    );
}

function usePartyData({
    party = PARTY,
    membership = { enrolled: false, role: null, recap_email: null },
    mine = [],
}: {
    party?: Party;
    membership?: { enrolled: boolean; role: 'PLAYER' | 'MASTER' | null; recap_email: string | null };
    mine?: unknown[];
} = {}) {
    server.use(
        jsonGet('/campaigns/1/party', party),
        jsonGet('/campaigns/1', OVERVIEW),
        jsonGet('/campaigns/1/members/me', membership),
        jsonGet('/campaigns/1/characters/me/all', mine),
        jsonGet('/me', { id: 'pc-1', username: 'aria', globalName: 'Aria Player', avatar: null }),
    );
}

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('PartyPage', () => {
    it('titles the page with the party faction, not the campaign', async () => {
        usePartyData();
        renderParty();

        expect(await screen.findByRole('heading', { name: 'The Ashen Hand' })).toBeInTheDocument();
    });

    it('shows both alignment axes as meters', async () => {
        usePartyData();
        renderParty();

        expect(await screen.findByRole('meter', { name: 'Moral' })).toHaveAttribute('aria-valuenow', '60');
        expect(screen.getByRole('meter', { name: 'Ethical' })).toHaveAttribute('aria-valuenow', '-40');
    });

    it('shows the campaign DM separately from player characters', async () => {
        usePartyData();
        renderParty();

        expect(await screen.findByText('Morgan')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Zora' })).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Morgan' })).not.toBeInTheDocument();
        // The affiliation is shown in the reader's language, not as the `LEADER`
        // enum the API sends.
        expect(screen.getByText('Leader')).toBeInTheDocument();
        expect(screen.queryByText('LEADER')).not.toBeInTheDocument();
    });

    it('renders each member’s own alignment, using the label the API sent', async () => {
        usePartyData();
        renderParty();

        // Aria is moral 70 / ethical 5: inside the ±25 neutral band on the
        // ethical axis, so the cell is Neutral Good, not Lawful Good.
        await screen.findByRole('link', { name: 'Aria' });
        expect(screen.getByText('Neutral Good')).toBeInTheDocument();
        expect(screen.getByText('True Neutral')).toBeInTheDocument();
    });

    it('says when the alignment is only the campaign fallback', async () => {
        usePartyData({ party: { ...PARTY, name: 'Ashes of Vaelor', alignmentSource: 'campaign' } });
        renderParty();

        expect(await screen.findByText(/alignment from the campaign/i)).toBeInTheDocument();
    });

    it('links each member to their character sheet', async () => {
        usePartyData();
        renderParty();

        const list = await screen.findByRole('list');
        expect(within(list).getByRole('link', { name: 'Aria' })).toHaveAttribute(
            'href',
            '/guilds/g1/campaigns/1/characters/aria1',
        );
    });

    it('manages the collection here: current, create-next and inactive characters', async () => {
        usePartyData({
            membership: { enrolled: true, role: 'PLAYER', recap_email: null },
            mine: [
                {
                    short_id: 'aria1', id: 1, status: 'ACTIVE', retired_at: null,
                    user_id: 'pc-1', character_name: 'Aria', race: 'Human', class: 'Bard',
                    description: null, description_is_manual: false, is_manual: true,
                },
                {
                    short_id: 'vesp1', id: 3, status: 'INACTIVE', retired_at: null,
                    user_id: 'pc-1', character_name: 'Vesper', race: null, class: null,
                    description: null, description_is_manual: false, is_manual: true,
                },
            ],
        });
        renderParty();

        expect(await screen.findByRole('link', { name: /create my character/i })).toHaveAttribute(
            'href', '/guilds/g1/campaigns/1/characters/new',
        );
        expect(screen.getByRole('link', { name: 'Vesper' })).toHaveAttribute(
            'href', '/guilds/g1/campaigns/1/characters/vesp1',
        );
        expect(screen.getByRole('button', { name: /make current/i })).toBeInTheDocument();
    });
});
