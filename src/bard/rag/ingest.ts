/**
 * Bard RAG Ingest - Functions for ingesting data into RAG
 */

import { resolveEntity, resolveEntityId } from '../../services/entityResolver';
import type { NpcEntry } from '../../db/types';
import {
    insertKnowledgeFragment,
    createEntityRef,
    getSessionCampaignId,
    getSessionStartTime,
    getLatestSessionId,
    sessionPlaceTimeline,
    getExplicitSessionNumber,
    knowledgeRepository,
    entityProfileRepository
} from '../../db';
import { concurrencyFor } from '../config';
import {
    pinEmbeddingModel,
    resolveEmbedding,
    type ResolvedEmbedding,
} from '../ai/embeddings';
import type { AiScope } from '../ai/types';
import { scopeForCampaign } from '../ai/scope';
import { embedText, embedTexts } from '../llm/embeddings';
import { SummaryResponse } from '../types';
import { rethrowResourcePause } from '../../services/resourceProtection';
import { loadAiConfig } from '../../config';
import { currentRagStaging, stageRagDocument } from './staging';
import { logger } from '../../utils/logger';

const log = logger('RAG');

/**
 * The campaign's embedding model, pinning it if this is the first time.
 *
 * Pinning it at ingestion rather than at campaign creation is deliberate: at
 * creation time the table may not have configured anything yet, and freezing it
 * there would tie it to a choice made on its behalf.
 */
async function pinnedEmbeddingModel(campaignId: number, scope: AiScope): Promise<ResolvedEmbedding> {
    const resolved = await resolveEmbedding(scope);
    if (!resolved.pinned) {
        pinEmbeddingModel(campaignId, resolved.model, resolved.dimension);
    }
    return resolved;
}

/**
 * A vector of the wrong length is worse than a missing vector.
 *
 * The cosine between different spaces does not throw: it returns a number, and
 * that number would govern the search, producing arbitrary similarities. Better
 * not to insert it at all.
 */
function assertDimension(vector: number[], model: ResolvedEmbedding): void {
    if (model.dimension > 0 && vector.length !== model.dimension) {
        throw new Error(
            `EMBEDDING_DIMENSION_MISMATCH: ${model.model} ha prodotto ${vector.length} ` +
            `dimensioni invece di ${model.dimension}`,
        );
    }
}

/**
 * Generic ingestion into the RAG (for authoritative snapshots).
 *
 * Returns whether the text actually reached the memory — written, or staged for the flush at
 * the end of an ingestion, which is the same promise deferred. An embedding failure is
 * swallowed here on purpose, because one unreachable provider must not abort a whole
 * session's ingestion; but «swallowed» was being read by every caller as «done», and the
 * callers that lower `rag_sync_needed` were lowering it for a card that had never been
 * written. That is the one flag saying «come back for this», so losing it is not a
 * degradation, it is the difference between an hour's delay and never.
 */
