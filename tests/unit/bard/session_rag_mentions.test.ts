import { SessionRagIndex, significantTerms, matchesAllTerms } from '../../../src/bard/agent/sessionRag';

/**
 * Finding a thing the session talks about, when the model names it and Whisper transcribed it.
 *
 * `includes(query)` was the rule, and session 12 answered `[]` to `Corona di Spine` — the phrase
 * never occurs in the transcript, while `corona` occurs fifteen times and `spine` twice. An empty
 * answer about the object the whole session revolves around is the worst kind of wrong: the model
 * believes it and stops looking.
 */

const SESSION = [
    '--- SCENE CHANGE: [Famine] - [Rovine Sotterranee] ---',
    '[t=1m] [TOMMY]: Provo a identificare la corona, quella di spine che abbiamo preso.',
    '[t=2m] [SEPHIROT]: La corona pulsa quando la tocchi.',
    '[t=3m] [DM]: La diavolessa vi osserva in silenzio.',
    '[t=4m] [KANUII]: Io non tocco niente.',
].join('\n');

const index = () => new SessionRagIndex(SESSION);

describe('significantTerms', () => {
    it('drops the connectives the two sides disagree about', () => {
        expect(significantTerms('Corona di Spine')).toEqual(['corona', 'spine']);
    });

    it('keeps a short query rather than emptying it', () => {
        expect(significantTerms('re')).toEqual(['re']);
    });

    it('is empty only for an empty query', () => {
        expect(significantTerms('   ')).toEqual([]);
        expect(matchesAllTerms('qualsiasi cosa', '')).toBe(false);
    });
});

describe('mentions', () => {
    it('finds a thing named as a phrase the transcript never spells out', () => {
        const turns = index().mentions('Corona di Spine', 10);
        expect(turns.length).toBeGreaterThan(0);
    });

    it('puts the turn carrying every word before the ones carrying some', () => {
        const turns = index().mentions('Corona di Spine', 10);
        expect(turns[0].content).toContain('spine');
        expect(turns.map((t: any) => t.speaker)).toContain('SEPHIROT');
    });

    it('still answers nothing when the session really says nothing', () => {
        expect(index().mentions('astronave', 10)).toEqual([]);
    });

    it('carries the place each turn was spoken in', () => {
        expect(index().mentions('corona', 10)[0].location).toBe('Famine - Rovine Sotterranee');
    });

    it('respects the limit', () => {
        expect(index().mentions('corona', 1)).toHaveLength(1);
    });
});
