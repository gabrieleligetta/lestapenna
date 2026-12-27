/**
 * The verdict that deletes an entity.
 *
 * `aiConfirmSameEntity` and its four siblings in npc.ts/location.ts used to read the model's answer
 * with `answer.includes("YES") || answer.includes("SI")`. A YES there merges two entities: one row
 * is deleted, its history repointed, its RAG cards unified. There is no undo, and the reconcile
 * client is Ollama-first, which routinely reasons aloud instead of answering one word.
 */
import { parseYesNo, confidenceFromLogprobs } from '../../../src/bard/reconciliation/semantic';

describe('Reconciliation YES/NO verdict', () => {
    it('does not read a refusal as consent', () => {
        // The exact failure the audit found: "EYES".includes("YES") is true in JavaScript.
        expect(parseYesNo('NO, the eyes described are a different colour, so these are not the same NPC')).toBe(false);
        expect(parseYesNo('They have different eyes. NO')).toBe(false);
    });

    it('does not find consent inside ordinary Italian words', () => {
        // "SI" is a substring of simile, decisione, possibile — all common in a reasoned answer.
        expect(parseYesNo('Sono simili ma non identici, quindi NO')).toBe(false);
        expect(parseYesNo('La decisione è possibile: NO')).toBe(false);
        expect(parseYesNo('Non è lo stesso personaggio')).toBe(false);
    });

    it('accepts a real yes, in either language, however the model spells it', () => {
        expect(parseYesNo('YES')).toBe(true);
        expect(parseYesNo('yes')).toBe(true);
        expect(parseYesNo('SI')).toBe(true);
        // Accents are stripped before matching: `\b` is defined over [A-Za-z0-9_], so `\bSÌ\b`
        // could never match anything.
        expect(parseYesNo('Sì')).toBe(true);
    });

    it('takes the conclusion when the model reasons aloud first', () => {
        expect(parseYesNo('Let me think. The first is a guard, the second is a guard. YES')).toBe(true);
        expect(parseYesNo('At first they look alike — YES they could be — but the roles differ. NO')).toBe(false);
    });

    it('refuses to merge when there is no verdict at all', () => {
        // Fail closed: not merging is recoverable, merging is not.
        expect(parseYesNo('')).toBe(false);
        expect(parseYesNo('maybe')).toBe(false);
        expect(parseYesNo('Non saprei dire con certezza')).toBe(false);
    });
});

describe('Confidence read off the token distribution', () => {
    const at = (top: Array<[string, number]>) => [{ token: top[0][0], top: top.map(([token, logprob]) => ({ token, logprob })) }];

    it('turns the measured alternatives into a probability', () => {
        // The exact numbers the table PC returned for "Vescovo Aldo" vs "Vescovo Aldio" on 2026-09-21.
        // The verdict was NO, and the distribution says it was very nearly a coin toss.
        const c = confidenceFromLogprobs(at([['NO', -0.4572], ['YES', -1.0635], ['No', -4.9958], ['Yes', -5.3575]]));
        expect(c).toBeCloseTo(0.354, 2);
    });

    it('reads a confident duplicate and a confident non-duplicate apart', () => {
        expect(confidenceFromLogprobs(at([['YES', -0.01], ['NO', -4.6]]))!).toBeGreaterThan(0.95);
        expect(confidenceFromLogprobs(at([['NO', -0.0001], ['YES', -12]]))!).toBeLessThan(0.05);
    });

    it('folds the case variants the tokenizer offers into their verdict', () => {
        // 'Yes'/'No'/'SI' are the same two answers; ignoring them would misreport the split.
        const c = confidenceFromLogprobs(at([['YES', -0.7], ['Yes', -0.7], ['NO', -0.7], ['No', -0.7]]));
        expect(c).toBeCloseTo(0.5, 5);
        expect(confidenceFromLogprobs(at([['SI', -0.1], ['NO', -2.3]]))!).toBeGreaterThan(0.85);
    });

    it('takes the last position carrying a verdict, as the prose parser does', () => {
        // Survives deliberation being turned back on, where the answer is not the first token.
        const logprobs = [
            { token: 'Let', top: [{ token: 'Let', logprob: -0.2 }] },
            { token: 'NO', top: [{ token: 'NO', logprob: -2.3 }, { token: 'YES', logprob: -0.1 }] },
        ];
        expect(confidenceFromLogprobs(logprobs)!).toBeGreaterThan(0.85);
    });

    it('returns null rather than a plausible wrong number', () => {
        expect(confidenceFromLogprobs(undefined)).toBeNull();
        expect(confidenceFromLogprobs([])).toBeNull();
        // Only one reading offered: that is the boolean we already have, not a probability.
        expect(confidenceFromLogprobs(at([['YES', -0.01], ['Sure', -5]]))).toBeNull();
        expect(confidenceFromLogprobs(at([['maybe', -0.5], ['perhaps', -1]]))).toBeNull();
    });
});
