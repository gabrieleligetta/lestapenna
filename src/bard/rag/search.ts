/**
 * Bard RAG Search - Search and retrieval functions
 */

import {
    getKnowledgeFragments,
    getFragmentsBySessionId,
    getLatestSessionId,
    knowledgeRepository,
    aiUsageRepository,
    listNpcs,
    createEntityRef,
    filterEntityRefsByType,
    parseEntityRefs,
    getCampaignLocationById,
    getCampaignById,
    findNpcDossierByName,
    getExplicitSessionNumber,
    entityProfileRepository,
    renderPersonality,
    getCampaignCharacters,
    listAtlasEntries,
    listArtifacts,
} from '../../db';
import type { EntityProfileEntry } from '../../db/types';
import {
    getChatClient
} from '../config';
import { dot } from '../helpers';
import { generateJson, generateText } from '../llm/generate';
import { embedText } from '../llm/embeddings';
import { isRetryableNetworkError, transientBackoffMs, transientRetryBudget } from '../llm/retry';
import { scopeForCampaign } from '../ai/scope';
import { campaignEmbeddingModel } from '../ai/embeddings';
import { resolvePricingFor, costUsdFor } from '../../services/pricingSource';
import type { AIProvider } from '../../config';
import type { AiScope } from '../ai/types';
import type { AiUsageLogInput } from '../../db/repositories/AiUsageRepository';
import { RAG_QUERY_GENERATION_PROMPT, BARD_AGENTIC_PROMPT, BARD_VOICE_PROMPT } from '../prompts';
import { aiOutputDirective, getCampaignLocale, t } from '../../i18n';
import {
    agentCheckpointFromError,
    agentUsageFromError,
    runAgent,
    type AgentCheckpoint,
    type AgentUsage,
} from '../agent/runtime';
import { createBardoTools } from '../agent/tools';
import { ASK_OUTPUT_SCHEMA } from '../agent/outputSchemas';
import {
    buildEuroCostSnapshot,
    getUsdEurRate,
    type UsdEurRate,
} from '../../services/aiCostTransparency';

/**
 * Decides whether the voiced retelling is safe to show, or whether the plain
 * answer should be kept instead.
 *
 * The prompt tells the voice pass not to invent and not to drop anything. That is
 * an instruction, and this project does not settle for instructions on this point:
 * the appearance analyst discards unevidenced traits in `normalizeAppearanceOutput`
 * rather than asking the model nicely, and the same shape applies here. The check
 * is on the caller's side, and its verdict is a silent fallback to text that was
 * already correct — a dull answer is a bad outcome, a fabricated one is a broken
 * promise.
 *
 * Two ways the retelling is rejected:
 * - a number that appears in neither the answer nor the material the pass was
 *   given (ages, heights, counts, dates — the detail most often invented, and the
 *   one a reader is most likely to believe);
 * - a retelling substantially shorter than the answer, which is how "retell this"
 *   quietly turns into "summarise this" and drops half the traits that were asked for.
 *
 * ponytail: digits only. Names go unchecked because a case-sensitive test trips
 * over every sentence-initial word and a dictionary one needs a dictionary; if
 * invented proper nouns ever show up in practice, that is the next check to add.
 */
export function keepVoicedAnswer(original: string, voiced: string, evidence: string): string {
    const candidate = voiced.trim();
    if (!candidate) return original;

    // Retelling should run longer than listing, never much shorter.
    if (candidate.length < original.trim().length * 0.6) return original;

    const attested = new Set((`${original} ${evidence}`.match(/\d+/g) || []));
    const invented = (candidate.match(/\d+/g) || []).filter(n => !attested.has(n));
    if (invented.length > 0) {
        console.warn(`[AskBard] ⚠️ voice pass discarded: unattested numbers ${invented.join(', ')}`);
        return original;
    }

    return candidate;
}

/**
 * Builds the cost row for an askBard LLM/agent call, so the cost of EVERY $ask
 * exchange is tracked in `ai_usage_log` right away (not only at the end of a
 * recording session, where `Monitor` normally does not run — $ask goes through
 * no admission gate). Local providers (ollama) have no monetary cost: no row
 * for them.
 */
function buildAskCostEntry(
    phase: string,
    provider: string,
    model: string,
    usage: { input: number; output: number; cached?: number },
    scope?: AiScope
): AiUsageLogInput | null {
    const isBilledProvider = provider === 'openai' || provider === 'gemini' || provider === 'anthropic';
    if (!isBilledProvider) return null;

    // Through the pricing layer, not straight at the table committed in
    // monitor/costs.ts: that table knows nothing of a model released after it was
    // last edited, and answered 0 — «free» — for spend that was real. The layer
    // asks the nightly catalogue first and, given a scope, honours a rate the
    // table itself declared.
    const resolved = resolvePricingFor(provider as AIProvider, model, scope);
    const costUSD = costUsdFor(resolved, usage);

    return {
        phase,
        provider,
        model,
        inputTokens: usage.input,
        outputTokens: usage.output,
        cachedInputTokens: usage.cached,
        inputPricePerMillion: resolved.pricing?.input,
        outputPricePerMillion: resolved.pricing?.output,
        cachedInputPricePerMillion: resolved.pricing?.cachedInput,
        // The column is NOT NULL, so an unknown rate still writes 0 — and
        // `pricingSource` is the only thing that then distinguishes it from free.
        costUSD: costUSD ?? 0,
        pricingSource: resolved.source,
    };
}

