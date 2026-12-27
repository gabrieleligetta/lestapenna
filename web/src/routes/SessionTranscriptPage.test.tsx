import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionTranscriptPage } from './SessionTranscriptPage';
import { renderWithProviders } from '../test/renderWithProviders';
import { http, HttpResponse, jsonGet, server } from '../test/server';

const PATH = '/guilds/:guildId/campaigns/:campaignId/sessions/:sessionId/transcript';
const ROUTE = '/guilds/g1/campaigns/2/sessions/s1/transcript';

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function line(over: Partial<Record<string, unknown>> = {}) {
    return {
        text: 'Tiro per colpire.',
        userId: 'u9',
        characterName: 'Sephirot',
        timestamp: 13_000,
        macroLocation: null,
        microLocation: null,
        filename: 'frag.ogg',
        offsetStart: 2,
        offsetEnd: 5,
        hallucinationReason: null,
        verified: false,
        ...over,
    };
}

/** A line spoken 12s into a session whose master begins at epoch 1000. */
const TRANSCRIPT = { unarchivedFragments: null, masterStartsAt: 1_000, items: [line()] };

/**
 * Two places and two voices, at the length that makes a scene a scene.
 *
 * MIN_SCENE_LINES is four, and it is not decoration: on a real session the
 * place a fragment carries flickers whenever two people speak across a move.
 */
const EVENING = {
    unarchivedFragments: null,
    masterStartsAt: 0,
    items: [
        ...Array.from({ length: 5 }, (_, index) => line({
            text: index === 0 ? 'La porta è socchiusa.' : `Riga d'ingresso ${index}.`,
            characterName: index % 2 === 0 ? 'DM' : 'Olde',
            timestamp: 10_000 * index,
            microLocation: 'Ingresso',
            macroLocation: 'Dominio di Ogma',
            filename: `ingresso-${index}.ogg`,
        })),
        // One line from a lagging fragment: a flicker, not a scene.
        line({ text: 'Un lampo.', characterName: 'Olde', timestamp: 55_000, microLocation: 'Altrove', macroLocation: 'Dominio di Ogma', filename: 'flicker.ogg' }),
        line({ text: 'E un tuono.', characterName: 'Olde', timestamp: 56_000, microLocation: 'Ingresso', macroLocation: 'Dominio di Ogma', filename: 'flicker-2.ogg' }),
        ...Array.from({ length: 5 }, (_, index) => line({
            text: index === 0 ? 'La fornace respira.' : `Riga della fornace ${index}.`,
            characterName: index % 2 === 0 ? 'DM' : 'Olde',
            timestamp: 60_000 + 10_000 * index,
            microLocation: 'Forno del Respiro',
            macroLocation: 'Dominio di Ogma',
            filename: `forno-${index}.ogg`,
        })),
    ],
};

function renderTranscript(transcript: unknown = TRANSCRIPT) {
    server.use(
        jsonGet('/me', { id: 'u1', username: 'reader', globalName: null, avatar: null }),
        jsonGet('/guilds/g1', { id: 'g1', name: 'Guild', icon: null, canManage: false }),
        jsonGet('/campaigns/2/sessions/s1', {
            session_id: 's1', start_time: 0, session_number: 7, title: 'Nosocomio',
            campaign_name: 'Pestum', brief: null, narrative: null, metadata: null,
            notes: [], npcsEncountered: [], quests: [], inventory: [],
            media: { audioAvailable: true, transcriptAvailable: true },
        }),
        jsonGet('/campaigns/2/sessions/s1/transcript', transcript),
    );
    return renderWithProviders(<SessionTranscriptPage />, { route: ROUTE, path: PATH });
}

const playButton = () => screen.getAllByRole('button', { name: /play the session from here/i })[0];

it('explains line actions and the minimum search length', async () => {
    const user = userEvent.setup();
    renderTranscript();

    await user.type(await screen.findByRole('searchbox', { name: 'Search the spoken lines' }), 'a');
    expect(screen.getByText('Type at least two characters')).toBeInTheDocument();
    await user.click(screen.getByText('Select a spoken line to show its listening and review actions.'));
    expect(screen.getByText(/arrows move between lines, Enter plays/i)).toBeInTheDocument();
});

