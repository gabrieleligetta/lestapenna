/**
 * The half of the search the cosine cannot do.
 *
 * A campaign asks about a name — «la Dama Pallida», «la Corona di Spine» — and a
 * proper noun is exactly what an embedding flattens: it has no meaning to be
 * close to, so the fragment that actually names it scores no better than four
 * others about the same kind of thing. The old code knew this and answered it
 * with a bonus written by hand (+0,15 on a substring, +0,03 a token), which had
 * no IDF and no length normalisation: a name appearing once in the whole
 * campaign weighed exactly as much as «della».
 *
 * This is the guard on the replacement — BM25 over FTS5, fused with the vector
 * ranking by Reciprocal Rank Fusion. The vectors below are built so the cosine
 * alone puts the right fragment LAST: if the fusion stops working, this test is
 * what says so.
 */

const mockEmbedText: any = jest.fn();
jest.mock('../../../src/bard/llm/embeddings', () => ({
    embedText: (...args: unknown[]) => mockEmbedText(...args),
    embedTexts: jest.fn(),
}));

import { searchKnowledge } from '../../../src/bard/rag/search';
import { wipeDatabase } from '../../../src/db/maintenance';
import { createCampaign, insertKnowledgeFragment } from '../../../src/db';
import { campaignEmbeddingModel } from '../../../src/bard/ai/embeddings';
import { knowledgeRepository } from '../../../src/db';
import { initDatabase } from '../../../src/db/schema';
import { db } from '../../../src/db/client';

let campaignId: number;
let model: string;

/** The query's vector: the axis every fragment is scored against. */
const QUERY_VECTOR = [1, 0, 0];

beforeEach(() => {
    wipeDatabase();
    campaignId = createCampaign('gilda-hybrid', 'Il Giudizio di Caelum');
    model = campaignEmbeddingModel(campaignId);
    mockEmbedText.mockReset();
    mockEmbedText.mockResolvedValue(QUERY_VECTOR);
});

/** A fragment whose distance from the query is decided here, not by a model. */
function fragment(content: string, vector: number[], order: number): void {
    insertKnowledgeFragment(campaignId, 'SESSION_1', content, vector, model, order);
}

describe('hybrid retrieval', () => {
    it('finds the fragment that names the thing, where the cosine buried it last', async () => {
        // Four decoys pointing straight at the query, and the answer pointing away.
        fragment('Il gruppo discute a lungo su reliquie e antichi manufatti magici.', [1, 0, 0], 1);
        fragment('Si parla per ore su oggetti magici trovati nelle rovine.', [0.99, 0.14, 0], 2);
        fragment('Le reliquie del tempio vengono catalogate dai chierici.', [0.98, 0.2, 0], 3);
        fragment('Un dibattito sui manufatti arcani occupa la serata.', [0.97, 0.24, 0], 4);
        fragment('Vaelith consegna la Corona di Spine al Custode.', [0, 1, 0], 5);

        const results = await searchKnowledge(campaignId, 'Corona di Spine', 1);

        // One hit asked for; neighbour expansion may add its adjacent chunks, so what
        // is asserted is that the named fragment is among them — with the cosine
        // alone it ranked fifth of five and a limit of one could never reach it.
        expect(results.join('\n')).toContain('Corona di Spine');
    });

    it('still answers when the question has no word to match on', async () => {
        // A query of pure stopwords produces no BM25 list at all: the vector ranking
        // is then the whole answer, which is the behaviour this file had before.
        fragment('Vaelith consegna la Corona di Spine al Custode.', [1, 0, 0], 1);

        const results = await searchKnowledge(campaignId, 'e', 1);

        expect(results.join('\n')).toContain('Corona di Spine');
    });
});

describe('the index of a database that had fragments before it had an index', () => {
    it('is filled by the migration, instead of staying empty and silent', () => {
        // The pre-migration shape, exactly: rows in the table, no FTS anywhere.
        for (const name of ['insert', 'delete', 'update']) {
            db.exec(`DROP TRIGGER IF EXISTS trg_knowledge_fts_${name}`);
        }
        db.exec('DROP TABLE IF EXISTS knowledge_fts');
        fragment('Vaelith consegna la Corona di Spine al Custode.', [1, 0, 0], 1);

        initDatabase();

        // The first version of this migration compared `COUNT(*) FROM knowledge_fts`
        // with the fragment count. On an external-content table that count is
        // answered by the CONTENT table, so it always matched, the rebuild never
        // ran, and production carried an empty index whose only symptom was a
        // lexical half that silently contributed nothing.
        expect(knowledgeRepository.searchFragmentIdsByText('Corona', 5)).toHaveLength(1);
    });
});