// ─── PER-CAMPAIGN VECTOR CACHE ───────────────────────────────────────────────
// Decoding the vectors of ALL the fragments was the dominant cost of every
// search — and askBard fires N searches in parallel. The decoded vectors
// (Float32Array) are cached per campaign and invalidated by the repository's
// version counter; the TTL is only a backstop for the raw mutations that do
// not go through the repository.
const VECTOR_CACHE_TTL_MS = 5 * 60_000;

// ─── HYBRID RANKING ──────────────────────────────────────────────────────────
// The constant from the paper that introduced Reciprocal Rank Fusion, and the
// depth of the lexical list fed into it: 50 is well past the handful a search
// returns, so a fragment BM25 ranks tenth still gets its say.
const RRF_K = 60;
const BM25_CANDIDATES = 50;

/**
 * The lexical ranking, or nothing at all.
 *
 * A search must not fail because the word index is missing or a question is all
 * stopwords: the vector ranking on its own is the behaviour this whole file had
 * until now, so degrading to it is a worse answer, never a broken one. A real
 * failure of the vector side still reaches the caller as `KnowledgeSearchError`.
 */
function lexicalMatches(query: string): Array<{ id: number }> {
    try {
        return knowledgeRepository.searchFragmentIdsByText(query, BM25_CANDIDATES);
    } catch (error) {
        console.warn('[RAG] ⚠️ lexical search unavailable, falling back to vector only:', error);
        return [];
    }
}

interface CachedFragment {
    id: number;
    session_id: string | null;
    card_kind: string | null;
    content: string;
    macro_location: string | null;
    micro_location: string | null;
    associated_npcs: string | null;
    associated_entity_ids: string | null;
    vector: Float32Array;
}

const _fragmentCache = new Map<number, { version: number; ts: number; fragments: CachedFragment[] }>();

function getCampaignVectors(campaignId: number): CachedFragment[] {
    const version = knowledgeRepository.getKnowledgeVersion();
    const cached = _fragmentCache.get(campaignId);
    if (cached && cached.version === version && Date.now() - cached.ts < VECTOR_CACHE_TTL_MS) {
        return cached.fragments;
    }

    // The campaign's model, not a fixed one: filtering on the wrong model
    // would return zero fragments and an apparently empty RAG.
    const model = campaignEmbeddingModel(campaignId);
    const rows = getKnowledgeFragments(campaignId, model); // ORDER BY id = ordine chunk
    const fragments: CachedFragment[] = [];
    // A fragment that drops out here is a fragment the table can no longer find
    // by asking, and nothing downstream can tell an empty answer from a missing
    // one. Counted by reason and reported once per cache rebuild.
    let noVector = 0;
    let malformed = 0;
    let lastDecodeError = '';
    for (const f of rows) {
        try {
            const vector = decodeFragmentVector(f);
            if (!vector) { noVector++; continue; }
            fragments.push({
                id: (f as any).id,
                session_id: f.session_id,
                card_kind: f.card_kind ?? null,
                content: f.content,
                macro_location: f.macro_location ?? null,
                micro_location: f.micro_location ?? null,
                associated_npcs: f.associated_npcs ?? null,
                associated_entity_ids: (f as any).associated_entity_ids,
                vector: normalizeInPlace(vector)
            });
        } catch (error) {
            malformed++;
            lastDecodeError = (error as Error).message;
        }
    }

    if (noVector > 0 || malformed > 0) {
        console.warn(
            `[RAG] ⚠️ RAG_FRAGMENTS_SKIPPED campaign=${campaignId} model=${model} ` +
            `usable=${fragments.length}/${rows.length} noVector=${noVector} malformed=${malformed}` +
            (lastDecodeError ? ` lastError=${lastDecodeError}` : '')
        );
    }

    _fragmentCache.set(campaignId, { version, ts: Date.now(), fragments });
    return fragments;
}

/**
 * Decodes a fragment's vector from the BLOB, which is the only copy there is.
 *
 * It used to fall back to `embedding_json`, the same numbers written out as
 * text, for the rows that had not been converted yet. The conversion finished
 * and the column is gone: it was 64 KB a row against the BLOB's 12, half the
 * database, for a fallback that could not have rebuilt anything the BLOB had
 * lost. A vector that fails to decode is recomputed from its content by
 * `npm run reindex_embeddings`, which is a real recovery rather than a copy.
 *
 * ⚠️ better-sqlite3's Buffer lives in a pool with an arbitrary byteOffset
 * (not guaranteed to be 4-aligned): a copy is ALWAYS needed, never a view.
 */
export function decodeFragmentVector(f: { embedding?: Buffer | null }): Float32Array | null {
    const blob = f.embedding;
    if (!blob || blob.length === 0 || blob.length % 4 !== 0) return null;
    const copy = Uint8Array.prototype.slice.call(blob) as Uint8Array;
    return new Float32Array(copy.buffer, 0, copy.length / 4);
}

/**
 * Makes the vector unit-length, so scoring can be a plain dot product.
 *
 * Done once when the cache is filled, never inside `decodeFragmentVector`: that
 * one is a faithful roundtrip of what is on disk, and other callers rely on it
 * being exactly that. In practice this changes nothing — every model in use
 * returns normalised vectors — and that is why it is here: it turns «they happen
 * to be normalised» into something the scoring path may rely on, including for a
 * model that one day is not, or for truncated Matryoshka vectors, which are not.
 */
function normalizeInPlace(vector: Float32Array): Float32Array {
    let sum = 0;
    for (const value of vector) sum += value * value;
    const norm = Math.sqrt(sum);
    if (norm === 0 || Math.abs(norm - 1) < 1e-4) return vector;
    for (let i = 0; i < vector.length; i++) vector[i] /= norm;
    return vector;
}

