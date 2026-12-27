import { type Page, type Route } from '@playwright/test';

export const campaign = {
    id: 1,
    name: 'Ashes of Vaelor',
    myRole: 'MASTER',
    canWrite: true,
    canManageMembers: true,
    currentYear: 1492,
    currentLocation: { macro: 'Neverwinter', micro: 'The Docks' },
    partyAlignment: { moral: null, ethical: null },
    party: [{
        shortId: 'helena',
        userId: 'u1',
        name: 'Helena',
        race: 'Human',
        class: 'Bard',
    }],
    lastSession: null,
    counts: {
        sessions: 12,
        openQuests: 3,
        npcs: 1,
        locations: 21,
        factions: 5,
        inventory: 9,
        artifacts: 2,
        bestiary: 31,
    },
};

export const guild = {
    id: 'g1',
    name: 'The Long Rest',
    icon: null,
    canManage: true,
    campaignCount: 1,
    needsKeys: false,
    needsStorage: false,
    needsSetup: false,
    resourceState: 'healthy',
    deck: { motif: 'moon', ground: 1, metal: 'silver' },
};

export const campaigns = [{
    id: 1,
    name: campaign.name,
    isActive: true,
    currentYear: 1492,
    currentLocation: campaign.currentLocation,
    language: 'en',
    tarotArcanum: 'hermit',
    cardGround: null,
    coverUrl: null,
    canWrite: true,
    expectedPlayers: 4,
    worldConfigured: true,
    setupComplete: true,
    canConfigure: true,
    narrators: 1,
}];

export const paragraph = 'The rain had not stopped for three days, and the Docks smelled of tar and old rope. '
    + 'Helena counted the lanterns along the pier and found one missing, which is the sort of detail '
    + 'that turns an evening into a chronicle. ';

export const session = {
    session_id: 's1',
    start_time: 1_700_000_000,
    session_number: 12,
    title: 'The Missing Lantern',
    campaign_name: campaign.name,
    brief: paragraph.repeat(3),
    narrative: paragraph.repeat(14),
    metadata: null,
    notes: [
        { id: 1, user_id: 'u1', content: 'Ask the harbourmaster about the ledger.', timestamp: 1_700_000_500 },
        { id: 2, user_id: 'u1', content: 'The tide charts do not match the ones in the tower.', timestamp: 1_700_000_900 },
    ],
    npcsEncountered: [
        { short_id: 'ilyra', name: 'Ilyra', role: 'Keeper of the Glass Tower', status: 'ALIVE', image: null },
        { short_id: 'brannock', name: 'Brannock', role: 'Harbourmaster', status: 'ALIVE', image: null },
    ],
    quests: [
        { short_id: 'q-lantern', title: 'Find the missing lantern', status: 'ACTIVE' },
        { short_id: 'q-ledger', title: 'Read the harbour ledger', status: 'COMPLETED' },
    ],
    inventory: [
        { short_id: 'i-rope', item_name: 'Tarred rope', quantity: 2, is_artifact: false, is_cursed: false, image: null },
        { short_id: 'i-key', item_name: 'Brass tower key', quantity: 1, is_artifact: false, is_cursed: false, image: null },
    ],
    bestiary: [{ short_id: 'b-eel', name: 'Pier eel', status: 'ALIVE' }],
    travels: [
        { macro_location: 'Neverwinter', micro_location: 'The Docks', timestamp: 1_700_000_100 },
        { macro_location: 'Neverwinter', micro_location: 'The Glass Tower', timestamp: 1_700_000_400 },
    ],
    participants: [
        { userId: 'u1', characterShortId: 'helena', characterName: 'Helena', image: null },
        { userId: 'u2', characterShortId: null, characterName: 'Doran', image: null },
    ],
    navigation: {
        previous: { session_id: 's0', start_time: 1_699_000_000, session_number: 11, title: 'A Debt of Salt' },
        next: { session_id: 's2', start_time: 1_701_000_000, session_number: 13, title: 'The Tower Answers' },
    },
    media: { audioAvailable: true, transcriptAvailable: true },
    factionUpdates: [
        { short_id: 'f-guild', name: 'Harbour Guild', reputation_value: 2, reputation_reason: 'Returned the ledger unasked.' },
        { short_id: 'f-watch', name: 'City Watch', reputation_value: -1, reputation_reason: 'Broke a seal on the tower door.' },
    ],
    characterGrowth: [
        { short_id: 'helena', name: 'Helena', event: 'Learned to read tide charts.', type: 'SKILL' },
    ],
    partyAlignmentChange: { moral_impact: 1, ethical_impact: -1, reason: 'Helped the guild, ignored the seal.' },
    artifacts: [
        { short_id: 'a-lantern', name: 'The Missing Lantern', status: 'LOST', description: 'Burns without oil.' },
    ],
    artifactEvents: [
        { short_id: 'a-lantern', name: 'The Missing Lantern', event: 'Last seen on pier seven.', type: 'SIGHTING' },
    ],
    npcEvents: [
        { short_id: 'ilyra', name: 'Ilyra', event: 'Admitted the tower has a second keeper.', type: 'REVEAL' },
    ],
    worldEvents: [{ event: 'The harbour bell was rung out of hour for the first time in nine years.' }],
};