describe('the fragment archive notice', () => {
    it('says fragments are gone when the bot cannot recover any of them', async () => {
        renderTranscript({ ...TRANSCRIPT, unarchivedFragments: 554, recoverableFragments: 0 });

        expect(await screen.findByText(/554 audio fragments.*are gone/i)).toBeInTheDocument();
        expect(screen.queryByText(/ask an administrator/i)).not.toBeInTheDocument();
    });

    it('never hides the fragments that are gone behind the few still waiting', async () => {
        renderTranscript({ ...TRANSCRIPT, unarchivedFragments: 554, recoverableFragments: 3 });

        expect(await screen.findByText(/3 audio fragments.*waiting for the archive/i)).toBeInTheDocument();
        expect(screen.getByText(/retry automatically/i)).toBeInTheDocument();
        // 554 missing, 3 of them still held: the other 551 are an epitaph, and
        // the reader used to be shown nothing at all about them.
        expect(screen.getByText(/551 audio fragments.*are gone/i)).toBeInTheDocument();
    });

    it('asks for an administrator only for what the archive actually refused', async () => {
        renderTranscript({
            ...TRANSCRIPT, unarchivedFragments: 5, recoverableFragments: 3, blockedFragments: 2,
        });

        expect(await screen.findByText(/2 audio fragments.*were refused by your archive/i)).toBeInTheDocument();
        expect(screen.getByText(/3 audio fragments.*waiting for the archive/i)).toBeInTheDocument();
        expect(screen.queryByText(/are gone/i)).not.toBeInTheDocument();
    });
});

/**
 * One room, two scenes — the evening the whole places/scenes split exists for.
 *
 * Nine of Caelum's twenty sessions never leave one place. Cut by place they are a single
 * heading over three hours; cut by scene they are what happened in them.
 */
const ONE_ROOM = {
    unarchivedFragments: null,
    masterStartsAt: 0,
    items: Array.from({ length: 10 }, (_, index) => line({
        text: `Riga ${index}.`,
        characterName: index % 2 === 0 ? 'DM' : 'Olde',
        timestamp: 10_000 * index,
        macroLocation: 'Pestum',
        microLocation: 'Nosocomio',
        sceneTitle: index < 5 ? 'La trattativa' : 'Lo scontro',
        filename: `frag-${index}.ogg`,
    })),
};

