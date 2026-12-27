/**
 * RAG_SYNCED embeds the finalization outbox in batches. The vectors used to
 * live in memory until the last batch, so a failure at batch k bought batches
 * 1..k-1 again on the resume. Each batch is now kept as soon as it is paid.
 */
const embedTexts = jest.fn();
jest.mock('../../../src/bard/llm/embeddings', () => ({
    embedTexts: (...args: unknown[]) => embedTexts(...args),
}));
jest.mock('../../../src/bard/ai/embeddings', () => ({
    resolveEmbedding: async () => ({ provider: 'gemini', model: 'test-embed', dimension: 3, pinned: true, creds: {} }),
    pinEmbeddingModel: jest.fn(),
}));
jest.mock('../../../src/bard/ai/scope', () => ({ scopeForCampaign: () => ({ guildId: 'g' }) }));
jest.mock('../../../src/config', () => ({
    ...jest.requireActual('../../../src/config'),
    loadAiConfig: () => ({ embedding: { batchSize: { gemini: 1 } }, concurrency: {} }),
}));

import { db, campaignRepository, sessionRepository } from '../../../src/db';
import { flushRagStaging } from '../../../src/bard/rag/sync';
import { runWithRagStaging, saveStagedEmbeddings, stagedRagDocuments, stageRagDocument } from '../../../src/bard/rag/staging';

describe('resuming a RAG flush', () => {
    const guildId = `rag-resume-${process.pid}`;
    const sessionId = `rag-resume-session-${process.pid}`;
    let campaignId: number;

    const stage = (content: string, kind: 'session' | 'snapshot' = 'session') =>
        runWithRagStaging(campaignId, sessionId, async () => stageRagDocument({
            campaignId, pipelineSessionId: sessionId, targetSessionId: sessionId, kind, content,
            replaceHeader: kind === 'snapshot' ? 'NPC CARD' : undefined,
            startTimestamp: 1, macro: null, micro: null, npcs: [], entityRefs: kind === 'snapshot' ? ['npc:1'] : [],
        }));

    beforeAll(() => {
        campaignId = campaignRepository.createCampaign(guildId, 'RAG resume');
        sessionRepository.createSession(sessionId, guildId, campaignId);
    });

    afterEach(() => {
        db.prepare('DELETE FROM rag_sync_staging WHERE pipeline_session_id = ?').run(sessionId);
        db.prepare('DELETE FROM knowledge_fragments WHERE session_id = ?').run(sessionId);
        embedTexts.mockReset();
    });

    afterAll(() => {
        db.prepare('DELETE FROM sessions WHERE guild_id = ?').run(guildId);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    it('pays only for the batches an interrupted flush did not finish', async () => {
        await stage('first');
        await stage('second');
        embedTexts.mockResolvedValueOnce([[1, 0, 0]]).mockRejectedValueOnce(new Error('provider 503'));

        await expect(flushRagStaging(campaignId, sessionId)).rejects.toThrow('provider 503');
        expect(stagedRagDocuments(sessionId).find(doc => doc.content === 'first')?.embedding).toEqual([1, 0, 0]);

        embedTexts.mockResolvedValueOnce([[0, 1, 0]]);
        await expect(flushRagStaging(campaignId, sessionId)).resolves.toBe(2);

        expect(embedTexts).toHaveBeenCalledTimes(3);
        expect(embedTexts.mock.calls[2][0]).toEqual(['second']);
        expect(stagedRagDocuments(sessionId)).toEqual([]);
        expect((db.prepare('SELECT COUNT(*) AS n FROM knowledge_fragments WHERE session_id = ?').get(sessionId) as { n: number }).n).toBe(2);
    });

    it('drops a kept vector when the same card is staged again with other words', async () => {
        await stage('old card', 'snapshot');
        const [doc] = stagedRagDocuments(sessionId);
        saveStagedEmbeddings('test-embed', [{ id: doc.id, embedding: [1, 0, 0] }]);

        await stage('old card', 'snapshot');
        expect(stagedRagDocuments(sessionId)[0].embedding).toEqual([1, 0, 0]);

        await stage('new card', 'snapshot');
        expect(stagedRagDocuments(sessionId)[0].embedding).toBeUndefined();
    });
});
