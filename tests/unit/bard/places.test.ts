import { planPlaces, planScenes } from '../../../src/bard/places/apply';
import { stitchPlaces, stitchScenes, type PlaceSegment, type SceneSegment } from '../../../src/bard/places/detect';
import { chunkTurns, renderTurn, type PlacesTurn } from '../../../src/bard/places/input';
import { segmentsFromScenes, segmentsFromTravel, turnAtMinute } from '../../../src/bard/places';

/** A session of `count` turns, one per minute, two per fragment. */
function turns(count: number): PlacesTurn[] {
    return Array.from({ length: count }, (_, index) => ({
        index,
        minute: index,
        time: 1_000_000 + index * 60_000,
        speaker: index % 2 === 0 ? 'Helena' : 'DM',
        text: `line ${index}`,
        filename: `frag-${Math.floor(index / 2)}.ogg`,
        macro: 'Pestum',
        micro: 'Nosocomio',
    }));
}

const place = (fromTurn: number, micro: string): PlaceSegment =>
    ({ fromTurn, macro: 'Pestum', micro, reason: '' });

const scene = (fromTurn: number, title: string): SceneSegment => ({ fromTurn, title });

describe('places: the anchors the analyst reports', () => {
    it('resolves a minute to the first turn spoken at or after it', () => {
        const session = turns(10);
        expect(turnAtMinute(session, 0)).toBe(0);
        expect(turnAtMinute(session, 4)).toBe(4);
        // Past the end of the evening: the last turn, not an index nobody has.
        expect(turnAtMinute(session, 99)).toBe(9);
    });

    it('keeps only the travel entries that carry a marker', () => {
        const segments = segmentsFromTravel(turns(10), [
            { macro: 'Pestum', micro: 'Nosocomio', atMinute: 0 },
            { macro: 'Pestum', micro: 'Caverna', reason: 'discesa' },
            { macro: 'Pestum', micro: 'Superficie', atMinute: 6 },
        ]);

        expect(segments.map(s => [s.fromTurn, s.micro])).toEqual([[0, 'Nosocomio'], [6, 'Superficie']]);
    });

    it('reads the scenes the analyst cut, on their own minutes', () => {
        const scenes = segmentsFromScenes(turns(120), [
            { title: 'La trattativa', atMinute: 0 },
            { title: 'Lo scontro', atMinute: 40 },
            { title: 'Senza ora' },
        ]);

        expect(scenes).toEqual([{ fromTurn: 0, title: 'La trattativa' }, { fromTurn: 40, title: 'Lo scontro' }]);
    });

    it('falls back to the titles of an answer cached before scenes existed', () => {
        const scenes = segmentsFromScenes(turns(120), undefined, [
            { macro: 'Pestum', micro: 'Nosocomio', atMinute: 0, title: 'Ingresso nel nosocomio' },
            { macro: 'Pestum', micro: 'Caverna', atMinute: 50, title: 'La discesa' },
        ]);

        expect(scenes.map(s => s.title)).toEqual(['Ingresso nel nosocomio', 'La discesa']);
    });
});

describe('places: stitching the chunks', () => {
    it('drops a repeat of the place already in force', () => {
        const stitched = stitchPlaces([
            [place(0, 'Nosocomio'), place(12, 'Superficie')],
            [place(12, 'Superficie'), place(30, 'Caverna')],
        ]);
        expect(stitched.map(s => [s.fromTurn, s.micro])).toEqual([[0, 'Nosocomio'], [12, 'Superficie'], [30, 'Caverna']]);
    });

    it('refuses a segment that goes backwards', () => {
        const stitched = stitchPlaces([[place(0, 'Nosocomio'), place(20, 'Caverna')], [place(8, 'Superficie')]]);
        expect(stitched.map(s => s.micro)).toEqual(['Nosocomio', 'Caverna']);
    });

    it('lets the party come back to a place it left', () => {
        const stitched = stitchPlaces([[place(0, 'Nosocomio'), place(10, 'Caverna'), place(40, 'Nosocomio')]]);
        expect(stitched).toHaveLength(3);
    });

    it('opens a scene where nobody moved', () => {
        // Nine sessions out of twenty never leave one place: if a scene needed a move they
        // would be one heading over three hours.
        const stitched = stitchScenes([[scene(0, 'La trattativa'), scene(60, 'Lo scontro nel corridoio')]]);
        expect(stitched.map(s => s.title)).toEqual(['La trattativa', 'Lo scontro nel corridoio']);
    });

    it('refuses a second heading a few lines after the first', () => {
        const stitched = stitchScenes([[scene(0, 'La trattativa'), scene(6, 'La trattativa continua')]]);
        expect(stitched).toHaveLength(1);
    });

    it('drops the heading the overlapping chunk repeats', () => {
        const stitched = stitchScenes([[scene(0, 'La trattativa')], [scene(40, 'La trattativa')]]);
        expect(stitched).toHaveLength(1);
    });
});