/**
 * A transcript the shape of a real one: two places, three voices, one flagged
 * fragment, and every line carrying its own window inside its audio.
 *
 * Four lines is the floor for a scene (MIN_SCENE_LINES), and the floor is not
 * decoration: on a real session each fragment carries the place *its own
 * speaker* was in, so the two flicker whenever somebody talks across a move.
 */
const VOICES = ['Helena', 'Doran', 'The Keeper'];

export const transcript = {
    masterStartsAt: 1_700_000_000_000,
    unarchivedFragments: 0,
    recoverableFragments: 0,
    blockedFragments: 0,
    items: Array.from({ length: 12 }, (_, index) => ({
        text: index === 0
            ? 'The lantern on pier seven is missing.'
            : index === 6
                ? 'The tower answers on the third knock.'
                : `Line ${index} of what was said at the table.`,
        userId: `u${index % 3}`,
        characterName: VOICES[index % 3],
        timestamp: 1_700_000_000_000 + index * 30_000,
        macroLocation: 'Neverwinter',
        microLocation: index < 6 ? 'The Docks' : 'The Glass Tower',
        filename: `frag-${index}.ogg`,
        offsetStart: 0,
        offsetEnd: 4,
        hallucinationReason: index === 8 ? 'little_voice' : null,
    })),
};

function reply(route: Route, body: unknown, status = 200) {
    return route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(body),
    });
}

export async function mockAuthenticatedApi(page: Page) {
    await page.addInitScript(() => {
        localStorage.setItem('lp_locale', 'en');

        // The progress stream is orthogonal to these layout tests. Keeping it
        // local prevents a mocked browser run from opening a real connection.
        class QuietEventSource {
            addEventListener() {}
            removeEventListener() {}
            close() {}
        }
        Object.defineProperty(window, 'EventSource', {
            configurable: true,
            value: QuietEventSource,
        });
    });

    await page.route('**/api/v1/**', async (route) => {
        const url = new URL(route.request().url());
        const path = url.pathname;

        if (path === '/api/v1/me') {
            return reply(route, { id: 'u1', username: 'helena', globalName: 'Helena', avatar: null });
        }
        if (path === '/api/v1/me/legal') {
            return reply(route, { documents: [], needs_acceptance: false });
        }
        if (path === '/api/v1/app-info') {
            return reply(route, { donations: [], repo_url: '', license: 'AGPL-3.0-or-later' });
        }
        if (path === '/api/v1/me/guilds') return reply(route, [guild]);
        if (path === '/api/v1/me/ai-jobs') {
            return reply(route, { items: [], unseen_count: 0, active_count: 0 });
        }
        if (path === '/api/v1/guilds/g1') return reply(route, guild);
        if (path === '/api/v1/guilds/g1/campaigns') return reply(route, campaigns);
        if (path === '/api/v1/guilds/g1/resource-status') {
            return reply(route, { state: 'healthy', incidents: [], changes: [] });
        }
        if (path === '/api/v1/campaigns/1') return reply(route, campaign);
        if (path === '/api/v1/campaigns/1/sessions/s1') return reply(route, session);
        if (path === '/api/v1/campaigns/1/sessions/s1/transcript') return reply(route, transcript);
        if (path === '/api/v1/campaigns/1/sessions/s1/processing-status') {
            return reply(route, { state: 'done', steps: [] });
        }
        if (path === '/api/v1/campaigns/1/npcs') {
            return reply(route, {
                items: [{
                    short_id: 'ilyra',
                    name: 'Ilyra',
                    status: 'ALIVE',
                    role: 'Keeper of the Glass Tower',
                    description: 'A patient archivist.',
                }],
                total: 1,
                limit: 25,
                offset: 0,
            });
        }

        return reply(route, { message: `Unhandled E2E endpoint: ${path}` }, 404);
    });
}

