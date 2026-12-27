import { discriminatingWords, namesEntity } from '../../../src/bard/agent/tools';
import { SessionRagIndex } from '../../../src/bard/agent/sessionRag';
import { parseShortId } from '../../../src/utils/shortId';

/**
 * The one-word names the register never wrote down.
 *
 * At the table nobody says "Corona di Spine": they say "la corona". The register says the full
 * name, `includes` sees two different strings, and the scene where the party debates the crown
 * comes back carrying no known entity at all. An `aliases` column fixes this for NPCs — four of
 * them have one, hand-filled — and for nothing else: artifacts, quests, items and places have no
 * such column, so `Corona di Spine` could not have an alias even in principle.
 *
 * Deriving them instead needs two guards, and both were found by watching it get it wrong:
 * `vecchio` is unique in the register and ordinary in the language, and on its own it dragged the
 * Vecchio dei Tarocchi into twenty-two scenes out of twenty-three.
 */

const REGISTER = [
    { name: 'Corona di Spine', type: 'artifact' },
    { name: 'Mazzo di Tarocchi', type: 'artifact' },
    { name: 'Vecchio dei Tarocchi', type: 'npc' },
    { name: 'Dama Pallida', type: 'npc' }
];

describe('discriminatingWords', () => {
    const all = () => discriminatingWords(REGISTER, () => true);

    it('makes an alias of a word only one entity owns', () => {
        expect(all().get('corona')).toBe('Corona di Spine');
        expect(all().get('pallida')).toBe('Dama Pallida');
    });

    it('leaves a word two entities share alone', () => {
        expect(all().has('tarocchi')).toBe(false);
    });

    it('drops a word that is unique in the register but common in the session', () => {
        const rare = discriminatingWords(REGISTER, word => word !== 'vecchio');
        expect(rare.has('vecchio')).toBe(false);
        expect(rare.get('corona')).toBe('Corona di Spine');
    });
});

describe('namesEntity', () => {
    const alias = discriminatingWords(REGISTER, () => true);

    it('still matches the full name however it is spelled out', () => {
        expect(namesEntity('prendo la corona di spine dal piedistallo', 'Corona di Spine', alias)).toBe(true);
    });

    it('matches the word the table actually says', () => {
        expect(namesEntity('la corona pesa', 'Corona di Spine', alias)).toBe(true);
    });

    it('wants a derived alias said more than once before crediting a scene', () => {
        expect(namesEntity('la corona pesa', 'Corona di Spine', alias, 2)).toBe(false);
        expect(namesEntity('la corona pesa, la corona brucia', 'Corona di Spine', alias, 2)).toBe(true);
    });
});

describe('spokenRarely', () => {
    // Four scenes' worth of turns: `corona` belongs to one of them, `vecchio` to all four.
    const SESSION = [
        ...Array.from({ length: 15 }, () => '[t=1m] [DM]: Il vecchio parla della corona di spine che brucia.'),
        ...Array.from({ length: 45 }, () => '[t=2m] [DM]: Il vecchio parla di rune sulla pietra.')
    ].join('\n');

    it('tells a word that belongs to a few moments from one that belongs to the language', () => {
        const index = new SessionRagIndex(SESSION);
        expect(index.spokenRarely('vecchio')).toBe(false);
        expect(index.spokenRarely('corona')).toBe(true);
    });
});

/**
 * A short id handed to a transcript search.
 *
 * `ptsw4 Indagare su Pestum` scored on `pestum` alone and came back with three plausible-looking
 * passages about nothing, so the empty-answer path could never catch it — which is the whole
 * reason the check runs before the search rather than after.
 */
describe('shortIdHint', () => {
    it('is not confused by an ordinary five-letter word', () => {
        expect(parseShortId('corona')).toBeNull();
        expect(parseShortId('ptsw4')).toBe('ptsw4');
        expect(parseShortId('#ptsw4')).toBe('ptsw4');
    });
});

/**
 * Why the register said nothing, when the reason is that it has never said anything.
 *
 * `{count: 0, results: []}` cannot distinguish "this campaign has no NPCs yet" from "your query was
 * wrong", and those call for opposite reactions. On a campaign's first session *every* register
 * lookup is empty — and an unexplained empty answer is what made a model spend eight calls and
 * thirty-one thousand tokens looking for something that was somewhere else.
 */
describe('coldStartNote', () => {
    const { toolResultEnvelope } = require('../../../src/bard/agent/runtime');

    it('is one record, not an envelope of its own', () => {
        // The bug this pins: returning `{count, results}` produced
        // `{"count":1,"results":[{"count":0,"results":[]}]}` once wrapped.
        const wrapped = JSON.parse(toolResultEnvelope({ note: 'vuoto' }).content);
        expect(wrapped).toEqual({ count: 1, results: [{ note: 'vuoto' }] });
    });
});
