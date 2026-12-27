/**
 * The place written on a memory fragment, and when there isn't one.
 *
 * Ingestion used to stamp `location_updates[0]` — the first place act one described — onto
 * every chunk of the evening, three hours and two rooms later included. That column is not
 * decoration: `rag/search.ts` adds a ranking bonus to a fragment whose place matches where
 * the party is standing now, so a place that is wrong for most of the session is a boost
 * fired on the wrong scenes.
 *
 * The places pass has already written the evening's real cut into `location_history` by the
 * time this runs, so the question goes there. One place, one answer; more than one, no
 * answer — until a chunk can say which act it belongs to, `NULL` is the honest column.
 */
const embedText = jest.fn().mockResolvedValue([0.1, 0.2, 0.3]);
const embedTexts = jest.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3]));
jest.mock('../../../../src/bard/llm/embeddings', () => ({
    embedText: (...args: unknown[]) => embedText(...args),
    embedTexts: (...args: unknown[]) => embedTexts(...(args as [string[]])),
}));
jest.mock('../../../../src/bard/ai/embeddings', () => ({
    resolveEmbedding: jest.fn().mockResolvedValue({ provider: 'ollama', model: 'test-embed', dimension: 3, pinned: true }),
    pinEmbeddingModel: jest.fn(),
}));

import { db } from '../../../../src/db/client';
import { initDatabase } from '../../../../src/db/schema';
import { ingestSessionComplete } from '../../../../src/bard/rag/ingest';
import { seedPlace } from '../../../fixtures/entities';

const SUMMARY = 'Il gruppo attraversò il dedalo e nessuno disse altro per un poco. '
    + 'La sala era buia, e la lanterna di Kanuii illuminava soltanto le proprie mani.';

/** What the analyst reported, which is what this used to be read from. */
const ANALYST = { summary: SUMMARY, location_updates: [{ macro: 'Pestum', micro: 'Nosocomio', description: 'x' }] };

describe('the place on a session fragment', () => {
    beforeAll(() => initDatabase());

    beforeEach(() => {
        jest.clearAllMocks();
        for (const table of ['knowledge_fragments', 'location_history', 'sessions', 'campaigns']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare("INSERT INTO campaigns (id, guild_id, name) VALUES (2, 'g1', 'Caelum')").run();
        db.prepare("INSERT INTO sessions (session_id, campaign_id) VALUES ('s1', 2)").run();
    });

    const visited = (macro: string, micro: string, at: number) =>
        db.prepare(`INSERT INTO location_history (campaign_id, macro_location, micro_location, location_id, session_id, timestamp)
            VALUES (2, ?, ?, ?, 's1', ?)`).run(macro, micro, seedPlace(2, macro, micro).id, at);

    const places = () => db.prepare('SELECT DISTINCT macro_location AS macro, micro_location AS micro FROM knowledge_fragments')
        .all() as Array<{ macro: string | null; micro: string | null }>;

    it('is the place, when the evening happened in one', async () => {
        visited('Famine', 'Rifugio', 1000);

        await ingestSessionComplete('s1', ANALYST as never);

        expect(places()).toEqual([{ macro: 'Famine', micro: 'Rifugio' }]);
    });

    it('survives a session that left a room and came back to it', async () => {
        // Three entries, one place: the question is about places, not about rows.
        visited('Famine', 'Rifugio', 1000);
        visited('Famine', 'Rifugio', 2000);

        await ingestSessionComplete('s1', ANALYST as never);

        expect(places()).toEqual([{ macro: 'Famine', micro: 'Rifugio' }]);
    });

    it('is nothing, when the evening moved', async () => {
        // The old rule would have written «Pestum | Nosocomio» — the analyst's first
        // paragraph — onto the chunks set in the second place as well.
        visited('Pestum', 'Nosocomio', 1000);
        visited('Caelum', 'Palazzo Imperiale', 2000);

        await ingestSessionComplete('s1', ANALYST as never);

        expect(places()).toEqual([{ macro: null, micro: null }]);
    });

    it('is nothing, when the places pass never ran', async () => {
        await ingestSessionComplete('s1', ANALYST as never);

        expect(places()).toEqual([{ macro: null, micro: null }]);
    });
});