/** The card kinds labelled as always-current records (`card_kind`; they belong to no session). */
const ALWAYS_CURRENT_CARD_KINDS = new Set(['DOSSIER_UPDATE', 'ATLAS_UPDATE', 'INVENTORY_UPDATE']);

// A light cache to avoid one query per fragment when several fragments share
// the same real session (common, given the expansion to adjacent chunks).
const _sessionNumberCache = new Map<string, number | null>();
function lookupSessionNumber(sessionId: string): number | null {
    if (!_sessionNumberCache.has(sessionId)) {
        _sessionNumberCache.set(sessionId, getExplicitSessionNumber(sessionId));
    }
    return _sessionNumberCache.get(sessionId)!;
}

/**
 * Prefixes the content with a provenance/recency label, so the LLM can tell
 * which fragment is more recent (or is an always up-to-date snapshot) when two
 * fragments about the same entity contradict each other — e.g. an NPC described
 * as an ally in an old session and as a traitor in a more recent one, or in its
 * official card.
 */
function labelFragment(f: { session_id: string | null; card_kind?: string | null; content: string }): string {
    if (f.card_kind && ALWAYS_CURRENT_CARD_KINDS.has(f.card_kind)) {
        return `[ALWAYS-CURRENT OFFICIAL RECORD — takes priority over any past session]\n${f.content}`;
    }
    if (!f.session_id) return f.content;

    const sessionNumber = lookupSessionNumber(f.session_id);
    if (sessionNumber !== null) {
        return `[Session #${sessionNumber}]\n${f.content}`;
    }

    return f.content;
}

/**
 * The campaign's memory could not be searched.
 *
 * Distinct from an empty result, and that distinction is the whole reason this
 * class exists. A caller that receives `[]` learns «the campaign remembers nothing
 * about this»; a caller that receives this learns «we could not ask». They lead to
 * opposite decisions, and for a long time both arrived as `[]`.
 */
export class KnowledgeSearchError extends Error {
    readonly code = 'RAG_SEARCH_FAILED';

    constructor(readonly cause: unknown) {
        super(`The campaign's memory could not be searched: ${(cause as Error)?.message ?? String(cause)}`);
        this.name = 'KnowledgeSearchError';
    }
}

/**
 * Searches the knowledge base (RAG).
 *
 * **A failure is raised, never returned as emptiness.** It used to be swallowed
 * here — every error caught, `[]` returned — and production showed what that costs:
 * a 429 on the embedding model's per-minute quota reached the scene agent as «the
 * campaign's memory holds nothing about the Dama Pallida». The agent wrote
 * `found: false` with thirty-eight fields listed as unrecorded, that brief was
 * cached in the job's params, and a rate limit lasting one minute became a
 * permanently wrong answer for that scene — drawn, and paid for.
 *
 * `embedText` rethrows on purpose, leaving the tolerance to its callers. This is
 * that decision, made again: ride out what heals on its own, and say so when it
 * does not.
 */