describe('places: what gets written onto the fragments', () => {
    it('gives a fragment straddling a move the place of its first line', () => {
        // Turn 5 is the second half of frag-2, whose first line (turn 4) is still upstairs.
        const planned = planPlaces(turns(8), [place(0, 'Nosocomio'), place(5, 'Caverna')]);

        expect(planned[0].filenames).toEqual(['frag-0.ogg', 'frag-1.ogg', 'frag-2.ogg']);
        expect(planned[1].filenames).toEqual(['frag-3.ogg']);
        // The turn count still follows the words, not the files.
        expect(planned[0].turns).toBe(5);
        expect(planned[1].turns).toBe(3);
    });

    it('stamps each place with the clock of its first line', () => {
        const session = turns(8);
        const planned = planPlaces(session, [place(0, 'Nosocomio'), place(4, 'Caverna')]);

        expect(planned[0].at).toBe(session[0].time);
        expect(planned[1].at).toBe(session[4].time);
    });

    it('cuts the scenes where the scenes are, not where the places are', () => {
        const session = turns(12);
        const planned = planScenes(session, [scene(0, 'La trattativa'), scene(7, 'Lo scontro')]);

        expect(planned.map(s => s.title)).toEqual(['La trattativa', 'Lo scontro']);
        // Frag-3 holds turns 6 and 7: the scene opens inside it, so it stays with the first.
        expect(planned[0].filenames).toEqual(['frag-0.ogg', 'frag-1.ogg', 'frag-2.ogg', 'frag-3.ogg']);
        expect(planned[1].filenames).toEqual(['frag-4.ogg', 'frag-5.ogg']);
    });

    it('writes nothing when nobody found a place', () => {
        expect(planPlaces(turns(4), [])).toEqual([]);
        expect(planPlaces([], [place(0, 'Nosocomio')])).toEqual([]);
        expect(planScenes(turns(4), [])).toEqual([]);
    });
});

describe('places: what the model is shown', () => {
    it('numbers every turn, because the number is the answer', () => {
        expect(renderTurn(turns(1)[0])).toBe('#0 [t=0m] [Helena] line 0');
    });

    it('overlaps the chunks, so a move announced at a cut is seen twice', () => {
        const chunks = chunkTurns(turns(2000));
        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks[1].from).toBeLessThan(chunks[0].to);
        expect(chunks[chunks.length - 1].to).toBe(2000);
    });
});

jest.mock('../../../src/services/atlasEntries', () => ({ arriveAt: jest.fn() }));
jest.mock('../../../src/db', () => ({
    listAtlasEntries: jest.fn(() => [
        { macro_location: 'Dominio di Ogma', micro_location: 'Palazzo centrale' },
        { macro_location: 'Nuova Arkosia', micro_location: 'Palazzo Imperiale' },
        { macro_location: 'Pestum', micro_location: 'Nosocomio' },
    ]),
    getSessionTranscript: jest.fn(() => []),
    clearSessionLocationHistory: jest.fn(),
}));

describe('places: the campaign owns the names', () => {
    const { canonicaliseSegments } = require('../../../src/bard/places/atlas');

    it('keeps a place the atlas already spells, in the atlas spelling', () => {
        const [found] = canonicaliseSegments(1, [
            { fromTurn: 0, macro: 'dominio di  OGMA', micro: 'Palazzo centrale', reason: '' },
        ]);
        expect(found).toMatchObject({ macro: 'Dominio di Ogma', micro: 'Palazzo centrale', isNew: false });
    });

    it('repairs a region the model promoted, from the room alone', () => {
        // The measured failure: "Palazzo Imperiale" answered as the macro, with a made-up room.
        const [found] = canonicaliseSegments(1, [
            { fromTurn: 0, macro: 'Palazzo Imperiale', micro: 'Palazzo Imperiale', reason: '' },
        ]);
        expect(found).toMatchObject({ macro: 'Nuova Arkosia', micro: 'Palazzo Imperiale', isNew: false });
    });

    it('marks a place the campaign has never been to instead of dropping it', () => {
        const [found] = canonicaliseSegments(1, [
            { fromTurn: 0, macro: 'Montagna', micro: 'Cripta sconosciuta', reason: '' },
        ]);
        expect(found).toMatchObject({ macro: 'Montagna', micro: 'Cripta sconosciuta', isNew: true });
    });
});

