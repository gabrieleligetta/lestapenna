/**
 * Keeping a fragment's vector describing the words the fragment actually holds.
 *
 * An embedding describes the text it was computed from. Several paths rewrite a card's
 * content — a rename moving a stamped mention, a merge folding two cards into one timeline —
 * and leaving the old vector behind is invisible from the outside: the hybrid search still
 * finds the fragment lexically, because FTS is kept in step by a trigger on `content`. Only
 * the semantic half quietly answers from words that are no longer there.
 *
 * It lives here rather than in a repository because it needs the AI layer, and rather than
 * in `entityRename` because a merge is not a rename and should not have to import one.
 */

import { db, knowledgeRepository } from '../db';
import { embedTexts } from '../bard/llm/embeddings';
import { campaignEmbeddingModel } from '../bard/ai/embeddings';
import { scopeForCampaign } from '../bard/ai/scope';
import { logger } from '../utils/logger';

const log = logger('RagVectors');

/**
 * Recomputes the vectors of the given fragments.
 *
 * Best-effort by design: every caller has already committed the change that made the text
 * move, and a provider that cannot be reached must not turn a saved merge or a saved rename
 * into an error. The text is right either way; the vector catches up on the next pass.
 */
export async function reembedFragments(campaignId: number, ids: number[]): Promise<number> {
    if (ids.length === 0) return 0;
    try {
        const rows = db.prepare(
            `SELECT id, content FROM knowledge_fragments WHERE id IN (${ids.map(() => '?').join(',')})`,
        ).all(...ids) as Array<{ id: number; content: string }>;
        if (rows.length === 0) return 0;

        const vectors = await embedTexts(rows.map(row => row.content), scopeForCampaign(campaignId));
        const rebuilt = rows
            .map((row, index) => ({ id: row.id, vector: vectors[index] }))
            .filter((entry): entry is { id: number; vector: number[] } => Array.isArray(entry.vector));
        if (rebuilt.length === 0) {
            log.warn(`${rows.length} fragments asked for a vector and the provider returned none`, { campaignId });
            return 0;
        }

        knowledgeRepository.applyReindexedVectors(
            campaignId, campaignEmbeddingModel(campaignId), rebuilt[0].vector.length, rebuilt,
        );
        // Named, not counted: the ids are the only way anybody can go back and check, or
        // reindex exactly these, and a partial answer from a provider is invisible otherwise.
        log.info(`${rebuilt.length}/${rows.length} vectors recomputed`,
            { campaignId, fragments: rebuilt.map(entry => entry.id).join(',') });
        if (rebuilt.length < rows.length) {
            log.warn(`${rows.length - rebuilt.length} fragments keep a vector that no longer describes them`,
                { campaignId });
        }
        return rebuilt.length;
    } catch (error) {
        // Best-effort by design, but never quiet: the text is committed and correct, and the
        // semantic half of the search is now behind it with nothing else to say so.
        log.warn(`vectors not recomputed for ${ids.length} fragments; the text is correct, the vectors are stale`,
            { campaignId, reason: String(error) });
        return 0;
    }
}

/**
 * The card a consolidation or a merge has just left with stale words.
 *
 * Both `consolidateEntityRagSnapshots` and `mergeEntityRagSnapshots` keep one row, rewrite
 * its content into a timeline and delete the rest. They live in the database layer and
 * cannot reach the AI, so they report a count and nothing else; this finds the row they kept
 * by the same handles the card is identified with.
 */
export function snapshotFragmentIds(campaignId: number, sessionId: string, header: string): number[] {
    return (db.prepare(`
        SELECT id FROM knowledge_fragments
        WHERE campaign_id = ? AND card_kind = ? AND content LIKE ?
    `).all(campaignId, sessionId, `${header}%`) as Array<{ id: number }>).map(row => row.id);
}
