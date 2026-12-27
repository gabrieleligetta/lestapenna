/**
 * Event ingestion is append-only, and a replayed finalization ingests the same
 * text again. Identical content for the same session is the same event: it must
 * cost neither a second embedding call nor a second fragment competing with the
 * first in every search.
 */

const embedText = jest.fn().mockResolvedValue(new Array(8).fill(0.1));
jest.mock('../../../src/bard/llm/embeddings', () => ({
    embedText: (...args: unknown[]) => embedText(...args),
    embedTexts: jest.fn(),
}));
jest.mock('../../../src/bard/ai/embeddings', () => ({
    resolveEmbedding: () => ({ model: 'test-embed', dimension: 8 }),
    pinEmbeddingModel: jest.fn(),
}));

import { randomUUID as uuidv4 } from 'crypto';
import { db, campaignRepository, sessionRepository } from '../../../src/db';
import { ingestGenericEvent } from '../../../src/bard/rag/ingest';

describe('replayed RAG ingestion', () => {
    const guildId = `rag-replay-${process.pid}`;
    const sessionId = uuidv4();
    let campaignId: number;

    beforeAll(() => {
        campaignId = campaignRepository.createCampaign(guildId, 'RAG replay');
        sessionRepository.createSession(sessionId, guildId, campaignId);
    });

    afterAll(() => {
        db.prepare('DELETE FROM knowledge_fragments WHERE campaign_id = ?').run(campaignId);
        db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    it('keeps one fragment and pays for one embedding when the same event is ingested twice', async () => {
        await ingestGenericEvent(campaignId, sessionId, '[LOG] The bridge fell', [], 1);
        await ingestGenericEvent(campaignId, sessionId, '[LOG] The bridge fell', [], 1);

        expect(embedText).toHaveBeenCalledTimes(1);
        expect(db.prepare('SELECT COUNT(*) AS n FROM knowledge_fragments WHERE session_id = ?')
            .get(sessionId)).toEqual({ n: 1 });
    });

    it('still ingests a genuinely different event in the same session', async () => {
        await ingestGenericEvent(campaignId, sessionId, '[LOG] The gate opened', [], 1);

        expect(db.prepare('SELECT COUNT(*) AS n FROM knowledge_fragments WHERE session_id = ?')
            .get(sessionId)).toEqual({ n: 2 });
    });
});