describe('places: the same place said shorter', () => {
    const { canonicaliseSegments } = require('../../../src/bard/places/atlas');
    const db = require('../../../src/db');

    it('recognises an abbreviation when only one place can be meant', () => {
        db.listAtlasEntries.mockReturnValueOnce([
            { macro_location: 'Pestum', micro_location: 'Caverna del Fiume Sotterraneo' },
            { macro_location: 'Pestum', micro_location: 'Nosocomio' },
        ]);
        const [found] = canonicaliseSegments(2, [
            { fromTurn: 0, macro: 'Pestum', micro: 'Fiume sotterraneo', reason: '' },
        ]);
        expect(found).toMatchObject({ micro: 'Caverna del Fiume Sotterraneo', isNew: false });
    });

    it('refuses an abbreviation that two places answer to', () => {
        db.listAtlasEntries.mockReturnValueOnce([
            { macro_location: 'Pestum', micro_location: 'Cripta del Nord' },
            { macro_location: 'Pestum', micro_location: 'Cripta del Sud' },
        ]);
        const [found] = canonicaliseSegments(2, [
            { fromTurn: 0, macro: 'Pestum', micro: 'Cripta', reason: '' },
        ]);
        expect(found.isNew).toBe(true);
    });

    it('marks an abbreviation its own region could settle but the campaign cannot', () => {
        // Narrowing to the region first was tried and checked against the transcripts: it
        // gets «Famine | Rifugio» right and «Famine | Rovine» wrong, snapping it onto
        // «Rovine Sotterranee» four sessions before the party ever went underground.
        db.listAtlasEntries.mockReturnValueOnce([
            { macro_location: 'Famine', micro_location: 'Rifugio della Chiesa' },
            { macro_location: 'Pestum', micro_location: 'Rifugio di Helena' },
        ]);
        const [found] = canonicaliseSegments(2, [
            { fromTurn: 0, macro: 'Famine', micro: 'Rifugio', reason: '' },
        ]);
        expect(found.isNew).toBe(true);
    });

    it('ignores the parenthetical the model adds to explain itself', () => {
        db.listAtlasEntries.mockReturnValueOnce([{ macro_location: 'Caelum', micro_location: 'Locanda' }]);
        const [found] = canonicaliseSegments(2, [
            { fromTurn: 0, macro: 'Caelum', micro: "Locanda (vicino all'Ateneo)", reason: '' },
        ]);
        expect(found).toMatchObject({ micro: 'Locanda', isNew: false });
    });

    it('brings back a place the model promoted to a region', () => {
        // «Deserto Anomalo | Rovine Antiche» for a place the atlas files under Terre
        // Selvagge: the region is the giveaway, the room under it was invented.
        db.listAtlasEntries.mockReturnValueOnce([
            { macro_location: 'Terre Selvagge', micro_location: 'Deserto Anomalo e Rovine' },
        ]);
        const [found] = canonicaliseSegments(2, [
            { fromTurn: 0, macro: 'Deserto Anomalo', micro: 'Rovine Antiche', reason: '' },
        ]);
        expect(found).toMatchObject({ macro: 'Terre Selvagge', micro: 'Deserto Anomalo e Rovine', isNew: false });
    });

    it('still marks a region nothing in the atlas answers to', () => {
        db.listAtlasEntries.mockReturnValueOnce([
            { macro_location: 'Terre Selvagge', micro_location: 'Deserto Anomalo e Rovine' },
        ]);
        const [found] = canonicaliseSegments(2, [
            { fromTurn: 0, macro: 'Famine', micro: 'Casa abbandonata', reason: '' },
        ]);
        expect(found).toMatchObject({ macro: 'Famine', micro: 'Casa abbandonata', isNew: true });
    });
});