describe('the two cuts of an evening', () => {
    it('names what happened, where a place alone names one thing all night', async () => {
        renderTranscript(ONE_ROOM);
        expect(await screen.findByText('Riga 0.')).toBeInTheDocument();

        const scenes = screen.getAllByRole('heading', { level: 2 });
        expect(scenes.map(heading => heading.querySelector('.tx-scene__name')?.textContent))
            .toEqual(['La trattativa', 'Lo scontro']);
        // The room is still said, under the name, because it is not the name.
        expect(scenes[0].querySelector('.tx-scene__place')?.textContent).toBe('Nosocomio');
    });

    it('redraws the timeline on the other cut, and does not merely relabel it', async () => {
        renderTranscript(ONE_ROOM);
        expect(await screen.findByText('Riga 0.')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Place' }));

        const scenes = screen.getAllByRole('heading', { level: 2 });
        expect(scenes).toHaveLength(1);
        expect(scenes[0]).toHaveTextContent('Nosocomio');
        expect(screen.queryByRole('heading', { name: /La trattativa/ })).not.toBeInTheDocument();
    });

    it('offers the choice on a session nobody has cut into scenes yet', async () => {
        renderTranscript(EVENING);
        expect(await screen.findByText('La porta è socchiusa.')).toBeInTheDocument();

        // The control does not come and go between sessions. With no headings yet both
        // readings fall back to the places, which is the honest answer to «where».
        fireEvent.click(screen.getByRole('button', { name: 'Place' }));
        const scenes = screen.getAllByRole('heading', { level: 2 });
        expect(scenes.map(heading => heading.querySelector('.tx-scene__name')?.textContent))
            .toEqual(['Ingresso', 'Forno del Respiro']);
    });
});

describe('the document', () => {
    it('prints a mark once, at the moment it changes', async () => {
        renderTranscript(EVENING);
        expect(await screen.findByText('La porta è socchiusa.')).toBeInTheDocument();

        // Two places named, once each; the short runs between them are absorbed
        // rather than promoted to chapters of their own.
        const scenes = screen.getAllByRole('heading', { level: 2 });
        expect(scenes.map(heading => heading.textContent)).toHaveLength(2);
        expect(scenes[0]).toHaveTextContent('Ingresso');
        expect(scenes[1]).toHaveTextContent('Forno del Respiro');
        expect(screen.queryByRole('heading', { name: /Altrove/ })).not.toBeInTheDocument();

        // The place is never printed under a line again: eleven lines on the
        // sheet, one name. (The session bar above names it too — that is the
        // index, and being able to jump to a place is not repeating it.)
        const sheet = document.querySelector('.session-transcript-page__sheet')!;
        expect(within(sheet as HTMLElement).getAllByText(/Ingresso/)).toHaveLength(1);

        // And the voice only when the voice changes. Olde speaks twice running
        // across the flicker, and is named once for the pair.
        expect(screen.getByText('Un lampo.').closest('.tx-line')!.querySelector('.tx-line__who'))
            .toHaveTextContent('Olde');
        expect(screen.getByText('E un tuono.').closest('.tx-line')!.querySelector('.tx-line__who'))
            .toBeNull();
    });

    it('carries one audio element for the whole page, not one per line', async () => {
        renderTranscript(EVENING);
        expect(await screen.findByText('La porta è socchiusa.')).toBeInTheDocument();

        expect(document.querySelectorAll('audio')).toHaveLength(1);
        // And it has asked the network for nothing: eleven lines, zero requests.
        expect(document.querySelector('audio')!.getAttribute('src')).toBeNull();
    });

    it('takes a silenced voice off the page and leaves the rest standing', async () => {
        renderTranscript(EVENING);
        expect(await screen.findByText('La porta è socchiusa.')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /^Olde/ }));

        expect(screen.getByText('La porta è socchiusa.')).toBeInTheDocument();
        expect(screen.queryByText('Un lampo.')).not.toBeInTheDocument();
        // The voice is still there to bring back, with its count intact.
        expect(screen.getByRole('button', { name: /^Olde/ })).toHaveAttribute('aria-pressed', 'false');
    });

    it('marks what is being searched for and counts it', async () => {
        renderTranscript(EVENING);
        expect(await screen.findByText('La porta è socchiusa.')).toBeInTheDocument();

        // Accent-blind, and the index has to survive the fold: «è» is one
        // character in the original and the mark is sliced out of it.
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'porta e' } });
        expect(screen.getByText('1 of 1')).toBeInTheDocument();
        expect(document.querySelector('mark')).toHaveTextContent('porta è');

        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'respira' } });
        expect(screen.getByText('1 of 1')).toBeInTheDocument();

        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz' } });
        expect(screen.getByText(/no line/i)).toBeInTheDocument();
    });

    it('draws the session as its scenes, each one a way in', async () => {
        renderTranscript(EVENING);
        expect(await screen.findByText('La porta è socchiusa.')).toBeInTheDocument();

        const bar = screen.getByRole('navigation', { name: /scene by scene/i });
        const ways = within(bar).getAllByRole('button');
        expect(ways.map(way => way.textContent)).toEqual(['Ingresso', 'Forno del Respiro']);

        // Nothing to jump to is not the same as somewhere to jump to that is
        // empty: silencing every voice in a scene closes its door.
        fireEvent.click(screen.getByRole('button', { name: /^DM/ }));
        fireEvent.click(screen.getByRole('button', { name: /^Olde/ }));
        expect(within(bar).getAllByRole('button')[0]).toBeDisabled();
        expect(screen.getByText(/no line matches these filters/i)).toBeInTheDocument();
    });
});

