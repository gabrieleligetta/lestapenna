import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionReaderPage } from './SessionReaderPage';
import { SessionTranscriptPage } from './SessionTranscriptPage';
import { SessionsArchivePage } from './SessionsArchivePage';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, pageOf, server } from '../test/server';
import { setViewportWidth } from '../test/media';

/** The diary asks the browser how many columns it split the session into.
 *  jsdom lays nothing out and answers zero, which honestly means "one page
 *  holding everything" — so a test about paging has to supply the layout the
 *  real engine would. Returns the restore function. */
function stubColumnLayout(clientWidth: number, scrollWidth: number): () => void {
    const props = { clientWidth, scrollWidth };
    for (const [name, value] of Object.entries(props)) {
        Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value });
    }
    return () => {
        for (const name of Object.keys(props)) {
            Reflect.deleteProperty(HTMLElement.prototype, name);
        }
    };
}

const READER_PATH = '/guilds/:guildId/campaigns/:campaignId/sessions/:sessionId';
const READER_URL = '/guilds/g1/campaigns/7/sessions/s2';
const TRANSCRIPT_PATH = `${READER_PATH}/transcript`;
const TRANSCRIPT_URL = `${READER_URL}/transcript`;
const ARCHIVE_PATH = '/guilds/:guildId/campaigns/:campaignId/sessions';
const ARCHIVE_URL = '/guilds/g1/campaigns/7/sessions';

const SESSION = {
    session_id: 's2',
    start_time: 1_753_000_000,
    session_number: 2,
    title: 'The glass tower',
    campaign_name: 'Ashes of Vaelor',
    brief: 'The heroes entered the tower.',
    narrative: 'Blue fire moved behind the glass.\n\nNo shadow followed them inside.',
    metadata: null,
    notes: [],
    npcsEncountered: [{ short_id: 'npc1', name: 'Ilyra', role: 'Seer', status: 'ALIVE' }],
    quests: [],
    inventory: [{
        short_id: 'inv1',
        item_name: 'Moon dust',
        quantity: 2,
        category: 'MATERIAL',
    }],
    bestiary: [],
    travels: [],
    navigation: {
        previous: { session_id: 's1', start_time: 1_752_000_000, session_number: 1, title: 'The silent gate' },
        next: { session_id: 's3', start_time: 1_754_000_000, session_number: 3, title: 'The last mirror' },
    },
    // The character they played *that evening*: a chronicle links to who was
    // there, not to whoever their player has now.
    participants: [{ userId: 'u1', characterShortId: 'aria1', characterName: 'Aria' }],
    media: { audioAvailable: true, transcriptAvailable: true },
};

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => {
    server.resetHandlers();
    setViewportWidth(0);
});
afterAll(() => server.close());

describe('SessionsArchivePage', () => {
    it('presents every session as a deep link into the journal', async () => {
        server.use(
            jsonGet(
                '/campaigns/7/sessions',
                pageOf([
                    { session_id: 's2', start_time: 1_753_000_000, session_number: 2, title: 'The glass tower' },
                ]),
            ),
        );
        renderWithProviders(<SessionsArchivePage />, { route: ARCHIVE_URL, path: ARCHIVE_PATH });

        expect(screen.getByRole('heading', { name: 'Campaign journal' })).toBeInTheDocument();
        expect(await screen.findByRole('link', { name: /the glass tower/i })).toHaveAttribute(
            'href',
            '/guilds/g1/campaigns/7/sessions/s2',
        );
    });

    it('names unfinished outputs before opening a session', async () => {
        server.use(jsonGet('/campaigns/7/sessions', pageOf([
            {
                session_id: 's2', start_time: 1_753_000_000,
                session_number: 2, title: 'The glass tower',
                processing_phase: 'ERROR', audio_degraded: 1, chronicle_ready: 0, transcript_ready: 1,
            },
        ])));
        renderWithProviders(<SessionsArchivePage />, { route: ARCHIVE_URL, path: ARCHIVE_PATH });

        expect(await screen.findByText(/processing stopped.*audio incomplete.*chronicle not ready yet/i))
            .toBeInTheDocument();
    });
});

