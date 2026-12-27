/**
 * Embeddings as a BLOB (raw Float32) on knowledge_fragments.
 *
 * Invariants:
 *  - insert writes the BLOB (4 bytes × dim) and the round trip preserves the values;
 *  - it is the ONLY copy: the `embedding_json` twin is gone, and nothing writes
 *    the vector out as text any more;
 *  - decodeFragmentVector copies the Buffer (no view over a misaligned pool);
 *  - a row with no usable BLOB answers null, so the caller skips it rather than
 *    scoring against a vector that is not there.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { knowledgeRepository } from '../../../src/db/repositories/KnowledgeRepository';
import { decodeFragmentVector } from '../../../src/bard/rag/search';
import { db } from '../../../src/db';

const GUILD = 'test_knowledge_blob';
const DIM = 8;
let campaignId: number;

function makeVector(seed: number): number[] {
    return Array.from({ length: DIM }, (_, i) => Math.fround(seed + i * 0.25));
}

beforeAll(() => {
    wipeDatabase();
    campaignId = campaignRepository.createCampaign('Knowledge BLOB Campaign', GUILD);
});

describe('insertKnowledgeFragment writes the BLOB', () => {
    test('a 4×dim byte BLOB, identical Float32 roundtrip, and no text twin', () => {
        const vec = makeVector(1);
        knowledgeRepository.insertKnowledgeFragment(campaignId, 'sess-blob-1', 'contenuto', vec, 'nomic-embed-text');

        const row = db.prepare(
            `SELECT embedding FROM knowledge_fragments WHERE campaign_id = ? AND session_id = 'sess-blob-1'`
        ).get(campaignId) as { embedding: Buffer };

        expect(Buffer.isBuffer(row.embedding)).toBe(true);
        expect(row.embedding.length).toBe(4 * DIM);

        // The column that held the same numbers as text is gone: it was 64 KB a
        // row against these 32 bytes, half the production database.
        const columns = (db.prepare('PRAGMA table_info(knowledge_fragments)').all() as Array<{ name: string }>)
            .map(column => column.name);
        expect(columns).not.toContain('embedding_json');

        const decoded = decodeFragmentVector({ embedding: row.embedding })!;
        expect(Array.from(decoded)).toEqual(vec);
    });

    test('replaceSessionKnowledge writes the BLOB on every fragment', () => {
        knowledgeRepository.replaceSessionKnowledge('sess-blob-2', 'nomic-embed-text', [
            { campaignId, content: 'a', embedding: makeVector(2), startTimestamp: 0, macro: null, micro: null, npcs: [], entityRefs: [] },
            { campaignId, content: 'b', embedding: makeVector(3), startTimestamp: 0, macro: null, micro: null, npcs: [], entityRefs: [] }
        ]);
        const rows = db.prepare(
            `SELECT embedding FROM knowledge_fragments WHERE session_id = 'sess-blob-2'`
        ).all() as { embedding: Buffer }[];
        expect(rows).toHaveLength(2);
        for (const r of rows) expect(r.embedding.length).toBe(4 * DIM);
    });
});

describe('decodeFragmentVector', () => {
    test('decodes correctly even from a Buffer with an unaligned byteOffset', () => {
        const vec = makeVector(6);
        const raw = Buffer.from(Float32Array.from(vec).buffer);
        // Simulates better-sqlite3's pool: a Buffer with an odd offset inside a larger buffer
        const pool = Buffer.alloc(raw.length + 3);
        raw.copy(pool, 3);
        const unaligned = pool.subarray(3);
        expect(unaligned.byteOffset % 4).not.toBe(0);

        const decoded = decodeFragmentVector({ embedding: unaligned })!;
        expect(Array.from(decoded)).toEqual(vec);
    });

    test('answers null when there is no usable vector, instead of guessing one', () => {
        // There is no text fallback any more, so «missing» has to be said out
        // loud: the caller skips the fragment, and `npm run reindex_embeddings`
        // is what puts a vector back.
        expect(decodeFragmentVector({ embedding: null })).toBeNull();
        expect(decodeFragmentVector({ embedding: Buffer.alloc(0) })).toBeNull();
        // Not a whole number of Float32s: truncated, not a vector.
        expect(decodeFragmentVector({ embedding: Buffer.alloc(6) })).toBeNull();
    });
});