export async function searchKnowledge(campaignId: number, query: string, limit: number = 5): Promise<string[]> {
    try {
        // The question is embedded with the SAME model as the fragments, or the
        // cosine would compare different spaces and the scores would mean
        // nothing — with nothing flagging it.
        const queryVector = await embedWithRetry(query, campaignId);

        // allFragments stays the COMPLETE array in chunk order: it is needed for the
        // expansion to the real neighbours. The NPC filter only produces the candidate list to score.
        const allFragments = getCampaignVectors(campaignId);
        if (allFragments.length === 0) return [];
        let fragments = allFragments;

        const allNpcs = listNpcs(campaignId);
        const mentionedEntityRefs: string[] = [];

        const queryLower = query.toLowerCase();
        for (const npc of allNpcs) {
            const npcLower = npc.name.toLowerCase();
            // Full name match
            if (queryLower.includes(npcLower)) {
                mentionedEntityRefs.push(createEntityRef('npc', npc.id));
                continue;
            }
            // Partial match: any significant word (4+ chars) of the NPC name appears in the query
            const npcWords = npcLower.split(/\s+/).filter(w => w.length >= 4);
            if (npcWords.some(word => queryLower.includes(word))) {
                mentionedEntityRefs.push(createEntityRef('npc', npc.id));
                continue;
            }
            if (npc.aliases) {
                const aliases = npc.aliases.split(',').map(a => a.trim().toLowerCase());
                if (aliases.some(alias => queryLower.includes(alias))) {
                    mentionedEntityRefs.push(createEntityRef('npc', npc.id));
                }
            }
        }

        if (mentionedEntityRefs.length > 0) {
            const mentionedNpcIds = filterEntityRefsByType(
                parseEntityRefs(mentionedEntityRefs.join(',')),
                'npc'
            );

            const filteredFragments = fragments.filter(f => {
                if (f.associated_entity_ids) {
                    const fragmentRefs = parseEntityRefs(f.associated_entity_ids);
                    const fragmentNpcIds = filterEntityRefsByType(fragmentRefs, 'npc');
                    if (mentionedNpcIds.some(qId => fragmentNpcIds.includes(qId))) return true;
                }
                if (f.associated_npcs) {
                    let parsedNpcs: string[];
                    try {
                        parsedNpcs = JSON.parse(f.associated_npcs).map((n: string) => n.toLowerCase());
                    } catch {
                        parsedNpcs = f.associated_npcs.split(',').map(n => n.toLowerCase().trim());
                    }
                    const mentionedNpcs = allNpcs.filter(npc => mentionedNpcIds.includes(npc.id));
                    return mentionedNpcs.some(mn => parsedNpcs.includes(mn.name.toLowerCase()));
                }
                return false;
            });

            if (filteredFragments.length > 0) {
                fragments = filteredFragments;
            }
        }

        const currentLocation = getCampaignLocationById(campaignId);
        const currentMacro = currentLocation?.macro || "";
        const currentMicro = currentLocation?.micro || "";

        // The semantic ranking. The location bonuses stay inside it: they say
        // «what is here, now», which is a statement about meaning, not about words.
        const queryUnit = normalizeInPlace(Float32Array.from(queryVector));
        const byVector = fragments
            .map((f) => {
                let score = dot(queryUnit, f.vector);
                if (currentMacro && f.macro_location === currentMacro) score += 0.05;
                if (currentMicro && f.micro_location === currentMicro) score += 0.10;
                return { fragment: f, score };
            })
            .sort((a, b) => b.score - a.score);

        // Reciprocal Rank Fusion of the two rankings.
        //
        // A cosine and a BM25 score cannot be added: one lives in [0..1], the
        // other is unbounded and negative, and any constant chosen to bridge them
        // is the hand-written bonus this replaces. What is fused is the POSITION
        // in each list, where k = 60 (from the paper that introduced it) is what
        // keeps first place in one list from burying the top three of the other.
        const scored = new Map<number, number>();
        const rank = (id: number, position: number) =>
            scored.set(id, (scored.get(id) ?? 0) + 1 / (RRF_K + position));
        byVector.forEach(({ fragment }, position) => rank(fragment.id, position));

        // Only the fragments that survived the NPC filter can be ranked: BM25 knows
        // nothing about campaigns, and a hit from another table's campaign has no
        // vector here to fuse with.
        const eligible = new Set(fragments.map(f => f.id));
        lexicalMatches(query)
            .filter(row => eligible.has(row.id))
            .forEach((row, position) => rank(row.id, position));

        // Expansion to the REAL ADJACENT chunks: the indexes are on allFragments
        // (ordered by id = the chunks' insertion order), not on the filtered
        // array — the neighbour of a filtered result is its true neighbour.
        const indexById = new Map(allFragments.map((f, i) => [f.id, i]));
        const fragmentById = new Map(fragments.map(f => [f.id, f]));
        const topK = Array.from(scored.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([id]) => ({ fragment: fragmentById.get(id)! }));
        const finalIndices = new Set<number>();

        topK.forEach(({ fragment }) => {
            const idx = indexById.get(fragment.id)!;
            finalIndices.add(idx);
            const prev = allFragments[idx - 1];
            // Neighbouring chunks of the same session; a card has no session and no neighbours.
            if (fragment.session_id && prev?.session_id === fragment.session_id) finalIndices.add(idx - 1);
            const next = allFragments[idx + 1];
            if (fragment.session_id && next?.session_id === fragment.session_id) finalIndices.add(idx + 1);
        });

        const finalFragments = Array.from(finalIndices)
            .sort((a, b) => a - b)
            .map(idx => labelFragment(allFragments[idx]));

        return finalFragments;

    } catch (e) {
        console.error("[RAG] ❌ Errore ricerca:", e);
        throw new KnowledgeSearchError(e);
    }
}

/**
 * The query's vector, waiting out a provider that is merely busy.
 *
 * The same budget and ladder every other call in this project uses, for the same
 * reason: a per-minute embedding quota is the definition of an error that heals on
 * its own, and one retry three seconds later is the difference between an answer
 * and a scene drawn from nothing.
 */
async function embedWithRetry(query: string, campaignId: number): Promise<number[]> {
    const budget = transientRetryBudget();
    let last: unknown;

    for (let attempt = 1; attempt <= budget; attempt++) {
        try {
            return await embedText(query, scopeForCampaign(campaignId), 'query');
        } catch (error) {
            last = error;
            if (!isRetryableNetworkError(error)) throw error;
            // Nothing follows the last attempt, so sleeping after it only delays
            // the failure — the same shape as the twin in geminiNativeGenerate.
            if (attempt === budget) break;
            await new Promise(resolve => setTimeout(resolve, transientBackoffMs(attempt, error)));
        }
    }
    throw last;
}

export interface SearchQueriesResult {
    queries: string[];
    /** true when the question asks for a recap of the whole last session (see askBard). */
    wantsLastSessionRecap: boolean;
    /** Cost of this call, null when it failed or the provider is local. */
    costEntry: AiUsageLogInput | null;
    /** False only when the provider never answered and the question is the fallback query. */
    answered: boolean;
}

/** The paid first stage of an ask exchange, small enough to keep in ai_job.params_json. */
export type AskSearchPlan = Pick<SearchQueriesResult, 'queries' | 'wantsLastSessionRecap'>;

export interface AskBardOptions {
    /** A query-generation stage bought by an earlier durable attempt. */
    searchPlan?: AskSearchPlan | null;
    /** Persist the plan before the answer stage is allowed to start. */
    onSearchPlan?: (plan: AskSearchPlan) => void | Promise<void>;
    /** Provider-native conversation bought by an earlier durable attempt. */
    agentCheckpoint?: AgentCheckpoint | null;
    /** Persist every paid native turn before the next one starts. */
    onAgentCheckpoint?: (checkpoint: AgentCheckpoint) => void | Promise<void>;
    /** One ledger id for every attempt of the same queued exchange. */
    usageRunId?: string;
}

function partialAgentUsage(error: unknown): AgentUsage | null {
    return agentUsageFromError(error);
}

/**
 * Generates search queries for the RAG agent
 */
