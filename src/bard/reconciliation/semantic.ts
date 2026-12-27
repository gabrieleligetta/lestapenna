/**
 * Bard Reconciliation - Shared semantic module (embedding-based)
 *
 * Catches the identities that matching on the NAME cannot see: the same entity under
 * different labels (title vs proper name, a rephrased quest title, an item
 * described with different words). Used by every per-entity reconciler.
 *
 * - LOCAL/free embedding (nomic via Ollama) of the new entity's description.
 * - Shortlist by cosine against the vectors of the existing RAG dossiers (reusing the
 *   `*_UPDATE` fragments, no recomputation). TTL cache so the DB is not re-read for every entity.
 * - The "same entity" confirmation runs on the reconcile client (Ollama remote-first → local).
 *
 * Precision rule: semantic candidates NEVER auto-merge — they always go through
 * the AI confirmation based on the DESCRIPTIONS (never on the phonetics of the name).
 */

import { getKnowledgeFragments } from '../../db';
import { getReconcileClient } from '../config';
import { campaignEmbeddingModel } from '../ai/embeddings';
import { cosineSimilarity } from '../helpers';
import { decodeFragmentVector } from '../rag/search';
import { generateText, type ProviderRoute, type TokenLogprobs } from '../llm/generate';
import { embedText } from '../llm/embeddings';
import { scopeForCampaign } from '../ai/scope';
import { OFFICIAL_HEADER_RE } from '../rag/cardHeaders';

export const SEMANTIC_THRESHOLD = 0.72; // recall-friendly shortlist; precision comes from the AI confirmation
export const SEMANTIC_TOP_K = 3;
const VEC_CACHE_TTL = 60_000;

export interface EntityVector { key: string; vector: Float32Array; }
export interface SemanticHit { key: string; similarity: number; }

const _vecCache = new Map<string, { ts: number; vectors: EntityVector[] }>();

/**
 * Extracts the entity's name/key from the header of a RAG card, e.g.:
 *   "[[OFFICIAL RECORD: Vescovo]]"                  → "Vescovo"
 *   "[[OFFICIAL QUEST RECORD: La piaga]]"           → "La piaga"
 *   "[[OFFICIAL PLACE RECORD: Caelum - Porte]]"     → "Caelum - Porte"
 */
export function parseSchedaName(content: string | null | undefined): string | null {
    if (!content) return null;
    const m = content.match(OFFICIAL_HEADER_RE);
    return m ? m[1].trim() : null;
}

/**
 * Loads (with a TTL cache) the vectors of the RAG fragments of a given type
 * (e.g. 'DOSSIER_UPDATE', 'QUEST_UPDATE'), mapping each fragment to an entity
 * KEY through `extractKey`. It reuses the already stored embeddings: no recomputation.
 */
export function getEntityVectors(
    campaignId: number,
    fragmentType: string,
    extractKey: (fragment: any) => string | null
): EntityVector[] {
    const cacheKey = `${campaignId}:${fragmentType}`;
    const cached = _vecCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < VEC_CACHE_TTL) return cached.vectors;

    const fragments = getKnowledgeFragments(campaignId, campaignEmbeddingModel(campaignId))
        .filter((f: any) => f.card_kind === fragmentType);

    const vectors: EntityVector[] = [];
    const seen = new Set<string>();
    let noVector = 0;
    let malformed = 0;
    let lastDecodeError = '';
    for (const f of fragments as any[]) {
        try {
            const key = extractKey(f);
            if (!key) continue;
            const lower = key.toLowerCase();
            if (seen.has(lower)) continue; // one vector per entity (the latest official dossier)
            // The same decoder the search path uses: this was the last place
            // reading the vectors out of the JSON twin by hand.
            const vector = decodeFragmentVector(f);
            if (vector && vector.length > 0) {
                vectors.push({ key, vector });
                seen.add(lower);
            } else {
                noVector++;
            }
        } catch (error) {
            malformed++;
            lastDecodeError = (error as Error).message;
        }
    }

    // An entity whose dossier vector is unreadable cannot be matched semantically,
    // so reconciliation quietly stops seeing it as a duplicate candidate and a
    // second copy of it gets created instead. Say it rather than let it happen.
    if (noVector > 0 || malformed > 0) {
        console.warn(
            `[Reconcile] ⚠️ ENTITY_VECTORS_SKIPPED cache=${cacheKey} usable=${vectors.length} ` +
            `noVector=${noVector} malformed=${malformed}` +
            (lastDecodeError ? ` lastError=${lastDecodeError}` : '')
        );
    }

    _vecCache.set(cacheKey, { ts: Date.now(), vectors });
    return vectors;
}

/** Invalidates the vector cache (e.g. after a merge that rewrites the dossiers). */
export function invalidateEntityVectors(campaignId?: number): void {
    if (campaignId == null) { _vecCache.clear(); return; }
    for (const k of Array.from(_vecCache.keys())) {
        if (k.startsWith(`${campaignId}:`)) _vecCache.delete(k);
    }
}

/**
 * Embeds a text with the campaign's model. Fault-tolerant → null.
 *
 * It has to use the **same model** as the already stored vectors, or the cosine
 * would compare different spaces and produce meaningless similarities: hence the
 * mandatory `campaignId` instead of the ambient scope.
 */