describe('SessionReaderPage', () => {
    it('shows a queued session even when its phase has not been recorded yet', async () => {
        server.use(
            http.get('/api/v1/campaigns/7/sessions/s2', () => HttpResponse.json({}, { status: 404 })),
            jsonGet('/campaigns/7/sessions/s2/processing-status', {
                phase: null,
                stoppedReason: null,
                recordingCounts: { PENDING: 1 },
                batch: null,
                automaticResume: {
                    resource: 'storage', reason: 'daily_limit', resumesAt: Date.now() + 60_000,
                },
            }),
        );
        renderWithProviders(<SessionReaderPage />, { route: READER_URL, path: READER_PATH });

        expect(await screen.findByRole('heading', { name: 'Session paused' })).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent(/bucket.*retry automatically/i);
    });

    it('renders the selected session as a semantic article with navigable references', async () => {
        server.use(jsonGet('/campaigns/7/sessions/s2', SESSION));
        renderWithProviders(<SessionReaderPage />, { route: READER_URL, path: READER_PATH });

        expect(await screen.findByRole('article', { name: 'The glass tower' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Aria' })).toHaveAttribute(
            'href',
            '/guilds/g1/campaigns/7/characters/aria1',
        );
        expect(screen.getByRole('link', { name: 'Ilyra' })).toHaveAttribute(
            'href',
            '/guilds/g1/campaigns/7/npcs/npc1',
        );
        expect(screen.getByRole('link', { name: /Moon dust/ })).toHaveAttribute(
            'href',
            '/guilds/g1/campaigns/7/inventory/inv1',
        );
        expect(screen.getByText('Material')).toBeInTheDocument();
        expect(screen.getByLabelText('Listen to audio')).toHaveAttribute(
            'src',
            '/api/v1/campaigns/7/sessions/s2/audio',
        );
    });

    it('links the names in the world, growth, moments and artifact events to their pages', async () => {
        server.use(jsonGet('/campaigns/7/sessions/s2', {
            ...SESSION,
            factionUpdates: [{ short_id: 'fac1', name: 'The Glass Court', reputation_value: 3, reputation_reason: 'Kept the seal.' }],
            characterGrowth: [{ short_id: 'pc9', name: 'Brannoc', event: 'Faced his fear.', type: 'TRAUMA' }],
            npcEvents: [{ short_id: 'npc7', name: 'Oswin', event: 'Lied.', type: 'GENERIC' }],
            artifactEvents: [{ short_id: 'art1', name: 'Verdict', event: 'Found on the throne.', type: 'DISCOVERY' }],
        }));
        renderWithProviders(<SessionReaderPage />, { route: READER_URL, path: READER_PATH });

        await screen.findByRole('article', { name: 'The glass tower' });
        const base = '/guilds/g1/campaigns/7';
        expect(screen.getByRole('link', { name: 'The Glass Court' })).toHaveAttribute('href', `${base}/factions/fac1`);
        expect(screen.getByRole('link', { name: 'Brannoc' })).toHaveAttribute('href', `${base}/characters/pc9`);
        expect(screen.getByRole('link', { name: 'Oswin' })).toHaveAttribute('href', `${base}/npcs/npc7`);
        expect(screen.getByRole('link', { name: 'Verdict' })).toHaveAttribute('href', `${base}/artifacts/art1`);
    });

    it('uses both desktop pages for the selected session and names the sessions it can move to', async () => {
        setViewportWidth(1280);
        server.use(jsonGet('/campaigns/7/sessions/s2', SESSION));
        const { container } = renderWithProviders(
            <SessionReaderPage />,
            { route: READER_URL, path: READER_PATH },
        );

        expect(await screen.findByRole('article', { name: 'The glass tower' })).toBeInTheDocument();
        expect(screen.queryByRole('article', { name: 'The silent gate' })).not.toBeInTheDocument();
        // The two sheets the book is open at. The turning leaf is made of the
        // same paper and is always on the book, so count the ones lying still.
        expect(container.querySelectorAll('.session-book-page--left, .session-book-page--right')).toHaveLength(2);
        // A session step says which chronicle it opens; only the page controls
        // are allowed to be a bare arrow. The direction is spoken as well as
        // shown, and the accessible name contains the visible one rather than
        // replacing it, which an aria-label here used to do.
        expect(screen.getByRole('link', { name: /Previous session.*The silent gate/ }))
            .toHaveTextContent('Session 1The silent gate');
        expect(screen.getByRole('link', { name: /Next session.*The last mirror/ }))
            .toHaveTextContent('Session 3The last mirror');
    });

    it('keeps the session in a single flow the browser paginates, not one copy per page', async () => {
        setViewportWidth(1024);
        server.use(jsonGet('/campaigns/7/sessions/s2', SESSION));
        const { container } = renderWithProviders(
            <SessionReaderPage />,
            { route: READER_URL, path: READER_PATH },
        );

        expect(await screen.findByRole('article', { name: 'The glass tower' })).toBeInTheDocument();
        // One column box holds the whole session: how many pages that becomes
        // is the browser's column layout, and the sheets behind it are paper,
        // never a second copy of the text.
        expect(container.querySelectorAll('.session-diary-columns')).toHaveLength(1);
        expect(container.querySelectorAll('h1')).toHaveLength(1);
        for (const sheet of container.querySelectorAll('.session-book-page')) {
            expect(sheet).toBeEmptyDOMElement();
        }
    });

    it('links to the dedicated transcript page without loading it inside the reader', async () => {
        let transcriptRequests = 0;
        server.use(
            jsonGet('/campaigns/7/sessions/s2', SESSION),
            http.get('/api/v1/campaigns/7/sessions/s2/transcript', () => {
                transcriptRequests += 1;
                return HttpResponse.json({
                    items: [
                        {
                            text: 'The seal is awake.',
                            userId: 'u1',
                            characterName: 'Aria',
                            timestamp: 1_753_000_100,
                            macroLocation: 'North',
                            microLocation: 'Glass tower',
                        },
                    ],
                });
            }),
        );

        renderWithProviders(<SessionReaderPage />, { route: READER_URL, path: READER_PATH });
        await screen.findByRole('article', { name: 'The glass tower' });
        expect(transcriptRequests).toBe(0);

        expect(screen.getByRole('link', { name: 'Read transcript' })).toHaveAttribute(
            'href',
            TRANSCRIPT_URL,
        );
        expect(screen.queryByText('The seal is awake.')).not.toBeInTheDocument();
        expect(transcriptRequests).toBe(0);
    });

    it('keeps the audio player visible when the session master is not ready', async () => {
        server.use(jsonGet('/campaigns/7/sessions/s2', {
            ...SESSION,
            media: { audioAvailable: false, transcriptAvailable: false },
        }));
        renderWithProviders(<SessionReaderPage />, { route: READER_URL, path: READER_PATH });

        expect(await screen.findByLabelText('Listen to audio')).not.toHaveAttribute('src');
        expect(screen.getByText('The session audio mix is not available yet.')).toBeInTheDocument();
    });

    it('keeps working against a detail response without the additive reader fields', async () => {
        const legacy = { ...SESSION };
        delete (legacy as Partial<typeof SESSION>).navigation;
        delete (legacy as Partial<typeof SESSION>).participants;
        delete (legacy as Partial<typeof SESSION>).media;
        server.use(jsonGet('/campaigns/7/sessions/s2', legacy));
        const { container } = renderWithProviders(
            <SessionReaderPage />,
            { route: READER_URL, path: READER_PATH },
        );

        expect(await screen.findByRole('heading', { name: 'The glass tower' })).toBeInTheDocument();
        // No navigation block means no neighbouring chronicle to offer, so the
        // colophon closes the book instead of pointing at the next session.
        expect(screen.getByText('Here ends session 2')).toBeInTheDocument();
        expect(container.querySelector('.session-colophon__closing')).toHaveTextContent('To be continued');
        expect(container.querySelector('.session-colophon__next')).toBeNull();
    });

    it('paginates a long session into a real diary and flips pages on click', async () => {
        const user = userEvent.setup();
        const longSession = {
            ...SESSION,
            brief: 'A short brief.',
            narrative: Array.from(
                { length: 6 },
                (_, act) => `Act ${act}: ${'Blue fire moved behind the glass and no shadow followed. '.repeat(20)}`,
            ).join('\n\n'),
            factionUpdates: [{ short_id: 'fac1', name: 'The Glass Court', reputation_value: 3, reputation_reason: 'They kept the seal shut.' }],
            characterGrowth: [{ short_id: 'npc1', name: 'Aria', event: 'Faced her oldest fear.', type: 'TRAUMA' }],
        };
        server.use(jsonGet('/campaigns/7/sessions/s2', longSession));
        // A page four times as wide as one column: the diary must read that
        // back as four pages, not as one very long sheet.
        const restoreLayout = stubColumnLayout(500, 2_000);
        onTestFinished(restoreLayout);
        const { container } = renderWithProviders(<SessionReaderPage />, { route: READER_URL, path: READER_PATH });

        await screen.findByRole('article', { name: 'The glass tower' });

        const pageCount = screen.getByText(/^Page 1 of \d+$/);
        const totalPages = Number(pageCount.textContent!.match(/of (\d+)/)![1]);
        expect(totalPages).toBe(4);

        const nextPageButton = screen.getByRole('button', { name: 'Next page' });
        const previousPageButton = screen.getByRole('button', { name: 'Previous page' });
        expect(previousPageButton).toBeDisabled();

        // The sheet is always on the book — it carries a copy of the page it
        // turns, and building that at the moment it starts moving would stutter
        // — so what says a turn is happening is that it is in the air.
        const sheet = () => container.querySelector('.session-diary-leaf.is-turning');
        expect(sheet()).toBeNull();
        await user.click(nextPageButton);
        // The turn lands on its own clock, not on the sheet's transitionend —
        // jsdom runs no CSS transition and would never fire one, and neither
        // does a real browser whose tab went to the background mid-flip.
        expect(sheet()).not.toBeNull();
        // The sheet lands, and it comes down when it does — a leaf left in the
        // air is a reader stuck on this page forever.
        await waitFor(() => expect(sheet()).toBeNull());
        expect(screen.getByText(`Page 2 of ${totalPages}`)).toBeInTheDocument();
        expect(previousPageButton).not.toBeDisabled();
        expect(nextPageButton).not.toBeDisabled();
    });
});

describe('SessionTranscriptPage', () => {
    it('renders the protected transcript on its own page with a link back to the session', async () => {
        server.use(
            jsonGet('/campaigns/7/sessions/s2', SESSION),
            jsonGet('/campaigns/7/sessions/s2/transcript', {
                items: [
                    {
                        text: 'The seal is awake.',
                        userId: 'u1',
                        characterName: 'Aria',
                        timestamp: 1_753_000_100,
                        macroLocation: 'North',
                        microLocation: 'Glass tower',
                    },
                ],
            }),
        );

        renderWithProviders(<SessionTranscriptPage />, {
            route: TRANSCRIPT_URL,
            path: TRANSCRIPT_PATH,
        });

        expect(await screen.findByRole('heading', { name: 'Transcript' })).toBeInTheDocument();
        expect(screen.getByText('The glass tower')).toBeInTheDocument();
        expect(screen.getByText('The seal is awake.')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Back to session' })).toHaveAttribute(
            'href',
            READER_URL,
        );
    });
});