export async function generateSearchQueries(campaignId: number, userQuestion: string, history: any[]): Promise<SearchQueriesResult> {
    const recentHistory = history.slice(-3).map(m => `${m.role}: ${m.content}`).join('\n');

    const prompt = RAG_QUERY_GENERATION_PROMPT(recentHistory, userQuestion);

    try {
        const ai = await generateJson({
            route: await getChatClient(),
            label: 'chat',
            system: 'Generate search queries for a D&D campaign RAG archive. Answer ONLY with JSON.',
            prompt
        });

        const costEntry = buildAskCostEntry('ask_query_generation', ai.provider, ai.model, ai.usage, scopeForCampaign(campaignId));
        const parsed: any = ai.parsed || {};
        // Handles both a plain array ["q1","q2"] (legacy format) and a structured object
        if (Array.isArray(parsed)) return { queries: parsed, wantsLastSessionRecap: false, costEntry, answered: true };
        return {
            queries: Array.isArray(parsed.queries) ? parsed.queries : [],
            wantsLastSessionRecap: parsed.wantsLastSessionRecap === true,
            costEntry,
            answered: true,
        };
    } catch (e) {
        console.warn('[AskBard] ⚠️ Generazione query fallita, uso la domanda diretta:', (e as Error).message);
        return { queries: [userQuestion], wantsLastSessionRecap: false, costEntry: null, answered: false };
    }
}

/**
 * Ask Bard (Agentic RAG)
 */
export interface AskBardResult {
    answer: string;
    /**
     * Whether the whole answer is held in the campaign's records.
     *
     * Reported rather than inferred: it is the model's own declaration, and the
     * only reason it can make one is that the output schema has a field for it.
     * Null when the exchange failed before an answer existed.
     */
    grounded: boolean | null;
    /**
     * What the question asked for and the records do not contain.
     *
     * The useful half of a refusal — «the appearance is not recorded» tells the
     * table what to write down, where a bare "I don't know" tells them nothing.
     */
    missing: string[];
    /** Real cost ($) of THIS exchange. $ask goes through no admission gate:
     *  it is persisted to ai_usage_log immediately (session_id "ASK"), not
     *  only at the end of a recording session like the rest of the bot. */
    costUsd: number;
    costEur: number | null;
    /** False when the answer provider failed and the returned text is only a fallback. */
    succeeded: boolean;
    /** At least one paid-cloud response was received during this attempt. */
    spent: boolean;
    /**
     * False when a later agent turn failed after an earlier one already
     * answered. There is no durable chat checkpoint for that turn, so replaying
     * it would buy it again.
     */
    retrySafe: boolean;
    /** Last exact native state, ready for the next durable attempt. */
    agentCheckpoint?: AgentCheckpoint;
    /**
     * Who actually answered, for the caller that has to label the message.
     *
     * It used to be resolved a second time by the caller, and two resolutions of
     * the same thing can disagree: a table that changed its chat model *during*
     * an exchange had the answer produced by the new model and labelled with the
     * old one, because the label was read once at the start of the run while
     * `getChatClient()` is consulted again at every paid call. Null when the
     * exchange failed before a route existed — then the caller's own guess is
     * all there is.
     */
    answeredBy: { provider: string; model: string } | null;
    /**
     * What went wrong, when something did.
     *
     * The fallback text stays the answer — Discord prints it and always has —
     * but a caller that queues the exchange has to know *why* it failed: a
     * provider that was not there is worth waiting for, an invalid key is not.
     * Without this the two are the same empty answer.
     */
    failure?: unknown;
}

/**
 * The recorded appearance+personality card for any entity the question names.
 *
 * `entity_profile` is the structured, sourced dossier the sheet renders — the
 * ground truth for how a subject looks and behaves. It is reached by neither
 * the RAG fragments (which hold session summaries, not the card) nor, on its
 * own, a tool call (the "Astrid Foe" bug: a tiefling invented for a subject
 * whose card holds white hair, golden eyes and a rapier). Pre-injected into
 * the prompt so the data is seen without depending on a tool call, and so
 * `grounded`/`missing` can fire against real records — but a model that
 * reaches for `get_npc_dossier`/`find_entities` anyway (`agent/tools.ts`)
 * instead of reading this block must land on the same data, not the bare
 * dossier row, so those tools carry it too.
 *
 * `entity_key` is the public short id for npc/location/artifact and the user id
 * for a character (PC) — see `subjectFacts` in `bard/entityFacts.ts`.
 */
function collectProfileMentions(campaignId: number, lookupText: string): Array<{
    type: string; name: string; line: string;
}> {
    const text = lookupText.toLowerCase();
    const out: Array<{ type: string; name: string; line: string }> = [];

    const push = (type: string, name: string, entry: EntityProfileEntry | null) => {
        if (!entry) return;
        const appearance = (entry.appearance_text || '').trim();
        const personality = renderPersonality(entry);
        if (!appearance && !personality) return;
        const tag = entry.is_manual ? ' (hand-written)' : '';
        const body = [appearance, personality].filter(Boolean).join('; ');
        out.push({ type, name, line: `- ${name} (${type})${tag}: ${body}` });
    };

    // npc: the dossier matcher already resolves names+aliases to short_id.
    for (const npc of findNpcDossierByName(campaignId, lookupText)) {
        push('npc', npc.name, entityProfileRepository.getForEntity(campaignId, 'npc', npc.short_id));
    }
    // character (PC): keyed by the character's short id, retired ones included —
    // a name in an old transcript belongs to whoever bore it then.
    for (const c of getCampaignCharacters(campaignId, { includeRetired: true })) {
        const name = (c.character_name || '').trim();
        if (name && c.short_id && text.includes(name.toLowerCase())) {
            push('character', name, entityProfileRepository.getForEntity(campaignId, 'character', c.short_id));
        }
    }
    // location: keyed by short_id, match the micro location name.
    for (const l of listAtlasEntries(campaignId)) {
        const name = (l.micro_location || '').trim();
        if (name && text.includes(name.toLowerCase())) {
            push('location', name, entityProfileRepository.getForEntity(campaignId, 'location', l.short_id));
        }
    }
    // artifact: keyed by short_id, match the name.
    for (const a of listArtifacts(campaignId)) {
        const name = (a.name || '').trim();
        if (name && a.short_id && text.includes(name.toLowerCase())) {
            push('artifact', name, entityProfileRepository.getForEntity(campaignId, 'artifact', a.short_id));
        }
    }

    return out.slice(0, 5);
}

