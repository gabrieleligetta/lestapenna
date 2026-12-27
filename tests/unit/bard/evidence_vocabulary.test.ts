/**
 * One vocabulary, replacing three that disagreed.
 *
 * `npc.ts` carried SYNTACTIC_AUTO_MERGE_REASONS (6 entries), `batchReconciler.ts` carried
 * SAFE_AUTO_MERGE_REASONS (3), and `merge.service.ts` carried EVIDENCE_TIER — three answers to one
 * question, drifting apart in silence because they were lists of strings that nothing checked.
 *
 * The consolidation is only safe if the new predicate decides exactly what the old lists decided,
 * over the reasons each matcher can actually mint. That is what the first two blocks assert, by
 * re-running the old membership test against the new one for every reason in each vocabulary.
 * They fail the moment a tier is edited in a way that changes a live decision.
 */
import { evidenceTier, isStrongNameEvidence, compareEvidence, EvidenceTier } from '../../../src/bard/reconciliation/evidence';

/**
 * The reasons `entityIndex.localMatch` produced when the three lists were consolidated — the
 * input `batchReconciler` sees. `registered_alias` is deliberately not here: it was added later
 * and it is meant to *change* a decision the old lists made, so it is asserted on its own below.
 */
const LOCAL_MATCH_VOCABULARY = [
    'exact_match',
    'context_match',
    'context_fuzzy',
    'trigram=0.81,lev=0.90',
    'first_char_typo',
    'desc_mentions_query',
    'query_desc_mentions_entity',
];

/** Every reason the candidate loop in `npc.ts` can produce. */
const NPC_VOCABULARY = [
    'exact_match',
    'first_char_typo',
    'typo_dist_1',
    'levenshtein=0.82',
    'strong_prefix_match',
    'substring_prefix_match',
    'substring_contained_only',
    'full_token_overlap (2/2)',
    'partial_token_overlap (1)',
    'desc_mentions_query',
    'query_desc_mentions_entity',
    'semantic_match',
];

describe('The shared predicate reproduces the lists it replaced', () => {
    it('decides for batchReconciler exactly what SAFE_AUTO_MERGE_REASONS decided', () => {
        const OLD = ['exact_match', 'context_match', 'first_char_typo'];
        for (const reason of LOCAL_MATCH_VOCABULARY) {
            expect([reason, isStrongNameEvidence(reason)])
                .toEqual([reason, OLD.some((r) => reason.includes(r))]);
        }
    });

    it('decides for npc.ts exactly what SYNTACTIC_AUTO_MERGE_REASONS decided', () => {
        const OLD = [
            'exact_match', 'first_char_typo', 'typo_dist_1',
            'strong_prefix_match', 'substring_prefix_match', 'full_token_overlap',
        ];
        for (const reason of NPC_VOCABULARY) {
            expect([reason, isStrongNameEvidence(reason)])
                .toEqual([reason, OLD.some((r) => reason.includes(r))]);
        }
    });
});

describe('Evidence tiers', () => {
    it('never calls a description-derived match strong enough to stand alone', () => {
        // These never auto-merge and never outrank a name: the texts reading alike is a reason to
        // look, and Cassandra / Dama Pallida is why — same person, two rows the table wants kept.
        for (const reason of ['desc_mentions_query', 'query_desc_mentions_entity', 'semantic_match', 'semantic_embedding']) {
            expect(evidenceTier(reason)).toBe(EvidenceTier.DESCRIPTION);
            expect(isStrongNameEvidence(reason)).toBe(false);
        }
    });

    it('reads the two spellings of a semantic match as one thing', () => {
        // `npc.ts` says `semantic_match`, `merge.service` says `semantic_embedding`. Two matchers
        // that never met, one concept.
        expect(evidenceTier('semantic_match')).toBe(evidenceTier('semantic_embedding'));
        expect(evidenceTier('exact_match')).toBe(evidenceTier('exact_normalized_match'));
    });

    it('reads a reason that carries its own numbers', () => {
        expect(evidenceTier('trigram=0.81,lev=0.90')).toBe(EvidenceTier.NAME_FUZZY);
        expect(evidenceTier('levenshtein=0.77')).toBe(EvidenceTier.NAME_FUZZY);
        expect(evidenceTier('full_token_overlap (2/2)')).toBe(EvidenceTier.NAME_STRONG);
        expect(evidenceTier('partial_token_overlap (1)')).toBe(EvidenceTier.NAME_FUZZY);
    });

    it('does not read a partial overlap as a full one', () => {
        // The prefix table is ordered for this: both end in `_token_overlap`.
        expect(evidenceTier('partial_token_overlap (1)')).toBeLessThan(evidenceTier('full_token_overlap (2/2)'));
    });

    it('reads an alias on file as certainty, not as a resemblance', () => {
        // Nobody guessed it: a person wrote it on the sheet, or a merge or a confirmed
        // reconciliation wrote it back. Left unrecognised it would rank last, and the
        // reconciler would buy an AI call for something already in the archive.
        expect(evidenceTier('registered_alias')).toBe(EvidenceTier.EXACT);
        expect(isStrongNameEvidence('registered_alias')).toBe(true);
    });

    it('ranks an unrecognised reason last rather than somewhere in the middle', () => {
        for (const reason of ['manual_selection', 'normalized', 'no_match', 'something_invented_later']) {
            expect(evidenceTier(reason)).toBe(EvidenceTier.UNKNOWN);
            expect(isStrongNameEvidence(reason)).toBe(false);
        }
    });

    it('still keeps a cosine from outranking a near-name match', () => {
        // The ordering bug this began with: 0.93 beats 0.88 as a number, and must not as evidence.
        expect(compareEvidence(
            { score: 0.93, reason: 'semantic_embedding' },
            { score: 0.88, reason: 'trigram=0.85,lev=0.90' },
        )).toBeGreaterThan(0);
    });
});
