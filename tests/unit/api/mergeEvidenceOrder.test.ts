/**
 * The order in which duplicate candidates are offered to the user.
 *
 * `findDuplicates` mixes three unrelated scales into one `score` field — a fixed 1.0 for an exact
 * normalized name, a trigram/Levenshtein blend, and a cosine between dossier texts — and used to
 * rank by that raw number. The weakest of the three then won: two different NPCs of the same
 * faction have dossiers that read alike and score a high cosine, which pushed them above a real
 * near-name duplicate. Ranking is what the user reads first, so the wrong order is a wrong merge
 * offered at the top of the list.
 */
import { compareEvidence } from '../../../src/bard/reconciliation/evidence';

const first = (a: { score: number; reason: string }, b: { score: number; reason: string }) =>
    (compareEvidence(a, b) < 0 ? a : b).reason;

describe('Duplicate candidate ordering', () => {
    it('does not let a dossier cosine outrank a near-name match', () => {
        // The regression itself: 0.93 > 0.88 as numbers, but a name typo is evidence of identity
        // and a similar description is only a reason to go and look.
        const semantic = { score: 0.93, reason: 'semantic_embedding' };
        const nearName = { score: 0.88, reason: 'trigram=0.85,lev=0.90' };
        expect(first(semantic, nearName)).toBe('trigram=0.85,lev=0.90');
        expect(first(nearName, semantic)).toBe('trigram=0.85,lev=0.90');
    });

    it('ranks an exact normalized name above every weaker kind of evidence', () => {
        const exact = { score: 1.0, reason: 'exact_normalized_match' };
        for (const other of ['first_char_typo', 'context_match', 'semantic_embedding', 'desc_mentions_query']) {
            expect(first(exact, { score: 0.99, reason: other })).toBe('exact_normalized_match');
        }
    });

    it('prefers the weaker-scoring candidate when its evidence is stronger', () => {
        // A description mention at 0.87 must still lose to a poor name match at 0.52.
        const desc = { score: 0.87, reason: 'desc_mentions_query' };
        const weakName = { score: 0.52, reason: 'trigram=0.50,lev=0.53' };
        expect(first(desc, weakName)).toBe('trigram=0.50,lev=0.53');
    });

    it('falls back to the score inside one tier, where the numbers are comparable', () => {
        const a = { score: 0.91, reason: 'semantic_embedding' };
        const b = { score: 0.74, reason: 'semantic_embedding' };
        expect(compareEvidence(a, b)).toBeLessThan(0);
        expect(compareEvidence(b, a)).toBeGreaterThan(0);
    });

    it('ranks an unknown reason last instead of somewhere in the middle', () => {
        // `manual_selection` and the `normalized` placeholder carry no evidence at all.
        const unknown = { score: 1.0, reason: 'manual_selection' };
        expect(first(unknown, { score: 0.72, reason: 'semantic_embedding' })).toBe('semantic_embedding');
        expect(first(unknown, { score: 0.5, reason: 'trigram=0.4,lev=0.6' })).toBe('trigram=0.4,lev=0.6');
    });

    it('sorts a mixed cluster the way the user should read it', () => {
        const members = [
            { score: 0.95, reason: 'semantic_embedding' },
            { score: 0.60, reason: 'trigram=0.55,lev=0.63' },
            { score: 1.0, reason: 'exact_normalized_match' },
            { score: 0.84, reason: 'query_desc_mentions_entity' },
        ];
        expect(members.slice().sort(compareEvidence).map((m) => m.reason)).toEqual([
            'exact_normalized_match',
            'trigram=0.55,lev=0.63',
            'semantic_embedding',
            'query_desc_mentions_entity',
        ]);
    });
});