export async function askBard(
    campaignId: number,
    question: string,
    history: { role: 'user' | 'assistant', content: string }[] = [],
    options: AskBardOptions = {},
): Promise<AskBardResult> {
    const costEntries: AiUsageLogInput[] = [];

    const search = options.searchPlan
        ? { ...options.searchPlan, costEntry: null, answered: true }
        : await generateSearchQueries(campaignId, question, history);
    const { queries: searchQueries, wantsLastSessionRecap, costEntry: queryGenCostEntry } = search;
    if (queryGenCostEntry) costEntries.push(queryGenCostEntry);
    // The checkpoint comes before the second paid call. If the process dies
    // after this write, the next runner starts from the answer rather than
    // buying query generation again.
    if (!options.searchPlan && search.answered && options.onSearchPlan) {
        await options.onSearchPlan({ queries: searchQueries, wantsLastSessionRecap });
    }
    console.log(`[AskBard] 🧠 Query generate:`, searchQueries, wantsLastSessionRecap ? '(+ recap ultima sessione)' : '');

    const promises = searchQueries.map(q => searchKnowledge(campaignId, q, 3));
    const settled = await Promise.allSettled(promises);
    // A query that fails is one the answer is no longer grounded in, and the
    // answer still gets written: shorter, vaguer, and indistinguishable from an
    // honest "the registers do not say". Whoever reads the log needs to know the
    // Bard was answering from a fraction of what it asked for.
    const failed = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed.length > 0) {
        console.warn(
            `[AskBard] ⚠️ RAG_QUERIES_FAILED ${failed.length}/${settled.length} campaign=${campaignId}: `
            + failed.map(r => (r.reason as Error)?.message ?? String(r.reason)).join(' | ')
        );
    }
    const results = settled
        .filter((r): r is PromiseFulfilledResult<string[]> => r.status === 'fulfilled')
        .map(r => r.value);
    const uniqueContext = Array.from(new Set(results.flat()));

    // "What happened last session?": top-K by semantic similarity
    // only takes the chunks most similar to the question and can skip whole
    // parts of the session (e.g. the beginning or the end) — for this kind of
    // question the COMPLETE recap of the last session is needed, not just the
    // fragments that match best.
    let recapText = '';
    if (wantsLastSessionRecap) {
        const latestSessionId = getLatestSessionId(campaignId);
        if (latestSessionId) {
            const sessionFragments = getFragmentsBySessionId(latestSessionId);
            if (sessionFragments.length > 0) {
                const sessionNumber = getExplicitSessionNumber(latestSessionId);
                recapText = `\n\nFULL RECAP OF THE MOST RECENT SESSION${sessionNumber !== null ? ` (#${sessionNumber})` : ''} — use this as the primary source for "what happened" style questions, in full chronological order:\n`
                    + sessionFragments.map(f => f.content).join('\n');
            }
        }
    }

    let memoriesText = uniqueContext.length > 0
        ? "RETRIEVED MEMORIES (each labeled with its session number, or marked as an always-current official record — if two fragments about the same character/place/event conflict, trust the higher session number, or the official record over any session):\n"
            + uniqueContext.map(c => `...\\n${c}\\n...`).join("\\n")
        : "No specific memory found.";

    // The retrieved memories arrive whole. This used to hold everything to 12000 characters —
    // about four thousand tokens — a budget from a time when the window was 32k; the fragments are
    // already bounded by how many the search returns, and cutting the last one mid-sentence is
    // exactly how the Bard came to answer confidently about a passage it could not finish reading.
    // `MAX_CONTEXT_CHARS` can come back the day a model with a small window needs it, but as a
    // share of that window rather than as a number.

    const contextText = memoriesText + recapText;

    const loc = getCampaignLocationById(campaignId);
    // The default, not just the tavern special-case: this bot is branded as a
    // literal bard, and most locations (a hospital, a market, a road) match none
    // of the 5 keyword sets below — "neutral but evocative" left the character
    // with no voice at all for the common case, reading as a search engine.
    let atmosphere = "You are the campaign's Bard: a boisterous, half-drunk storyteller who has heard every tale this table has to tell and loves retelling them, oaths and tangents included. You talk TO the player, like an old friend over a drink, never AT them like a report.";

    if (loc) {
        const micro = (loc.micro || "").toLowerCase();
        const macro = (loc.macro || "").toLowerCase();

        const hasAny = (s: string, words: string[]) => words.some(w => s.includes(w));
        if (hasAny(micro, ['taverna', 'locanda', 'pub', 'tavern', 'inn'])) {
            atmosphere = "You are a cheerful, slightly tipsy bard. You use tavern slang and crack jokes.";
        } else if (hasAny(micro, ['cripta', 'dungeon', 'grotta', 'tomba', 'crypt', 'cave', 'tomb'])) {
            atmosphere = "You speak in a whisper, tense and scared. Describe the unsettling sounds.";
        } else if (hasAny(micro, ['tempio', 'chiesa', 'santuario', 'temple', 'church', 'shrine', 'sanctuary'])) {
            atmosphere = "You use a solemn, respectful, almost religious tone.";
        } else if (hasAny(macro, ['corte', 'castello', 'palazzo', 'court', 'castle', 'palace'])) {
            atmosphere = "You use courtly, formal, very respectful language.";
        } else if (hasAny(micro, ['bosco', 'foresta', 'giungla', 'wood', 'forest', 'jungle'])) {
            atmosphere = "You are a naturalist bard. You speak of nature with wonder.";
        }
        atmosphere += `\nCURRENT LOCATION: ${loc.macro || "Unknown"} - ${loc.micro || "Unknown"}.`;
    }

    // Look for the NPCs named both in the current question and in the search queries
    // generated above (which already incorporate the conversational history) — a
    // follow-up question ("did they betray the party?") often does not name the NPC
    // by name, but the queries generated from the context do.
    const npcLookupText = [question, ...searchQueries].join(' ');
    const relevantNpcs = findNpcDossierByName(campaignId, npcLookupText);
    let socialContext = "";
    if (relevantNpcs.length > 0) {
        socialContext = "\n\n[[RELEVANT CHARACTER DOSSIERS]]\n";
        relevantNpcs.forEach((npc: any) => {
            socialContext += `- NAME: ${npc.name}\n  ROLE: ${npc.role || 'Unknown'}\n  STATUS: ${npc.status}\n  INFO: ${npc.description}\n`;
        });
        socialContext += "These dossiers are the CURRENT, up-to-date ground truth for each character's status — a character's situation can change between sessions (e.g. betrayal, death, relocation), and this dossier always reflects the latest known state. If a retrieved transcript excerpt below conflicts with this dossier (e.g. describes an earlier, since-changed status), TRUST THE DOSSIER. Use the transcripts for narrative detail and color, not to override these facts.\n";
    }

    // The recorded appearance/personality card for whatever the question is about
    // — npc, character, location or artifact. This is the only path by which the
    // structured, sourced dossier reaches the Bard, so a question about looks is
    // answered from the card or not at all, never paraphrased into existence.
    const profileMentions = collectProfileMentions(campaignId, npcLookupText);
    if (profileMentions.length > 0) {
        socialContext += "\n\n[[RECORDED APPEARANCE PROFILES]]\n";
        socialContext += profileMentions.map(m => m.line).join('\n') + '\n';
        socialContext += "These profiles are the campaign's ground truth for how a subject looks and behaves — each trait was extracted from a cited record, and a hand-written one was typed by the table. They outrank any transcript fragment for appearance and manner. If a trait is absent here, the records do not describe it: say so in \"missing\" rather than supplying one. Narrate them in your persona's voice — never repeat this list back field by field.\n";
    }

    // Output language = the campaign's language (prompt in canonical English).
    const systemPrompt = BARD_AGENTIC_PROMPT(atmosphere, socialContext, contextText)
        + aiOutputDirective(getCampaignLocale(campaignId));

    // runAgent has no separate history parameter (unlike generateText):
    // the conversational history has to be folded into the userPrompt.
    const historyText = history.slice(-6).map(m => `${m.role}: ${m.content}`).join('\n');
    const userPrompt = historyText
        ? `CONVERSATION HISTORY:\n${historyText}\n\nQUESTION: ${question}`
        : question;

    let answer: string;
    let grounded: boolean | null = null;
    let missing: string[] = [];
    let succeeded = true;
    let retrySafe = true;
    let failure: unknown;
    let agentCheckpoint: AgentCheckpoint | undefined = options.agentCheckpoint ?? undefined;
    let answerRoute: Awaited<ReturnType<typeof getChatClient>> | null = null;
    try {
        const route = await getChatClient();
        answerRoute = route;
        // An extra bounded layer on top of the RAG already run above: a few targeted
        // tool calls at most, not an open agentic loop — predictable cost per exchange.
        const maxToolCalls = parseInt(process.env.ASKBARD_MAX_TOOL_CALLS || '2', 10);
        // Every provider-specific agent loop already retries a failed *call*.
        // Wrapping the whole multi-turn agent retried successful tool turns too:
        // in production the first turn bought two tool calls, the next got a
        // 503, and this wrapper restarted the paid first turn three more times.
        const result = await runAgent({
            name: 'AskBard',
            client: route.client,
            model: route.model,
            provider: route.provider,
            creds: route.creds,
            scope: route.scope,
            temperature: route.temperature,
            contextTokens: route.contextTokens,
            maxTurns: 4,
            // The default on Gemini 3.x is `high`, and it is what makes an answer
            // take two minutes: a turn here produced 154 output tokens and still
            // spent a minute thinking. This loop picks a tool and reports whether
            // the records support an answer — the same shape of work `bio.ts` and
            // `entityAppearance.ts` already settled on `medium` for. The voice pass
            // is a separate call and is not affected.
            reasoningEffort: route.reasoningEffort ?? 'medium',
            jsonMode: true,
            outputSchema: ASK_OUTPUT_SCHEMA,
            tools: createBardoTools(campaignId),
            requireToolUse: false,
            maxToolCalls,
            systemPrompt,
            userPrompt,
            checkpoint: options.agentCheckpoint,
            onCheckpoint: options.onAgentCheckpoint,
        });
        agentCheckpoint = result.checkpoint;

        const answerCostEntry = buildAskCostEntry('ask_answer', route.provider, route.model, result.usage, scopeForCampaign(campaignId));
        if (answerCostEntry) costEntries.push(answerCostEntry);

        answer = result.output?.answer || t(getCampaignLocale(campaignId), 'rag.bardMute');
        if (!result.output?.answer) {
            // Same distinction the scene brief makes: running out of turns is
            // not an honest empty answer. The turns were nevertheless paid,
            // and cannot be replayed without a durable agent transcript.
            succeeded = false;
            retrySafe = Boolean(result.checkpoint);
            // The loop spent its local turn budget, not its durable one. A
            // checkpoint makes the next job attempt the next batch of turns.
            failure = Object.assign(
                new Error('The Bard needs another checkpointed turn batch to finish the answer'),
                { status: 503 },
            );
        }
        // Absent means the model did not use the field, which is not the same as
        // a claim of groundedness — null says "it did not say", and the UI shows
        // nothing rather than a reassuring badge nobody earned.
        grounded = typeof result.output?.grounded === 'boolean' ? result.output.grounded : null;
        missing = Array.isArray(result.output?.missing)
            ? result.output.missing
                .filter((gap: unknown): gap is string => typeof gap === 'string' && gap.trim() !== '')
                .map((gap: string) => gap.trim())
                .slice(0, 5)
            : [];

        // The voice pass. The agentic call above answers under `responseJsonSchema`,
        // and constrained decoding costs it the persona entirely: probed against a
        // real campaign, temperature, schema field order and a contrastive example
        // each changed nothing, while the identical prompt and material generated as
        // free text came back in full voice. So the facts are settled under the
        // schema and the telling happens outside it. `grounded`/`missing` keep the
        // values decided above: they describe facts, and the facts do not change here.
        // Caught separately from the exchange itself: at this point a correct,
        // grounded answer already exists, and a second call is a second thing that
        // can fail. A styling call that times out must cost the player the styling,
        // never the answer — falling into the outer catch would replace it with
        // "the bard is foggy".
        if (result.output?.answer) {
            try {
                const voice = await generateText({
                    route,
                    label: 'ask_voice',
                    system: BARD_VOICE_PROMPT(atmosphere, socialContext, contextText)
                        + aiOutputDirective(getCampaignLocale(campaignId)),
                    prompt: answer,
                    temperature: 0.9,
                });
                const voiceCostEntry = buildAskCostEntry('ask_voice', route.provider, route.model, voice.usage, scopeForCampaign(campaignId));
                if (voiceCostEntry) costEntries.push(voiceCostEntry);
                answer = keepVoicedAnswer(answer, voice.content, socialContext + contextText);
            } catch (voiceError) {
                console.warn('[AskBard] ⚠️ voice pass failed, keeping the plain answer:', voiceError);
            }
        }
    } catch (e) {
        console.error("[Chat] Errore:", e);
        agentCheckpoint = agentCheckpointFromError(e) ?? agentCheckpoint;
        const partial = partialAgentUsage(e);
        if (partial && answerRoute) {
            const partialCostEntry = buildAskCostEntry(
                'ask_answer_partial',
                answerRoute.provider,
                answerRoute.model,
                partial,
                scopeForCampaign(campaignId),
            );
            if (partialCostEntry) costEntries.push(partialCostEntry);
        }
        // A failure before the first paid answer is free to retry; a failure
        // after one is safe only when that provider-native state was persisted.
        retrySafe = !partial || Boolean(agentCheckpoint);
        answer = t(getCampaignLocale(campaignId), 'rag.bardFoggy');
        succeeded = false;
        failure = e;
    }

    const totalCostUsd = costEntries.reduce((sum, e) => sum + e.costUSD, 0);
    const guildId = getCampaignById(campaignId)?.guild_id ?? null;
    const unavailableRate: UsdEurRate = {
        source: 'UNAVAILABLE',
        usdPerEur: null,
        rateDate: null,
        fetchedAt: null,
    };
    const exchangeRate = totalCostUsd > 0
        ? await getUsdEurRate()
        : unavailableRate;
    const totalEuroCost = buildEuroCostSnapshot(totalCostUsd, exchangeRate);
    if (costEntries.length > 0) {
        const entriesWithEuro = costEntries.map((entry) => {
            const snapshot = buildEuroCostSnapshot(entry.costUSD, exchangeRate);
            return {
                ...entry,
                costEUR: snapshot.costEur,
                usdPerEur: snapshot.usdPerEur,
                exchangeRateSource: snapshot.exchangeRateSource,
                exchangeRateDate: snapshot.exchangeRateDate,
                exchangeRateFetchedAt: snapshot.exchangeRateFetchedAt,
            };
        });
        aiUsageRepository.logSessionUsage(options.usageRunId ?? 'ASK', guildId, campaignId, entriesWithEuro);
    }

    // The log is ALWAYS present (even at $0/local provider) — the [AskBard][COST]
    // prefix is meant to be greppable in the container logs without having to
    // cross-reference the DB: `docker logs dnd-bot-prod | grep '\[AskBard\]\[COST\]'`.
    const breakdown = costEntries
        .map(e => `${e.phase}=$${e.costUSD.toFixed(6)}(${e.model},in=${e.inputTokens},out=${e.outputTokens})`)
        .join(' ');
    console.log(
        `[AskBard][COST] guild=${guildId ?? 'unknown'} campaign=${campaignId} ` +
        `total=$${totalCostUsd.toFixed(6)} ` +
        `eur=${totalEuroCost.costEur === null ? 'unavailable' : `€${totalEuroCost.costEur.toFixed(6)}`} ` +
        `${breakdown || '(nessuna chiamata a pagamento)'}`,
    );

    return {
        answer,
        grounded,
        missing,
        costUsd: totalCostUsd,
        costEur: totalEuroCost.costEur,
        succeeded,
        spent: costEntries.length > 0,
        retrySafe,
        ...(agentCheckpoint ? { agentCheckpoint } : {}),
        answeredBy: answerRoute ? { provider: answerRoute.provider, model: answerRoute.model } : null,
        failure,
    };
}