export async function embedTextForCampaign(text: string, campaignId: number): Promise<number[] | null> {
    try {
        return await embedText(text, scopeForCampaign(campaignId), 'query');
    } catch (e) {
        console.warn(`[Reconcile] ⚠️ Embedding semantico non disponibile: ${(e as Error).message}`);
        return null;
    }
}

/**
 * Generic semantic shortlist: embeds `queryText` and compares it (cosine) with the vectors
 * of the existing dossiers of the given type. Returns the keys above threshold, sorted.
 * Fault-tolerant: if the embedding does not answer or there are no vectors, it returns [].
 */
export async function semanticShortlist(
    campaignId: number,
    queryText: string,
    fragmentType: string,
    extractKey: (fragment: any) => string | null,
    opts: { threshold?: number; topK?: number } = {}
): Promise<SemanticHit[]> {
    const threshold = opts.threshold ?? SEMANTIC_THRESHOLD;
    const topK = opts.topK ?? SEMANTIC_TOP_K;

    const vectors = getEntityVectors(campaignId, fragmentType, extractKey);
    if (vectors.length === 0) return [];

    const queryVector = await embedTextForCampaign(queryText, campaignId);
    if (!queryVector) return [];

    const hits: SemanticHit[] = [];
    for (const v of vectors) {
        const sim = cosineSimilarity(queryVector, v.vector);
        if (sim >= threshold) hits.push({ key: v.key, similarity: sim });
    }
    hits.sort((a, b) => b.similarity - a.similarity);
    return hits.slice(0, topK);
}

/**
 * Reads a YES/NO verdict out of a free-text answer, strictly.
 *
 * A substring search cannot be used here, and the reason is not hypothetical: `"EYES".includes("YES")`
 * is true, and `"SI"` sits inside `SIMILE`, `DECISIONE`, `POSSIBILE`. A model answering
 * *"NO, the eyes are a different colour, these are not the same NPC"* would be read as YES — and a
 * YES here deletes an entity, repoints its history and unifies its RAG cards. There is no undo.
 *
 * So: word boundaries only, and the LAST verdict in the text wins, because a model that reasons
 * aloud states its conclusion at the end. No verdict at all means NO — refusing to merge is
 * recoverable, merging is not.
 *
 * Accents are stripped before matching because `\b` in JavaScript is defined over `[A-Za-z0-9_]`:
 * `Ì` is not a word character, so `\bSÌ\b` can never match anything at all.
 */
export function parseYesNo(answer: string): boolean {
    const normalized = answer.toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    const verdicts = normalized.match(/\b(YES|NO|SI)\b/g);
    if (!verdicts) return false;
    return verdicts[verdicts.length - 1] !== 'NO';
}

/**
 * Below this, a YES is worth a human's eye before anything irreversible happens.
 *
 * This constant was born at 0.9 to catch one pair: Cassandra / Dama Pallida, the same person alive
 * and after her death, which the chronicle keeps as two rows on purpose and which the prompts —
 * asking about identity, not about merging — answered YES at 0.771. `MERGE_NOT_IDENTITY` now says
 * so in the prompt itself, and the same bench re-run on 2026-09-21 has that pair answering **NO at
 * 0.239**. The case is handled where it arises, so the threshold no longer has to catch it.
 *
 * What the re-run leaves behind, over the same 384 real pairs:
 *
 *   0.847 .. 0.993   6 real duplicates, all still merged
 *           0.239    Cassandra / Dama Pallida, now refused
 *   <=      0.086    377 genuinely distinct pairs, not one above 0.1
 *
 * So 0.8: under the lowest correct merge observed, with a little headroom, and far above anything
 * the model refuses. At 0.9 it would have cried wolf over a correct merge. It is a guard against a
 * hesitancy nobody has predicted yet, not a discriminator — the discriminating is done by the
 * prompt now. It only logs.
 */
const LOW_CONFIDENCE = 0.8;

/** Tokens that mean yes and no once case and accents are gone. `parseYesNo` accepts the same three words. */
const YES_TOKENS = new Set(['YES', 'SI']);
const NO_TOKENS = new Set(['NO']);

/**
 * P(yes) read off the model's own distribution, instead of a number it writes about itself.
 *
 * Measured on the table PC (Ollama 0.34.2, Qwen3.8-27B IQ3_S, `think: false`, ~350ms warm) on
 * 2026-09-21: an obvious duplicate reads 0.975, two unrelated entities 0.000, and
 * "Vescovo Aldo" vs "Vescovo Aldio" — the pair this whole module exists for — reads **0.354**.
 * That third case is the point: it returns the verdict NO like any other, and only the
 * distribution says it was very nearly a coin toss and belongs in front of a human.
 *
 * The LAST position holding a verdict token wins, the same rule `parseYesNo` applies to prose,
 * so this keeps working if deliberation is ever turned back on and the answer stops being the
 * first token. Returns null when no position offers both readings — an unmeasurable answer must
 * look like no answer, never like certainty.
 */