describe('listening', () => {
    it('plays the session from the instant the line was spoken', async () => {
        renderTranscript();
        expect(await screen.findByText('Tiro per colpire.')).toBeInTheDocument();

        const audio = document.querySelector('audio') as HTMLAudioElement;
        const play = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(audio, 'play', { value: play, configurable: true });

        fireEvent.click(playButton());
        expect(audio.getAttribute('src')).toBe('/api/v1/campaigns/2/sessions/s1/audio');

        // 13000 spoken − 1000 the master starts = twelve seconds in. The seek
        // waits for the metadata, because seeking an unloaded element does nothing.
        fireEvent.loadedMetadata(audio);
        expect(audio.currentTime).toBe(12);
        expect(play).toHaveBeenCalled();
    });

    it('falls back to the line’s own fragment when the mix is gone', async () => {
        renderTranscript();
        expect(await screen.findByText('Tiro per colpire.')).toBeInTheDocument();

        const audio = document.querySelector('audio') as HTMLAudioElement;
        Object.defineProperty(audio, 'play', { value: vi.fn().mockResolvedValue(undefined), configurable: true });

        fireEvent.click(playButton());
        fireEvent.error(audio);

        // Still one element, now pointed at the fragment and windowed by the
        // line's own offsets rather than running on into whoever spoke next.
        expect(document.querySelectorAll('audio')).toHaveLength(1);
        expect(audio.getAttribute('src')).toBe('/api/v1/campaigns/2/sessions/s1/recordings/frag.ogg/audio');
        fireEvent.loadedMetadata(audio);
        expect(audio.currentTime).toBe(2);

        audio.currentTime = 5;
        const pause = vi.fn();
        Object.defineProperty(audio, 'pause', { value: pause, configurable: true });
        fireEvent.timeUpdate(audio);
        expect(pause).toHaveBeenCalled();
    });

    it('borrows the mix for a lost fragment only for that line, and says so', async () => {
        renderTranscript();
        expect(await screen.findByText('Tiro per colpire.')).toBeInTheDocument();

        const audio = document.querySelector('audio') as HTMLAudioElement;
        Object.defineProperty(audio, 'play', { value: vi.fn().mockResolvedValue(undefined), configurable: true });

        fireEvent.click(screen.getByRole('button', { name: /hear this line alone/i }));
        fireEvent.error(audio);

        // Twelve seconds into the mix, where the line was spoken…
        expect(audio.getAttribute('src')).toBe('/api/v1/campaigns/2/sessions/s1/audio');
        fireEvent.loadedMetadata(audio);
        expect(audio.currentTime).toBe(12);
        fireEvent.play(audio);

        // …and told that what plays is the table, not the speaker they asked for.
        expect(screen.getByText(/whole table at that moment/i)).toBeInTheDocument();

        // It stops after the line's own three seconds, instead of running on into
        // the rest of the evening as a follow would.
        const pause = vi.fn();
        Object.defineProperty(audio, 'pause', { value: pause, configurable: true });
        audio.currentTime = 15;
        fireEvent.timeUpdate(audio);
        expect(pause).toHaveBeenCalled();
    });

    it('says nothing is left only when neither the mix nor the fragment answers', async () => {
        renderTranscript();
        expect(await screen.findByText('Tiro per colpire.')).toBeInTheDocument();

        const audio = document.querySelector('audio') as HTMLAudioElement;
        Object.defineProperty(audio, 'play', { value: vi.fn().mockResolvedValue(undefined), configurable: true });

        fireEvent.click(playButton());
        fireEvent.error(audio);
        expect(screen.queryByText(/no longer available/i)).not.toBeInTheDocument();

        fireEvent.error(audio);
        expect(screen.getByText(/no longer available/i)).toBeInTheDocument();
    });

    it('offers the speaker alone on every line, and a verdict on every line not yet settled', async () => {
        renderTranscript({
            ...TRANSCRIPT,
            items: [
                line(),
                line({ text: 'Grazie mille.', filename: 'other.ogg', timestamp: 20_000, hallucinationReason: 'little_voice' }),
                line({ text: 'Già sentita.', filename: 'heard.ogg', timestamp: 30_000, verified: true }),
            ],
        });
        expect(await screen.findByText('Grazie mille.')).toBeInTheDocument();

        // Two ways to hear the same words, on every line that has audio: the mix
        // carries the room and runs on, the fragment is the speaker alone.
        expect(screen.getAllByRole('button', { name: /play the session from here/i })).toHaveLength(3);
        expect(screen.getAllByRole('button', { name: /hear this line alone/i })).toHaveLength(3);

        // The doubted line is settled as «not a hallucination»; a line nobody doubted can be
        // declared real too, so the verdict lands in the dataset. A line already declared real
        // has nothing left to settle.
        const kept = screen.getAllByRole('button', { name: /not a hallucination/i });
        expect(kept).toHaveLength(1);
        expect(kept[0].closest('.tx-line')).toHaveTextContent('Grazie mille.');
        const verified = screen.getAllByRole('button', { name: /fragment listened to: it is real/i });
        expect(verified).toHaveLength(1);
        expect(verified[0].closest('.tx-line')).toHaveTextContent('Tiro per colpire.');
    });

    it('stops the session even after the voice has walked past the line pressed', async () => {
        renderTranscript(EVENING);
        expect(await screen.findByText('La porta è socchiusa.')).toBeInTheDocument();

        const audio = document.querySelector('audio') as HTMLAudioElement;
        Object.defineProperty(audio, 'play', { value: vi.fn().mockResolvedValue(undefined), configurable: true });
        const pause = vi.fn(() => fireEvent.pause(audio));
        Object.defineProperty(audio, 'pause', { value: pause, configurable: true });

        fireEvent.click(playButton());
        fireEvent.loadedMetadata(audio);
        fireEvent.play(audio);

        // The mix runs on: at 45s the fifth line is being spoken, so that is the
        // line now wearing the pause button — and pressing it must pause, not
        // seek back to where playback started.
        Object.defineProperty(audio, 'currentTime', { value: 45, configurable: true, writable: true });
        fireEvent.timeUpdate(audio);
        const lit = document.querySelector('.tx-line.is-speaking')!;
        expect(lit).not.toBe(document.querySelector('.tx-line'));

        fireEvent.click(within(lit as HTMLElement).getByRole('button', { name: /stop/i }));
        expect(pause).toHaveBeenCalled();
    });

    it('gives the column one tab stop, and the arrows walk it', async () => {
        renderTranscript(EVENING);
        expect(await screen.findByText('La porta è socchiusa.')).toBeInTheDocument();

        const lines = [...document.querySelectorAll('.tx-line')] as HTMLElement[];
        // Four controls on a thousand lines would be four thousand tab stops.
        expect(lines.filter(el => el.tabIndex === 0)).toHaveLength(1);
        expect(lines[0].tabIndex).toBe(0);

        lines[0].focus();
        fireEvent.keyDown(lines[0], { key: 'ArrowDown' });
        expect(document.activeElement).toBe(lines[1]);
        expect(lines[1].tabIndex).toBe(0);
        expect(lines[0].tabIndex).toBe(-1);

        const audio = document.querySelector('audio') as HTMLAudioElement;
        const play = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(audio, 'play', { value: play, configurable: true });
        fireEvent.keyDown(lines[1], { key: 'Enter' });
        expect(audio.getAttribute('src')).toBe('/api/v1/campaigns/2/sessions/s1/audio');
    });

    it('offers a way out of the filters that emptied the page', async () => {
        renderTranscript(EVENING);
        expect(await screen.findByText('La porta è socchiusa.')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /^DM/ }));
        fireEvent.click(screen.getByRole('button', { name: /^Olde/ }));
        expect(screen.getByText(/no line matches these filters/i)).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /show everything again/i }));
        expect(screen.getByText('La porta è socchiusa.')).toBeInTheDocument();
    });

    it('plays the fragment alone, bounded by the line’s own offsets', async () => {
        renderTranscript();
        expect(await screen.findByText('Tiro per colpire.')).toBeInTheDocument();

        const audio = document.querySelector('audio') as HTMLAudioElement;
        Object.defineProperty(audio, 'play', { value: vi.fn().mockResolvedValue(undefined), configurable: true });

        fireEvent.click(screen.getByRole('button', { name: /hear this line alone/i }));
        expect(audio.getAttribute('src')).toBe('/api/v1/campaigns/2/sessions/s1/recordings/frag.ogg/audio');
        fireEvent.loadedMetadata(audio);
        expect(audio.currentTime).toBe(2);

        // And it stops where the line stopped, rather than running on into
        // whoever spoke next.
        audio.currentTime = 5;
        const pause = vi.fn();
        Object.defineProperty(audio, 'pause', { value: pause, configurable: true });
        fireEvent.timeUpdate(audio);
        expect(pause).toHaveBeenCalled();
    });
});

