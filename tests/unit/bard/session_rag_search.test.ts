import { SessionRagIndex } from '../../../src/bard/agent/sessionRag';

/**
 * Ranking the fragments of a session, when the query is written by a model.
 *
 * The rule was one point per distinct query word present — no frequency, no rarity — and session
 * 12 answered `Corona di Spine rituale identificazione Tyr` with a page about prestidigitazione:
 * three common words beat the scene that says `corona` five times and none of the rest. Then the
 * tool cut the winning fragment to its first 900 characters, so even a right answer could arrive
 * showing the part that did not match.
 */

const FILLER = 'Il gruppo discute del rituale e della identificazione, e parla di Tyr a lungo, senza concludere. '.repeat(12);
const SUBJECT = 'SEPHIROT: indossare la corona sarebbe un patto. La corona pesa. Tocco la corona di spine, la corona brucia, la corona parla. '.repeat(3);

const SESSION = [
    `[t=1m] [DM]: ${FILLER}`,
    `[t=2m] [DM]: ${FILLER}`,
    `[t=3m] [DM]: ${SUBJECT}`,
    `[t=4m] [DM]: ${FILLER}`
].join('\n');

const index = () => new SessionRagIndex(SESSION);

describe('search', () => {
    it('puts the fragment the query is about above the ones sharing its common words', () => {
        const [top] = index().search('Corona di Spine rituale identificazione Tyr', 3);
        expect(top.content).toContain('corona');
    });

    it('weighs how often a word is said, not merely that it was', () => {
        const hits = index().search('corona', 4);
        expect(hits[0].content.match(/corona/gi)!.length).toBeGreaterThan(1);
    });

    it('answers nothing when no query word occurs', () => {
        expect(index().search('astronave', 5)).toEqual([]);
    });

    it('hands back whole fragments, not their opening lines', () => {
        const [top] = index().search('corona', 1);
        expect(top.content.length).toBeGreaterThan(900);
    });
});

/**
 * A capital letter is not a name, in transcribed spoken Italian.
 *
 * Session 12's list opened `I'm (52)`, `Grazie (33)`, `Per (25)`, `Quindi (19)` — sentence
 * openers, every one, against a hand-written stop list of twelve words that could never keep up.
 * What separates them from a name is where the word sits, not how it is spelled.
 */
describe('candidateNames', () => {
    const SPOKEN = [
        '[t=1m] [TOMMY]: Grazie per la visione. Quindi Antoine si avvicina alla corona.',
        '[t=2m] [DM]: Grazie. Per ora Antoine tace. Quindi aspettate.',
        '[t=3m] [SEPHIROT]: Grazie mille. Chiedo a Antoine cosa ne pensa.'
    ].join('\n');

    const names = () => new SessionRagIndex(SPOKEN).candidateNames(20).map(entry => entry.replace(/ \(\d+\)$/, ''));

    it('keeps a name said in the middle of a sentence', () => {
        expect(names()).toContain('Antoine');
    });

    it('drops the words that only ever open one', () => {
        expect(names()).not.toContain('Grazie');
        expect(names()).not.toContain('Quindi');
    });

    it('does not let the speaker labels vote', () => {
        expect(names()).not.toContain('Tommy');
    });

    it("drops Whisper's English debris, which has the shape of a name", () => {
        const withDebris = new SessionRagIndex(
            "[t=1m] [DM]: Allora I'm dice Antoine, e ancora I'm, e poi I'm."
        ).candidateNames(20).map(entry => entry.replace(/ \(\d+\)$/, ''));
        expect(withDebris).not.toContain("I'm");
    });
});

/**
 * The session as a table of contents, read before searching rather than instead of it.
 *
 * Session 12 is 333 turns in a single location with no timestamps, so neither place nor time can
 * cut it: the sequence is the only real boundary. What makes an entry useful is its label, and a
 * label made of the commonest words is `che`, `non`, `per` — said everywhere, separating nothing.
 */
describe('scenes', () => {
    const CROWN = 'La corona di spine brucia, la corona vincola, la corona pesa sul possessore. ';
    const RUNES = 'Le rune sulla pietra si spostano, incidiamo le rune, la pietra risponde alle rune. ';
    const FILLER = 'Non so che dire, per me va bene, quindi non facciamo niente di che. ';

    const SESSION = [
        ...Array.from({ length: 15 }, (_, i) => `[t=${i}m] [DM]: ${CROWN}${FILLER}`),
        ...Array.from({ length: 15 }, (_, i) => `[t=${20 + i}m] [DM]: ${RUNES}${FILLER}`)
    ].join('\n');

    const scenes = () => new SessionRagIndex(SESSION).scenes();

    it('cuts the session into readable stretches', () => {
        expect(scenes().length).toBeGreaterThan(1);
    });

    it('labels each with what separates it, not with what everyone says', () => {
        const [first, second] = scenes();
        expect(first.terms).toContain('corona');
        expect(second.terms).toContain('rune');
        expect(scenes().every(s => !s.terms.includes('che'))).toBe(true);
    });

    it('hands back the whole scene by id', () => {
        const [first] = scenes();
        const turns = new SessionRagIndex(SESSION).sceneTurns(first.id);
        expect(turns).toHaveLength(first.to - first.from);
        expect(turns[0].content).toContain('corona');
    });

    it('answers nothing for an id that does not exist', () => {
        expect(new SessionRagIndex(SESSION).sceneTurns('scene-999')).toEqual([]);
    });
});

/**
 * What a speaker said that was worth saying.
 *
 * It used to be the first `limit` turns in order, which on a speaker with a hundred and forty of
 * them means `"Sì."` and `"Ah, che successo?"` — the two most trivial lines of the session, handed
 * over as that character's contribution.
 */
describe('speakerTurns', () => {
    const SESSION = [
        '[t=1m] [TOMMY]: Sì.',
        '[t=2m] [TOMMY]: Ah, che successo?',
        '[t=3m] [DM]: Qualcosa si muove.',
        '[t=4m] [TOMMY]: Divido il bottino con i compagni: tre pozioni di cura maggiori e una antitossina superiore.',
        '[t=5m] [TOMMY]: Rivoglio la mia maschera, me l\'hanno rubata al mercato di Pestum.'
    ].join('\n');

    const index = () => new SessionRagIndex(SESSION);

    it('gives the substantial turns, not the first ones uttered', () => {
        const [top] = index().speakerTurns('TOMMY', 2);
        expect(top.content).toContain('bottino');
    });

    it('keeps them in the order they were spoken', () => {
        const turns = index().speakerTurns('TOMMY', 2);
        expect(turns[0].index).toBeLessThan(turns[1].index);
    });

    it('narrows to a subject when one is given', () => {
        const turns = index().speakerTurns('TOMMY', 5, undefined, 'maschera');
        expect(turns).toHaveLength(1);
        expect(turns[0].content).toContain('maschera');
    });
});