async function ingestText(
    campaignId: number,
    sessionId: string,
    content: string,
    npcs: string[],
    timestamp?: number,
    replaceHeader?: string,
    entityRef?: string,
): Promise<boolean> {
    const startAI = Date.now();
    // What this write is about, for every line below. `[RAG] Evento generico indicizzato in
    // 391ms` told you something had been indexed and not what, so a log full of them could
    // not answer «did the card for Miccia ever get written».
    const subject = replaceHeader ?? `${sessionId} (append)`;

    try {
        const effectiveTimestamp = timestamp || Date.now();
        const indexedContent = replaceHeader
            ? knowledgeRepository.prepareEntityRagSnapshotContent(
                campaignId,
                sessionId,
                replaceHeader,
                content,
                effectiveTimestamp,
                entityRef,
            )
            : content;
        const staging = currentRagStaging();
        if (staging?.campaignId === campaignId) {
            stageRagDocument({
                campaignId,
                pipelineSessionId: staging.pipelineSessionId,
                targetSessionId: sessionId,
                kind: replaceHeader ? 'snapshot' : 'session',
                content: indexedContent,
                replaceHeader,
                startTimestamp: effectiveTimestamp,
                macro: null,
                micro: null,
                npcs,
                entityRefs: entityRef ? [entityRef] : [],
            });
            // Handed to the outbox, which embeds and writes it at the flush. A promise
            // deferred, not a promise broken: the caller may lower its flag.
            log.debug(`${subject}: staged for the end-of-ingestion flush`, { campaignId });
            return true;
        }
        if (!replaceHeader && knowledgeRepository.hasKnowledgeFragment(campaignId, sessionId, indexedContent)) {
            // Cheaper than the embedding call it skips, and it is what makes a
            // re-run of the append-only path idempotent instead of duplicating.
            log.debug(`${subject}: already in the memory, no embedding bought`, { campaignId });
            return true;
        }
        const scope = scopeForCampaign(campaignId);
        // The model is resolved HERE and pinned: from this moment the campaign
        // has a memory in one specific vector space, and changing it later
        // would make everything it has put in there invisible.
        const embeddingModel = await pinnedEmbeddingModel(campaignId, scope);
        const embedding = await embedText(indexedContent, scope);
        assertDimension(embedding, embeddingModel);
        if (replaceHeader) {
            knowledgeRepository.replaceEntityRagSnapshot(
                campaignId,
                sessionId,
                replaceHeader,
                indexedContent,
                embedding,
                embeddingModel.model,
                effectiveTimestamp,
                null,
                null,
                npcs,
                entityRef ? [entityRef] : [],
            );
        } else {
            insertKnowledgeFragment(
                campaignId,
                sessionId,
                content,
                embedding,
                embeddingModel.model,
                effectiveTimestamp,
                null,
                null,
                npcs,
            );
        }
    } catch (err: any) {
        rethrowResourcePause(err);
        // It said «Ollama» whatever the provider was, and named nothing: the one line that
        // marks a card as missing has to say which card, or a log full of them is unreadable.
        log.warn(`${subject}: NOT written, this text is not in the memory`,
            { campaignId, reason: err?.message ?? String(err) });
        return false;
    }

    log.info(`${subject}: written`, { campaignId, ms: Date.now() - startAI });
    return true;
}

/**
 * Events and narrative memory are append-only.
 *
 * There used to be a `microLoc` parameter here, and not one caller ever passed a place into
 * it: they passed `'LOOT'`, `'BIOGRAPHY'`, `'SESSION_LOG'`, `'DOSSIER'`, `'ATLAS'` — the kind
 * of thing being written. It landed in `knowledge_fragments.micro_location`, a column the
 * hybrid search compares against the party's current place to award a ranking bonus. Nothing
 * ever read those markers back, and the kind is in the text anyway (`[LOG AZIONE]`,
 * `[BIOGRAPHY …]`), so the argument was removed rather than renamed: a value computed at
 * seventeen call sites and read at none is not a field, it is a habit.
 */
export async function ingestGenericEvent(
    campaignId: number,
    sessionId: string,
    content: string,
    npcs: string[],
    timestamp?: number,
): Promise<boolean> {
    return ingestText(campaignId, sessionId, content, npcs, timestamp);
}

/**
 * The *_UPDATE cards represent the current state: compute the new embedding
 * first, then atomically replace every snapshot for the same subject. That way
 * an Ollama error keeps the previous card.
 *
 * `entityRef` (`npc:12`, from `db/utils.ts#createEntityRef`) is what says which
 * subject that is. Until it existed the header line was the only handle, which
 * made the card's identity a piece of prose: renaming the entity moved the
 * card, and renaming the *format* — as the English rewrite of 2026-09-07 did —
 * orphaned every card at once. It stays optional because a card written before
 * the backfill has no reference, and the header keeps working for those.
 *
 * Answers whether the card is now in the memory. Callers lower `rag_sync_needed` on the
 * strength of that answer and must not lower it on a `false`: the flag is the only record
 * that this entity is still owed a card, and the hourly sweep is the only thing that reads it.
 */
export async function ingestEntitySnapshot(
    campaignId: number,
    sessionId: string,
    content: string,
    npcs: string[],
    timestamp?: number,
    entityRef?: string,
): Promise<boolean> {
    const officialHeader = content.split(/\r?\n/, 1)[0]?.trim();
    if (!officialHeader?.startsWith('[[') || !officialHeader.endsWith(']]')) {
        throw new Error('Entity snapshot must start with a canonical [[...]] header');
    }
    return ingestText(
        campaignId,
        sessionId,
        datedCard(campaignId, content),
        npcs,
        timestamp,
        officialHeader,
        entityRef,
    );
}

