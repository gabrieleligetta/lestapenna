/**
 * What a match `reason` is worth as evidence, in one place.
 *
 * Four matchers mint these strings — `entityIndex.localMatch`, the inline candidate loop in
 * `npc.ts`, the generic factory in `entityReconciler.ts` and `locationSimilarity` — and three
 * separate places used to decide independently which of them could be trusted:
 *
 *   npc.ts           SYNTACTIC_AUTO_MERGE_REASONS   6 entries
 *   batchReconciler  SAFE_AUTO_MERGE_REASONS        3 entries
 *   merge.service    EVIDENCE_TIER                  3 tiers
 *
 * Three answers to one question, and nothing kept them in step: `typo_dist_1` was trusted in the
 * first and unknown to the other two, `context_match` trusted in the second and unknown to the
 * first. They are strings, so a typo in any of those lists does not fail — it silently stops
 * trusting something.
 *
 * The tiers below are that judgement, once. Each caller still picks its own bar, because the
 * questions they ask are genuinely different: "may I merge with no AI at all?" is stricter than
 * "may I skip the embedding step?", which is different again from "what do I show a human first?".
 * What they no longer do is disagree about what the evidence IS.
 */

/** Strongest first. The numbers are ordering only; nothing persists them. */
export enum EvidenceTier {
    /** Not a recognised match reason (`manual_selection`, `normalized`, anything new). Ranks last. */
    UNKNOWN = 0,
    /** The two texts read alike. A reason to look, never an identity — these never auto-merge. */
    DESCRIPTION = 1,
    /** The names are close on a sliding scale: a blended score, a containment, a partial overlap. */
    NAME_FUZZY = 2,
    /** The names differ in a way that is a known, bounded accident: one letter, a prefix, a title. */
    NAME_STRONG = 3,
    /** The same name, modulo case, accents and articles. */
    EXACT = 4,
}

/**
 * Exact reasons. Reasons carrying a number (`trigram=0.81,lev=0.90`, `full_token_overlap (2/2)`)
 * are matched by prefix below, because the matchers interpolate their scores into the string.
 */
const EXACT_REASONS: Record<string, EvidenceTier> = {
    exact_match: EvidenceTier.EXACT,
    exact_normalized_match: EvidenceTier.EXACT,
    // An alias on file is not a resemblance: somebody wrote it, or a merge or a
    // confirmed reconciliation did. Left UNKNOWN it would rank last and buy an AI
    // call for a certainty already in the archive.
    registered_alias: EvidenceTier.EXACT,

    context_match: EvidenceTier.NAME_STRONG,
    first_char_typo: EvidenceTier.NAME_STRONG,
    strong_prefix_match: EvidenceTier.NAME_STRONG,
    substring_prefix_match: EvidenceTier.NAME_STRONG,

    context_fuzzy: EvidenceTier.NAME_FUZZY,
    substring_match: EvidenceTier.NAME_FUZZY,
    substring_contained_only: EvidenceTier.NAME_FUZZY,

    // Two spellings of one idea, from two matchers that never met.
    semantic_match: EvidenceTier.DESCRIPTION,
    semantic_embedding: EvidenceTier.DESCRIPTION,
    desc_mentions_query: EvidenceTier.DESCRIPTION,
    query_desc_mentions_entity: EvidenceTier.DESCRIPTION,
};

/** Prefixes, longest first so `full_token_overlap` is not read as `partial_token_overlap`'s sibling. */
const PREFIX_REASONS: Array<[string, EvidenceTier]> = [
    ['typo_dist_1', EvidenceTier.NAME_STRONG],
    ['full_token_overlap', EvidenceTier.NAME_STRONG],
    ['partial_token_overlap', EvidenceTier.NAME_FUZZY],
    ['levenshtein=', EvidenceTier.NAME_FUZZY],
    ['trigram=', EvidenceTier.NAME_FUZZY],
    // `locationSimilarity` / `placeNameSimilarity`: region and place compared apart, on a scale.
    ['same_macro', EvidenceTier.NAME_FUZZY],
    ['same_micro_exact', EvidenceTier.NAME_FUZZY],
    ['high_micro_sim=', EvidenceTier.NAME_FUZZY],
    ['combined=', EvidenceTier.NAME_FUZZY],
    ['full_path_sim=', EvidenceTier.NAME_FUZZY],
];

/** What this reason proves. Anything unrecognised is UNKNOWN, which ranks last rather than mid-table. */
export function evidenceTier(reason: string): EvidenceTier {
    const exact = EXACT_REASONS[reason];
    if (exact !== undefined) return exact;
    for (const [prefix, tier] of PREFIX_REASONS) {
        if (reason.startsWith(prefix)) return tier;
    }
    return EvidenceTier.UNKNOWN;
}

/**
 * Is this the kind of name evidence that stands on its own?
 *
 * The bar for merging without asking a model anything, and for skipping the embedding step when a
 * cheaper certainty is already in hand. Both callers used to carry their own list; over the
 * vocabulary each of them actually sees, this predicate returns exactly what those lists did.
 */
export function isStrongNameEvidence(reason: string): boolean {
    return evidenceTier(reason) >= EvidenceTier.NAME_STRONG;
}

/**
 * Strongest evidence first. Negative when `a` is the better match.
 *
 * The score only breaks ties **inside** a tier, because across tiers the numbers are not
 * comparable: a fixed 1.0 for an exact name, a trigram/Levenshtein blend in 0.5..1.0 and a cosine
 * between dossier texts in 0.72..1.0 are three different scales. Ranking by the raw number let the
 * weakest of the three win — a cosine of 0.93 between two different NPCs of one faction outranked
 * the 0.88 between "Vescovo Aldo" and "Vescovo Aldio".
 */
export function compareEvidence(
    a: { score: number; reason: string },
    b: { score: number; reason: string },
): number {
    return evidenceTier(b.reason) - evidenceTier(a.reason) || b.score - a.score;
}
