/**
 * Who a memory fragment says it is about.
 *
 * Ingestion stamps `[ENTITIES: Vierre [#tncte], …]` onto each chunk so that searching a name
 * finds the scene. Two rules govern which names go on, and the campaign taught both of them.
 *
 * The prose is a transcript, so a paladin filed as «Vierre» is called «Vier» all evening and
 * a full-name match stamps nobody — which is why aliases are read. And a substring match
 * stamps the wrong person: «Pier» is one of Vierre's aliases and «Piero» is a player
 * character, and on production «Pier» occurs inside 67 fragments but as a word in 6. Sixty-one
 * scenes about somebody else.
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

/** Enough prose for the chunker to keep it: it drops anything under 50 characters. */
const scene = (text: string) => `${text} La sala era buia e nessuno disse altro per un poco.`;

describe('a chunk is stamped with who it is actually about', () => {
    beforeAll(() => initDatabase());

    beforeEach(() => {
        jest.clearAllMocks();
        for (const table of ['knowledge_fragments', 'npc_dossier', 'sessions', 'campaigns']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare("INSERT INTO campaigns (id, guild_id, name) VALUES (2, 'g1', 'Caelum')").run();
        db.prepare("INSERT INTO sessions (session_id, campaign_id) VALUES ('s1', 2)").run();
        db.prepare(`INSERT INTO npc_dossier (campaign_id, name, description, short_id, aliases)
            VALUES (2, 'Vierre', 'un paladino', 'tncte', 'Vier,Pier')`).run();
    });

    const stamped = () => (db.prepare('SELECT content FROM knowledge_fragments').all() as Array<{ content: string }>)
        .map(row => row.content).join('\n');

    async function ingest(summary: string) {
        await ingestSessionComplete('s1', { summary, present_npcs: ['Vierre'] } as never);
    }

    it('stamps the subject when the prose uses an alias instead of the filed name', async () => {
        // The transcript calls him «Vier» all evening; the sheet says «Vierre».
        await ingest(scene('Vier scattò in avanti e afferrò il polso del warlock.'));

        expect(stamped()).toContain('[#tncte]');
    });

    it('does not stamp him onto a scene about Piero', async () => {
        // «Pier» is his alias and «Piero» is a player character. This is the sixty-one.
        await ingest(scene('Piero aprì la cassa e tirò fuori le bottiglie una a una.'));

        expect(stamped()).not.toContain('[#tncte]');
    });

    it('stamps the subject when the prose uses the name on the sheet', async () => {
        await ingest(scene('Vierre recitò il capitolo finale del Libro di Tyr.'));

        expect(stamped()).toContain('[#tncte]');
    });

    it('reads an accented name to its real end', async () => {
        // `\b` would treat «Remì» as ending after «Rem», so the boundary has to know letters.
        db.prepare(`INSERT INTO npc_dossier (campaign_id, name, description, short_id)
            VALUES (2, 'Remì', 'un ragazzino', 'nj4gw')`).run();
        await ingestSessionComplete('s1', {
            summary: scene('Remì rise mentre Tommy lo sollevava sulle spalle.'),
            present_npcs: ['Remì'],
        } as never);

        expect(stamped()).toContain('[#nj4gw]');
    });
});