/**
 * Says which session the card is current as of, right under its header.
 *
 * `labelFragment` in `rag/search.ts` already tells the model that an official
 * record outranks any session fragment — but without a date that is a promise
 * rather than a fact, and «is this still true?» had no answer in the text. The
 * cards are rebuilt at the end of a session, so the latest session number is
 * the right one, and it is stamped here rather than in the eight builders
 * because it is the same answer for all of them.
 *
 * After the header line, never before it: `ingestEntitySnapshot` validates the
 * first line and `replaceEntityRagSnapshot` keys on it.
 */
export function datedCard(campaignId: number, content: string): string {
    const latest = getLatestSessionId(campaignId);
    const number = latest ? getExplicitSessionNumber(latest) : null;
    if (number === null) return content;

    const newline = content.indexOf('\n');
    const header = newline >= 0 ? content.slice(0, newline) : content;
    const rest = newline >= 0 ? content.slice(newline + 1) : '';
    return `${header}\nCURRENT AS OF SESSION #${number}\n${rest}`;
}

/**
 * Indexes a biographical event into the RAG
 */
export async function ingestBioEvent(
    campaignId: number,
    sessionId: string,
    charName: string,
    event: string,
    type: string,
    timestamp?: number
) {
    const content = `[BIOGRAPHY ${charName}] [${type}] ${event}`;
    await ingestGenericEvent(campaignId, sessionId, content, [charName], timestamp);
}

/**
 * Indexes a world event into the RAG
 */
export async function ingestWorldEvent(
    campaignId: number,
    sessionId: string,
    event: string,
    type: string,
    timestamp?: number
) {
    const content = `[WORLD CHRONICLE] [${type}] ${event}`;
    return ingestGenericEvent(campaignId, sessionId, content, [], timestamp);
}

/**
 * Indexes an important item into the RAG
 */
export async function ingestLootEvent(
    campaignId: number,
    sessionId: string,
    item: string | { name: string; quantity?: number; description?: string },
    timestamp?: number
) {
    let content: string;
    if (typeof item === 'string') {
        content = `[BOTTINO] ${item}`;
    } else {
        content = `[BOTTINO] ${item.name}`;
        if (item.quantity && item.quantity > 1) content += ` (x${item.quantity})`;
        if (item.description) content += `: ${item.description}`;
    }
    await ingestGenericEvent(campaignId, sessionId, content, [], timestamp);
}

/**
 * Whether this text names that subject, as a word and not as a fragment of one.
 *
 * A substring match is not good enough here and the campaign proves it: «Pier» is an alias of
 * the paladin Vierre, and «Piero» is a player character. Measured on production, «Pier»
 * appears inside 67 memory fragments and as an actual word in 6 — so a substring rule would
 * have stamped the paladin onto sixty-one scenes that were about somebody else entirely.
 *
 * Unicode-aware boundaries rather than `\b`, because the names at this table carry accents:
 * `\b` treats «Remì» as ending after «Rem».
 */
export function namesSomebody(text: string, spelling: string): boolean {
    return nameMatch(text, spelling) !== null;
}

/**
 * Where this text names that subject, so a reviewer can read the sentence.
 *
 * The position is not a detail: a word-boundary rule still stamps a subject filed under a
 * common noun — this campaign has NPCs called «Contagio», «Frattura» and «Condanna» — and
 * the only way to tell a real mention from a sentence about a contagion is to look at it.
 */