export function confidenceFromLogprobs(logprobs: TokenLogprobs[] | undefined): number | null {
    if (!logprobs?.length) return null;
    for (let i = logprobs.length - 1; i >= 0; i--) {
        let yes = 0;
        let no = 0;
        for (const alt of logprobs[i].top) {
            const token = alt.token.trim().toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
            if (YES_TOKENS.has(token)) yes += Math.exp(alt.logprob);
            else if (NO_TOKENS.has(token)) no += Math.exp(alt.logprob);
        }
        // Both readings must be on the table, or the "probability" is just the one word the model
        // happened to emit — which is the boolean we already have, dressed up as a number.
        if (yes > 0 && no > 0) return yes / (yes + no);
    }
    return null;
}

/**
 * The table's own PC: one forward pass, verdict read off the distribution.
 *
 * Deliberation is deliberately off. With `think` enabled the answer arrives after a reasoning
 * block and the verdict token is buried inside it; with it off the answer IS the first token, the
 * call costs two tokens and ~350ms warm, and the alternatives at that position are exactly the
 * quantity we want. That is a real trade — this path no longer reasons before answering — and it
 * is why it is confined to the transport that can actually pay us back with a measured number.
 *
 * The verdict itself still comes from `parseYesNo` on the emitted text, not from the probabilities:
 * at temperature 0 the sampled token is the argmax anyway, and keeping one parser means this path
 * cannot disagree with the other about what counts as consent.
 */
async function confirmByLogprobs(route: ProviderRoute, prompt: string) {
    const ai = await generateText({
        route,
        label: 'reconcile',
        system: 'Answer with exactly one word: YES or NO.',
        prompt,
        temperature: 0,
        reasoningEffort: 'low', // `think: false` on the Ollama transport
        maxTokensNative: 4,
        logprobs: 8,
    });
    return {
        same: parseYesNo(ai.content),
        // Null when the transport returned nothing readable — Ollama Cloud answers `null` here.
        confidence: confidenceFromLogprobs(ai.logprobs),
        detail: `${ai.provider}/${ai.model} logprobs`,
    };
}

/**
 * Every other provider: the verdict, and no confidence at all.
 *
 * Asking the model to state its own confidence was tried and measured against the production
 * route on 2026-09-21 — `gemini-3-flash-preview`, the real prompts, 16 real pairs out of the
 * production snapshot. All 16 verdicts were right, and the confidence emitted exactly **two**
 * values across all of them, 0.9 and 1. The 0.9 landed once on a true duplicate and once on a
 * true non-duplicate, so it did not even mark the hard cases. A saturated field that looks like a
 * measurement is worse than no field: it invites a threshold nobody can honestly set.
 *
 * Its removal also settles an instruction conflict — a system message demanding JSON sat on top
 * of caller prompts that all end with `Answer ONLY: YES or NO` — and gives back the ~9 output
 * tokens per confirmation that the JSON envelope was costing the table's own key.
 */
async function confirmByVerdict(route: ProviderRoute, prompt: string) {
    const ai = await generateText({
        route,
        label: 'reconcile',
        system: 'Answer only YES or NO.',
        prompt,
        // No maxTokens cap: 10 tokens left no room for the answer once 'medium' thinking
        // took its share. The prompt already asks for a one-word verdict.
        temperature: 0,
        reasoningEffort: 'medium',
    });
    return { same: parseYesNo(ai.content), confidence: null, detail: `${ai.provider}/${ai.model}` };
}

/**
 * "Same entity" confirmation via the reconcile client (route per phase and per table).
 *
 * On the table's own Ollama the confidence is read off the token distribution and is a real
 * probability. Everywhere else there is no confidence, because no other provider we support
 * returns logprobs and asking the model for one produced a saturated field — both verified live
 * on 2026-09-21, see `LlmResult.logprobs` and `confirmByVerdict`.
 *
 * Where it exists the confidence is only *logged*. The merge decision is unchanged — the verdict
 * alone still decides — because a threshold tuned on nothing is a way of deleting entities with
 * extra steps. A consumer comes after the distribution has been read off real runs, not before.
 *
 * The prompt is built by the caller (specific per type) and asks a YES/NO question.
 */
export async function aiConfirmSameEntity(prompt: string, logLabel = 'Reconcile'): Promise<boolean> {
    try {
        const route = await getReconcileClient();
        const { same, confidence, detail } = route.provider === 'ollama'
            ? await confirmByLogprobs(route, prompt)
            : await confirmByVerdict(route, prompt);
        // Only a real number can be low: an absent confidence must not make every merge on the
        // cloud providers shout, which is what warning on `null` would do.
        if (same && confidence !== null && confidence < LOW_CONFIDENCE) {
            console.warn(`[${logLabel}] ⚠️ Low-confidence merge (${confidence.toFixed(3)}) via ${detail}`);
        } else {
            console.log(`[${logLabel}] verdict=${same ? 'YES' : 'NO'} confidence=${confidence?.toFixed(3) ?? 'n/a'} via ${detail}`);
        }
        return same;
    } catch (e) {
        console.error(`[${logLabel}] ❌ Errore AI semantic confirm:`, e);
        return false;
    }
}