/**
 * A line that already has words can be wrong rather than missing, and putting
 * it right must not touch the other phrases of the same fragment — 165 of 413
 * fragments on the session this was built for hold more than one. The phrase is
 * named by the instant it starts, which is the same number the «hear this line
 * alone» button plays from.
 */
describe('the grey zone', () => {
    it('flags the line like any doubt, but the bin does not count it as something it will delete', async () => {
        renderTranscript({
            ...TRANSCRIPT,
            items: [
                line({ text: 'Inventato del tutto.', filename: 'gone.ogg', hallucinationReason: 'impossible_density' }),
                line({ text: "Che cosa c'è?", filename: 'grey.ogg', timestamp: 20_000, hallucinationReason: 'uncertain_density' }),
            ],
        });

        expect(await screen.findByText('A short sentence on under a second of voice: it may be invented. Listen to it.')).toBeInTheDocument();
        expect(screen.getByText(/^1 passage was flagged/)).toBeInTheDocument();
        expect(screen.getByText(/^1 passage to listen to/)).toBeInTheDocument();
    });

    it('filters to the grey zone like the doubts, and keeps the filters when it is the only trouble', async () => {
        renderTranscript({
            ...TRANSCRIPT,
            items: [
                line({ text: 'Detta davvero.', filename: 'real.ogg' }),
                line({ text: "Che cosa c'è?", filename: 'grey.ogg', timestamp: 20_000, hallucinationReason: 'uncertain_density' }),
                line({ text: 'Presa a caso.', filename: 'sample.ogg', timestamp: 30_000, hallucinationReason: 'random_sample' }),
                line({ text: 'Sì, certo.', filename: 'short.ogg', timestamp: 40_000, hallucinationReason: 'short_fragment' }),
                line({ text: 'Ci sono le tisane.', filename: 'misheard.ogg', timestamp: 50_000, hallucinationReason: 'words_disputed' }),
            ],
        });
        expect(await screen.findByText('Detta davvero.')).toBeInTheDocument();
        expect(screen.getByText(/^4 passages to listen to/)).toBeInTheDocument();
        expect(screen.getByText('A second transcription engine hears different words: listen and, if needed, correct the text.')).toBeInTheDocument();
        // No hard doubt: the bin's banner and its filter stay away, the grey zone's do not.
        expect(screen.queryByText(/passages? (was|were) flagged/)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Only flagged' })).not.toBeInTheDocument();

        fireEvent.click(screen.getAllByRole('button', { name: 'To listen to' })[0]);

        expect(screen.queryByText('Detta davvero.')).not.toBeInTheDocument();
        expect(screen.getByText("Che cosa c'è?")).toBeInTheDocument();
        expect(screen.getByText('Presa a caso.')).toBeInTheDocument();
        expect(screen.getByText('Sì, certo.')).toBeInTheDocument();
        expect(screen.getByText('Ci sono le tisane.')).toBeInTheDocument();
    });

    it('puts a line no voice was heard under among the doubts the bin deletes, not among those to listen to', async () => {
        renderTranscript({
            ...TRANSCRIPT,
            items: [
                line({ text: 'Eh sì, esatto.', filename: 'silent.ogg', hallucinationReason: 'no_voice_heard' }),
                line({ text: 'Sì, certo.', filename: 'short.ogg', timestamp: 20_000, hallucinationReason: 'short_fragment' }),
            ],
        });
        expect(await screen.findByText('A network trained to recognise voices hears none in this fragment.')).toBeInTheDocument();
        expect(screen.getByText(/^1 passage was flagged/)).toBeInTheDocument();
        expect(screen.getByText(/^1 passage to listen to/)).toBeInTheDocument();

        fireEvent.click(screen.getAllByRole('button', { name: 'Only flagged' })[0]);
        expect(screen.getByText('Eh sì, esatto.')).toBeInTheDocument();
        expect(screen.queryByText('Sì, certo.')).not.toBeInTheDocument();
    });

});

describe('judging a fragment', () => {
    it('plays only the line pressed, and lights the rest of its fragment while it plays', async () => {
        renderTranscript({
            ...TRANSCRIPT,
            items: [
                line({ text: 'Intenso.', filename: 'open.ogg', offsetStart: 89, offsetEnd: 91, hallucinationReason: 'random_sample' }),
                line({ text: 'Esatto.', filename: 'open.ogg', timestamp: 60_000, offsetStart: 140, offsetEnd: 141, hallucinationReason: 'random_sample' }),
            ],
        });
        expect(await screen.findByText('Esatto.')).toBeInTheDocument();

        const audio = document.querySelector('audio') as HTMLAudioElement;
        Object.defineProperty(audio, 'play', { value: vi.fn().mockResolvedValue(undefined), configurable: true });
        fireEvent.click(screen.getAllByRole('button', { name: /hear this line alone/i })[1]);
        fireEvent.loadedMetadata(audio);
        expect(audio.currentTime).toBe(140);

        fireEvent.play(audio);
        expect(screen.getByText('Intenso.').closest('.tx-line')).toHaveClass('is-judged');
    });

    it('lights every line the verdict will settle and says how many', async () => {
        renderTranscript({
            ...TRANSCRIPT,
            items: [
                line({ text: 'Prima frase.', filename: 'two.ogg', offsetStart: 0, offsetEnd: 2 }),
                line({ text: 'Seconda frase.', filename: 'two.ogg', timestamp: 15_000, offsetStart: 2, offsetEnd: 4 }),
                line({ text: 'Altro frammento.', filename: 'other.ogg', timestamp: 20_000 }),
            ],
        });
        expect(await screen.findByText('Prima frase.')).toBeInTheDocument();

        const verdict = screen.getAllByRole('button', { name: /fragment listened to: it is real · applies to 2 lines/i })[0];
        fireEvent.mouseEnter(verdict);

        expect(screen.getByText('Prima frase.').closest('.tx-line')).toHaveClass('is-judged');
        expect(screen.getByText('Seconda frase.').closest('.tx-line')).toHaveClass('is-judged');
        expect(screen.getByText('Altro frammento.').closest('.tx-line')).not.toHaveClass('is-judged');

        fireEvent.mouseLeave(verdict);
        expect(screen.getByText('Seconda frase.').closest('.tx-line')).not.toHaveClass('is-judged');
    });
});

describe('fragments a rule discarded after the engine wrote words', () => {
    const discarded = (over: Record<string, unknown> = {}) => ({
        filename: 'gone.ogg', userId: 'u9', characterName: 'Sephirot', timestamp: 20_000,
        macroLocation: null, microLocation: null, reason: 'Tutte allucinazioni',
        skipped: true, engineText: 'Grazie per la visione.', hallucinationReason: null, ...over,
    });

    it('stays out of the evening and shows only under its own filter, with the engine words and why', async () => {
        renderTranscript({ ...TRANSCRIPT, lostFragments: [discarded()] });
        expect(await screen.findByText('Tiro per colpire.')).toBeInTheDocument();
        expect(screen.queryByText('Grazie per la visione.')).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Discarded' }));

        expect(screen.getByText('Grazie per la visione.')).toBeInTheDocument();
        expect(screen.getByText('Discarded by the word filter: phrases typical of hallucinations.')).toBeInTheDocument();
        expect(screen.queryByText('Tiro per colpire.')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /it was real: put it back in the transcript/i })).toBeInTheDocument();
    });

    it('joins the lines to listen to when it was drawn in the sample', async () => {
        renderTranscript({ ...TRANSCRIPT, lostFragments: [discarded({ hallucinationReason: 'skipped_sample' })] });
        expect(await screen.findByText(/^1 passage to listen to/)).toBeInTheDocument();
        fireEvent.click(screen.getAllByRole('button', { name: 'To listen to' })[0]);
        expect(screen.getByText('Grazie per la visione.')).toBeInTheDocument();
    });
});