export function nameMatch(text: string, spelling: string): RegExpExecArray | null {
    const escaped = spelling.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`, 'iu').exec(text);
}

/**
 * RAG: POST-SUMMARY INGESTION (uses the Analyst's data)
 */
export async function ingestSessionComplete(
    sessionId: string,
    summaryResult: SummaryResponse
): Promise<void> {
    const campaignId = getSessionCampaignId(sessionId);
    if (!campaignId) {
        console.warn(`[RAG] ⚠️ Sessione ${sessionId} senza campagna. Salto ingestione.`);
        return;
    }

    const textToIngest = summaryResult.summary || '';
    if (textToIngest.length < 100) {
        console.warn(`[RAG] ⚠️ Testo troppo corto per ingestione (${textToIngest.length} chars)`);
        return;
    }

    console.log(`[RAG] 🧠 Ingestione POST-SUMMARY per sessione ${sessionId}...`);
    console.log(`[RAG] 📊 Metadati Analista: ${summaryResult.present_npcs?.length || 0} NPC, ${summaryResult.location_updates?.length || 0} luoghi`);

    const startTime = getSessionStartTime(sessionId) || Date.now();

    const npcEntityRefs: string[] = [];
    if (summaryResult.present_npcs?.length) {
        for (const npcName of summaryResult.present_npcs) {
            const npcId = resolveEntityId(campaignId, 'npcs', { names: [npcName] });
            if (npcId) npcEntityRefs.push(createEntityRef('npc', npcId));
        }
    }

    // Every subject who appeared has just acquired material this dossier does
    // not know about. It is only a flag: re-reading the campaign costs money on
    // the table's own account, so it stays a decision somebody takes, and this
    // is how they learn there is one to take.
    markAppearanceDossiersStale(campaignId, sessionId, summaryResult);

    /*
     * Where the evening happened — and only when the evening has one answer.
     *
     * This used to be `location_updates[0]`, the first place act one described, written onto
     * every chunk of the session including the ones three hours and two rooms later. It is
     * not an unused column: `rag/search.ts` adds a ranking bonus to a fragment whose place
     * matches where the party is standing now, so a place that is wrong for most of the
     * evening is a boost fired on the wrong scenes.
     *
     * The real cut is already on disk by the time this runs — `resolveSessionPlaces` writes
     * it in the DOMAIN_APPLIED step and this is RAG_SYNCED — so the question goes to the
     * timeline instead of to the analyst's first paragraph. One place, one answer. More than
     * one, no answer at all: `NULL` never matches the bonus, which is the correct outcome
     * until a chunk can say which act it belongs to.
     */
    const visited = sessionPlaceTimeline(sessionId);
    const distinct = [...new Map(
        visited.map(place => [`${place.macro ?? ''}|${place.micro ?? ''}`, place]),
    ).values()];
    const mainMacro = distinct.length === 1 ? distinct[0].macro || null : null;
    const mainMicro = distinct.length === 1 ? distinct[0].micro || null : null;

    const embeddingConfig = loadAiConfig().embedding;
    const CHUNK_SIZE = embeddingConfig?.chunkCharacters ?? 1500;
    const OVERLAP = embeddingConfig?.chunkOverlapCharacters ?? 300;

    const chunks: Array<{
        text: string;
        timestamp: number;
        macro: string | null;
        micro: string | null;
        npcs: string[];
        entityRefs: string[];
    }> = [];

    let i = 0;
    while (i < textToIngest.length) {
        let end = Math.min(i + CHUNK_SIZE, textToIngest.length);
        if (end < textToIngest.length) {
            const lastPeriod = textToIngest.lastIndexOf('.', end);
            const lastNewLine = textToIngest.lastIndexOf('\n', end);
            const breakPoint = Math.max(lastPeriod, lastNewLine);
            if (breakPoint > i + (CHUNK_SIZE * 0.5)) end = breakPoint + 1;
        }

        const chunkText = textToIngest.substring(i, end).trim();

        if (chunkText.length > 50) {
            // NEW: Append Known Entities Metadata to the text (visible to LLM/Search)
            // This allows searching for "Leosin" and finding "Leosin [#abc12]"
            let enrichedText = chunkText;
            const contextAdditions: string[] = [];

            if (summaryResult.present_npcs && summaryResult.present_npcs.length > 0) {
                /*
                 * Who this chunk is about, by every name the dossier answers to.
                 *
                 * The match used to be the sheet's full name against the prose, and the
                 * prose is a transcript: a paladin filed as «Vierre» is called «Vier» all
                 * evening, so the chunk that describes him at the altar went into the
                 * memory naming nobody. An alias is exactly the campaign's record of
                 * «it is also called this», and it was being ignored here.
                 */
                const seen = new Set<string>();
                for (const npcName of summaryResult.present_npcs) {
                    const npc = resolveEntity<NpcEntry>(campaignId, 'npcs', { names: [npcName] });
                    if (!npc?.short_id || seen.has(npc.short_id)) continue;

                    const spellings = [npc.name, npcName, ...(npc.aliases ?? '').split(',')]
                        .map(spelling => spelling.trim())
                        .filter(spelling => spelling.length > 3);
                    if (!spellings.some(spelling => namesSomebody(chunkText, spelling))) continue;

                    seen.add(npc.short_id);
                    contextAdditions.push(`${npc.name} [#${npc.short_id}]`);
                }
            }

            if (contextAdditions.length > 0) {
                enrichedText += `\n\n[ENTITIES: ${contextAdditions.join(', ')}]`;
            }

            chunks.push({
                text: enrichedText,
                timestamp: startTime,
                macro: mainMacro,
                micro: mainMicro,
                npcs: summaryResult.present_npcs || [],
                entityRefs: npcEntityRefs
            });
        }

        if (end >= textToIngest.length) break;
        i = end - OVERLAP;
    }

    console.log(`[RAG] 📦 Creati ${chunks.length} chunks (${CHUNK_SIZE} chars, ${OVERLAP} overlap)`);

    const staging = currentRagStaging();
    if (staging?.campaignId === campaignId) {
        for (const chunk of chunks) {
            stageRagDocument({
                campaignId,
                pipelineSessionId: staging.pipelineSessionId,
                targetSessionId: sessionId,
                kind: 'session',
                content: chunk.text,
                startTimestamp: chunk.timestamp,
                macro: chunk.macro,
                micro: chunk.micro,
                npcs: chunk.npcs,
                entityRefs: chunk.entityRefs,
            });
        }
        console.log(`[RAG] 📥 ${chunks.length} chunks accodati per il sync finale`);
        return;
    }

    // Collect all successful embeddings first, then atomically replace in DB
    const successfulFragments: Array<{
        campaignId: number;
        content: string;
        embedding: number[];
        startTimestamp: number;
        macro: string | null;
        micro: string | null;
        npcs: string[];
        entityRefs: string[];
    }> = [];
    let failedCount = 0;

    // Batched embeddings: one call per batch instead of one per chunk
    // (embedTexts degrades to per-item by itself when the batch fails). The size
    // is dictated by the table's embedding provider.
    const scope = scopeForCampaign(campaignId);
    const embeddingModel = await pinnedEmbeddingModel(campaignId, scope);
    const batchSize = concurrencyFor('embedding', scope);
    for (let start = 0; start < chunks.length; start += batchSize) {
        const batch = chunks.slice(start, start + batchSize);
        const embeddings = await embedTexts(batch.map(c => c.text), scope);

        batch.forEach((chunk, i) => {
            const embedding = embeddings[i];
            if (!embedding) {
                failedCount++;
                return;
            }
            successfulFragments.push({
                campaignId,
                content: chunk.text,
                embedding,
                startTimestamp: chunk.timestamp,
                macro: chunk.macro,
                micro: chunk.micro,
                npcs: chunk.npcs,
                entityRefs: chunk.entityRefs || []
            });
        });
        console.log(`[RAG] 📦 Embedding: ${Math.min(start + batchSize, chunks.length)}/${chunks.length} chunk`);
    }

    if (failedCount > 0) {
        console.warn(`[RAG] ⚠️ ${failedCount}/${chunks.length} chunks falliti durante l'embedding`);
    }

    // Atomic replace: delete old + insert new in a single transaction
    if (successfulFragments.length > 0) {
        knowledgeRepository.replaceSessionKnowledge(sessionId, embeddingModel.model, successfulFragments);
        console.log(`[RAG] ✅ ${successfulFragments.length} frammenti salvati atomicamente nel DB`);
    } else {
        console.warn(`[RAG] ⚠️ Nessun frammento salvato (tutti i chunks falliti)`);
    }
}


/**
 * Marks the appearance dossiers of everyone who appeared as worth revisiting.
 *
 * Best effort: a failure here must not cost a session its RAG ingestion, which
 * is the thing this function is a footnote to.
 */
function markAppearanceDossiersStale(
    campaignId: number,
    sessionId: string,
    summaryResult: SummaryResponse,
): void {
    try {
        const refs: Array<{ entityType: 'npc' | 'location'; entityKey: string }> = [];

        for (const npcName of summaryResult.present_npcs ?? []) {
            const npc = resolveEntity<NpcEntry>(campaignId, 'npcs', { names: [npcName] });
            // Keyed by the public short id, like the dossier itself.
            if (npc?.short_id) refs.push({ entityType: 'npc', entityKey: npc.short_id });
        }

        if (refs.length === 0) return;
        const changed = entityProfileRepository.markStale(campaignId, sessionId, refs);
        if (changed > 0) {
            console.log(`[RAG] 🪶 ${changed} appearance dossier(s) marked as worth revisiting`);
        }
    } catch (error) {
        rethrowResourcePause(error);
        console.warn('[RAG] ⚠️ Could not mark appearance dossiers stale:', (error as Error).message);
    }
}