describe('withdrawing a verdict', () => {
    it('makes the seal of a settled line the way back', async () => {
        const user = userEvent.setup();
        let withdrawn = false;
        renderTranscript({ ...TRANSCRIPT, items: [line({ verified: true })] });
        server.use(http.delete('*/campaigns/2/sessions/s1/recordings/frag.ogg/verdict', () => {
            withdrawn = true;
            return new HttpResponse(null, { status: 204 });
        }));

        await user.click(await screen.findByRole('button', { name: 'Fragment listened to: real · click to undo' }));

        await vi.waitFor(() => expect(withdrawn).toBe(true));
    });
});

describe('correcting words a line already has', () => {
    it('sends the new words together with the phrase they replace', async () => {
        const user = userEvent.setup();
        let sent: unknown = null;
        renderTranscript();
        server.use(http.put('*/campaigns/2/sessions/s1/recordings/frag.ogg/transcription', async ({ request }) => {
            sent = await request.json();
            return HttpResponse.json({ ok: true });
        }));

        await user.click(await screen.findByRole('button', { name: 'Correct these words' }));
        const box = screen.getByRole('textbox', { name: 'Correct these words' });
        // It opens on what is there: a correction is an edit, not a retyping.
        expect(box).toHaveValue('Tiro per colpire.');
        await user.clear(box);
        await user.type(box, 'Tiro per colpirlo.');
        await user.click(screen.getByRole('button', { name: 'Save' }));

        expect(sent).toEqual({ text: 'Tiro per colpirlo.', offsetStart: 2 });
    });
});

describe('a fragment no engine could read', () => {
    const LOST = {
        ...TRANSCRIPT,
        lostFragments: [{
            filename: 'lost.ogg',
            userId: 'u9',
            characterName: 'Alia',
            // Spoken before the line the transcript does have, so the order it
            // lands in is the order it was said, not the order it arrived in.
            timestamp: 5_000,
            macroLocation: null,
            microLocation: null,
            reason: 'GEMINI_BATCH_UNRECOVERED_RESULT: lost.ogg',
        }],
    };

    it('stands in the timeline where it was spoken, with its audio still reachable', async () => {
        renderTranscript(LOST);

        expect(await screen.findByText('Not transcribed')).toBeInTheDocument();
        // Before the transcribed line: the hole is at 4s, the words at 12s.
        const said = screen.getAllByText(/Not transcribed|Tiro per colpire\./);
        expect(said[0]).toHaveTextContent('Not transcribed');
        expect(screen.getAllByRole('button', { name: /hear this line alone/i }).length)
            .toBeGreaterThan(0);
    });

    it('takes the words a reader types and asks the server to keep them', async () => {
        const user = userEvent.setup();
        let sent: unknown = null;
        renderTranscript(LOST);
        server.use(http.put('*/campaigns/2/sessions/s1/recordings/lost.ogg/transcription', async ({ request }) => {
            sent = await request.json();
            return HttpResponse.json({ ok: true });
        }));

        await user.click(await screen.findByRole('button', { name: 'Write it out by hand' }));
        await user.type(screen.getByRole('textbox', { name: 'Write it out by hand' }), 'Aspetta. Senti anche tu?');
        await user.click(screen.getByRole('button', { name: 'Save' }));

        // No phrase named: a hole has none to preserve, so the words become the
        // whole fragment.
        expect(sent).toEqual({ text: 'Aspetta. Senti anche tu?', offsetStart: null });
    });
});
