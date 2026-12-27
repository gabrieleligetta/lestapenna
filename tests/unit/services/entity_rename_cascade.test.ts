/**
 * A rename has to take the memory with it.
 *
 * Deleting an entity already drags everything that names it along; renaming one moved the
 * row and its history and left the RAG behind. Measured in production: «Pestum | Livelli di
 * Superficie» became «Pestum | Sala Degenze con cratere», and six memory fragments plus the
 * official card kept the old name — so the Bard went on answering about a place the atlas
 * no longer had, and nothing reported it.
 */
const rebuildAtlasCard = jest.fn().mockResolvedValue(true);
jest.mock('../../../src/bard/sync/atlas', () => ({
    rebuildAtlasCard: (...args: unknown[]) => rebuildAtlasCard(...args),
}));

const rebuildNpcCard = jest.fn().mockResolvedValue(true);
jest.mock('../../../src/bard/sync/npc', () => ({
    rebuildNpcCard: (...args: unknown[]) => rebuildNpcCard(...args),
}));

const rebuildCharacterCard = jest.fn().mockResolvedValue(true);
jest.mock('../../../src/bard/sync/character', () => ({
    rebuildCharacterCard: (...args: unknown[]) => rebuildCharacterCard(...args),
}));

const rebuildFactionCard = jest.fn().mockResolvedValue(true);
jest.mock('../../../src/bard/sync/faction', () => ({
    rebuildFactionCard: (...args: unknown[]) => rebuildFactionCard(...args),
}));

const embedTexts = jest.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3]));
jest.mock('../../../src/bard/llm/embeddings', () => ({
    embedTexts: (...args: unknown[]) => embedTexts(...(args as [string[]])),
}));
jest.mock('../../../src/bard/ai/embeddings', () => ({ campaignEmbeddingModel: () => 'test' }));
jest.mock('../../../src/bard/ai/scope', () => ({ scopeForCampaign: () => ({ guildId: 'g1', campaignId: 2 }) }));

import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { renameEntityCascade } from '../../../src/services/entityRename';

const BEFORE = { id: 4, macro_location: 'Pestum', micro_location: 'Livelli di Superficie' } as never;
const AFTER = { id: 4, macro_location: 'Pestum', micro_location: 'Sala Degenze con cratere' } as never;

describe('renaming a place moves what the memory holds', () => {
    beforeAll(() => initDatabase());

    beforeEach(() => {
        jest.clearAllMocks();
        for (const table of [
            'knowledge_fragments', 'recordings', 'sessions', 'characters', 'character_history',
            'artifacts', 'quests', 'quest_history', 'campaigns',
        ]) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare("INSERT INTO campaigns (id, guild_id, name) VALUES (2, 'g1', 'Caelum')").run();
        db.prepare("INSERT INTO sessions (session_id, campaign_id) VALUES ('s1', 2)").run();
    });

    /** A memory fragment tagged with the place it happened in. */
    function fragment(macro: string, micro: string, content = 'qualcosa accadde') {
        db.prepare(`INSERT INTO knowledge_fragments
            (campaign_id, session_id, content, embedding_model, vector_dimension, start_timestamp, macro_location, micro_location)
            VALUES (2, 's1', ?, 'test', 3, 1000, ?, ?)`).run(content, macro, micro);
    }

    it('repoints every fragment that carried the old name', async () => {
        fragment('Pestum', 'Livelli di Superficie');
        fragment('Pestum', 'Livelli di Superficie');
        fragment('Pestum', 'Nosocomio');

        const report = await renameEntityCascade(2, 'locations', BEFORE, AFTER);

        expect(report.fragments_repointed).toBe(2);
        const left = db.prepare(
            "SELECT COUNT(*) n FROM knowledge_fragments WHERE micro_location = 'Livelli di Superficie'",
        ).get() as { n: number };
        expect(left.n).toBe(0);
        // The neighbour is not touched: a rename moves one place, not a region.
        const other = db.prepare(
            "SELECT COUNT(*) n FROM knowledge_fragments WHERE micro_location = 'Nosocomio'",
        ).get() as { n: number };
        expect(other.n).toBe(1);
    });

    it('writes the card again under the new name, without asking a model', async () => {
        const report = await renameEntityCascade(2, 'locations', BEFORE, AFTER);

        expect(rebuildAtlasCard).toHaveBeenCalledWith(2, 4);
        expect(report.card_rebuilt).toBe(true);
    });

    it('moves an npc name inside the lists that spell it out', async () => {
        // `associated_npcs` holds names, not references: a fragment listing the old one
        // would answer to nobody after the rename.
        const withNpcs = (names: string[]) => db.prepare(`INSERT INTO knowledge_fragments
            (campaign_id, session_id, content, embedding_model, vector_dimension, start_timestamp, associated_npcs)
            VALUES (2, 's1', 'parlarono a lungo', 'test', 3, 1000, ?)`).run(JSON.stringify(names));
        withNpcs(['Pier', 'Helena']);
        withNpcs(['Pierluigi']);

        const report = await renameEntityCascade(
            2, 'npcs', { id: 9, name: 'Pier' } as never, { id: 9, name: 'Vierre' } as never,
        );

        expect(report.fragments_repointed).toBe(1);
        const lists = (db.prepare('SELECT associated_npcs a FROM knowledge_fragments ORDER BY id').all() as { a: string }[])
            .map(row => JSON.parse(row.a));
        expect(lists[0]).toEqual(['Vierre', 'Helena']);
        // «Pier» must not turn «Pierluigi» into «Vierreluigi».
        expect(lists[1]).toEqual(['Pierluigi']);
        expect(rebuildNpcCard).toHaveBeenCalledWith(2, 9);
    });

    it('brings the name frozen beside the short id up to date', async () => {
        // Ingestion stamps `[ENTITIES: Vier [#tncte]]` onto the chunk so a search for the
        // name finds the scene. The id is stable, the name is not.
        const mention = (text: string) => db.prepare(`INSERT INTO knowledge_fragments
            (campaign_id, session_id, content, embedding_model, vector_dimension, start_timestamp)
            VALUES (2, 's1', ?, 'test', 3, 1000)`).run(text);
        mention('Il paladino scattò in avanti.\n\n[ENTITIES: Antoine [#qzbkk], Vier [#tncte]]');
        mention('Vier pregava a pochi metri.\n\n[ENTITIES: Antoine [#qzbkk]]');

        const report = await renameEntityCascade(
            2, 'npcs',
            { id: 9, name: 'Vier', short_id: 'tncte' } as never,
            { id: 9, name: 'Vierre', short_id: 'tncte' } as never,
        );

        expect(report.mentions_renamed).toBe(1);
        const texts = (db.prepare('SELECT content c FROM knowledge_fragments ORDER BY id').all() as { c: string }[])
            .map(row => row.c);
        expect(texts[0]).toContain('Vierre [#tncte]');
        // The prose is what the table said that evening and is not rewritten: only the
        // stamped pair carries the id that makes the replacement safe.
        expect(texts[1]).toContain('Vier pregava');
        expect(texts[1]).not.toContain('Vierre pregava');
    });

    it('covers a player character, whose card is rebuilt by the sheet it belongs to', async () => {
        // The family with the least holding a rename together: no reference column on its
        // history, and a card addressed by `associated_npcs LIKE '%name%'`.
        db.prepare(`INSERT INTO knowledge_fragments
            (campaign_id, session_id, content, embedding_model, vector_dimension, start_timestamp, associated_npcs)
            VALUES (2, 's1', 'la sua storia', 'test', 3, 1000, ?)`).run(JSON.stringify(['Glaedr']));

        const report = await renameEntityCascade(
            2, 'characters',
            { id: 3, character_name: 'Glaedr', short_id: 'aaa11' } as never,
            { id: 3, character_name: 'Glaedr il Verde', short_id: 'aaa11' } as never,
        );

        expect(report.fragments_repointed).toBe(1);
        expect(rebuildCharacterCard).toHaveBeenCalledWith(2, 3);
    });

    it('covers a faction, which the party rename reaches from two different doors', async () => {
        const report = await renameEntityCascade(
            2, 'factions',
            { id: 5, name: 'Reduci', short_id: 'bbb22' } as never,
            { id: 5, name: 'I Reduci di Caelum', short_id: 'bbb22' } as never,
        );

        expect(rebuildFactionCard).toHaveBeenCalledWith(2, 5);
        expect(report.card_rebuilt).toBe(true);
    });

    it('recomputes the vector of a fragment whose words it changed', async () => {
        // An embedding describes the text it was computed from. Rewriting the mention and
        // leaving the old vector degrades the semantic half of the search silently — the
        // lexical half keeps working, which is exactly why nobody would notice.
        db.prepare(`INSERT INTO knowledge_fragments
            (campaign_id, session_id, content, embedding_model, vector_dimension, start_timestamp)
            VALUES (2, 's1', 'Il paladino parlò.\n\n[ENTITIES: Vier [#tncte]]', 'test', 3, 1000)`).run();

        await renameEntityCascade(
            2, 'npcs',
            { id: 9, name: 'Vier', short_id: 'tncte' } as never,
            { id: 9, name: 'Vierre', short_id: 'tncte' } as never,
        );

        // Embedded from the NEW text, not the old one.
        expect(embedTexts).toHaveBeenCalledTimes(1);
        expect(embedTexts.mock.calls[0][0][0]).toContain('Vierre [#tncte]');
    });

    it('counts the vectors apart from the rewriting, so a provider outage is visible', async () => {
        // The rewriting is committed and the embedding is best-effort, which is right — a
        // provider that cannot be reached must not fail a rename already written. But the two
        // counts were folded into one number, so «eight mentions moved» read the same whether
        // eight vectors followed or none did, and a fragment whose vector describes words it
        // no longer holds is invisible from outside: FTS is kept in step by a trigger, so it
        // is still found by name, and only the semantic half answers from text that is gone.
        embedTexts.mockRejectedValueOnce(new Error('ECONNREFUSED'));
        db.prepare(`INSERT INTO knowledge_fragments
            (campaign_id, session_id, content, embedding_model, vector_dimension, start_timestamp)
            VALUES (2, 's1', 'Il paladino parlò.\n\n[ENTITIES: Vier [#tncte]]', 'test', 3, 1000)`).run();

        const report = await renameEntityCascade(
            2, 'npcs',
            { id: 9, name: 'Vier', short_id: 'tncte' } as never,
            { id: 9, name: 'Vierre', short_id: 'tncte' } as never,
        );

        expect(report.mentions_renamed).toBe(1);
        expect(report.vectors_recomputed).toBe(0);
        // The text moved regardless: that half is committed and correct.
        expect(db.prepare('SELECT content FROM knowledge_fragments').get())
            .toEqual({ content: expect.stringContaining('Vierre [#tncte]') });
    });

    it('leaves the vectors alone when only metadata moved', async () => {
        // `associated_npcs` and the place columns are not in the embedding and not in the
        // FTS index: rewriting them costs nothing and must not buy an embedding.
        db.prepare(`INSERT INTO knowledge_fragments
            (campaign_id, session_id, content, embedding_model, vector_dimension, start_timestamp, macro_location, micro_location)
            VALUES (2, 's1', 'qualcosa', 'test', 3, 1000, 'Pestum', 'Livelli di Superficie')`).run();

        await renameEntityCascade(2, 'locations', BEFORE, AFTER);

        expect(embedTexts).not.toHaveBeenCalled();
    });

    /**
     * The other half of a rename: the rows in other tables that wrote the name down.
     *
     * `entityGraph.ts` has declared them from the start, and its docstring promised two
     * consumers walking that declaration — the rename that repairs and the check that
     * verifies. Only the check ever did. Each repository moved its own primary history by
     * hand instead, so the families whose repository never got round to it renamed the entity
     * and left the journal behind; `repair-dangling-names.ts` is a list of that happening on
     * production, written out one row at a time by a human.
     */
    describe('and everything else that wrote the name down', () => {
        it('takes a player character\'s journal with it, which nothing else can find again', async () => {
            // The journal follows the sheet by `character_id`; what the rename owes it is the
            // copy of the name each row prints. Before the key, a PC renamed lost its past, its
            // two bars and its bio, all found by name.
            db.prepare(`INSERT INTO characters (id, campaign_id, user_id, character_name, short_id)
                VALUES (1, 2, 'u1', 'Helena', 'hel11')`).run();
            db.prepare(`INSERT INTO character_history (campaign_id, character_id, character_name, session_id, description, event_type)
                VALUES (2, 1, 'Helena', 's1', 'Ha imparato a leggere le maree.', 'SKILL')`).run();
            db.prepare(`INSERT INTO recordings (session_id, user_id, filename, filepath, character_name_snapshot)
                VALUES ('s1', 'u1', 'frag-0.ogg', 'recordings/frag-0.ogg', 'Helena')`).run();

            const report = await renameEntityCascade(
                2, 'characters',
                { id: 1, character_name: 'Helena', short_id: 'hel11' } as never,
                { id: 1, character_name: 'Elena di Vaelor', short_id: 'hel11' } as never,
            );

            expect(report.holders_repointed).toBe(1);
            expect(db.prepare('SELECT character_name FROM character_history').get())
                .toEqual({ character_name: 'Elena di Vaelor' });
            // The recording is a minute book of what the table declared while it was running.
            // Rewriting it would be falsifying it, and the graph says so with `frozen`.
            expect(db.prepare('SELECT character_name_snapshot FROM recordings').get())
                .toEqual({ character_name_snapshot: 'Helena' });
        });

        it('moves the columns on other entities that spell the place out', async () => {
            db.prepare(`INSERT INTO artifacts (campaign_id, name, location_macro, location_micro, short_id)
                VALUES (2, 'Lanterna', 'Pestum', 'Livelli di Superficie', 'art11')`).run();
            db.prepare(`UPDATE campaigns SET current_macro_location = 'Pestum',
                current_micro_location = 'Livelli di Superficie' WHERE id = 2`).run();
            db.prepare(`INSERT INTO recordings (session_id, user_id, filename, filepath, macro_location, micro_location)
                VALUES ('s1', 'u1', 'frag-0.ogg', 'recordings/frag-0.ogg', 'Pestum', 'Livelli di Superficie')`).run();

            const report = await renameEntityCascade(2, 'locations', BEFORE, AFTER);

            expect(report.holders_repointed).toBe(2);
            expect(db.prepare('SELECT location_micro FROM artifacts').get())
                .toEqual({ location_micro: 'Sala Degenze con cratere' });
            expect(db.prepare('SELECT current_micro_location FROM campaigns WHERE id = 2').get())
                .toEqual({ current_micro_location: 'Sala Degenze con cratere' });
            expect(db.prepare('SELECT micro_location FROM recordings').get())
                .toEqual({ micro_location: 'Livelli di Superficie' });
        });

        it('reaches a holder by its reference even when its copy of the name had drifted', async () => {
            // Production: 13 NPCs last seen at a place renamed before the reference existed.
            db.prepare(`INSERT OR REPLACE INTO location_atlas (id, campaign_id, macro_location, micro_location, short_id)
                VALUES (4, 2, 'Pestum', 'Sala Degenze con cratere', 'loc04')`).run();
            db.prepare(`INSERT INTO npc_dossier (campaign_id, name, last_seen_location, short_id)
                VALUES (2, 'Remì', 'Pestum - Livelli', 'npc04')`).run();
            db.prepare("UPDATE npc_dossier SET last_seen_location_id = 4 WHERE short_id = 'npc04'").run();

            await renameEntityCascade(2, 'locations', BEFORE, AFTER);

            expect(db.prepare("SELECT last_seen_location, last_seen_location_id FROM npc_dossier WHERE short_id = 'npc04'").get())
                .toEqual({ last_seen_location: 'Pestum - Sala Degenze con cratere', last_seen_location_id: 4 });
            db.prepare("DELETE FROM npc_dossier WHERE short_id = 'npc04'").run();
            db.prepare('DELETE FROM location_atlas WHERE id = 4').run();
        });

        it('honours the condition that says which family a shared column belongs to', async () => {
            // `artifacts.owner_name` holds a name for three different families and tells them
            // apart by `owner_type`. Without the condition, renaming an NPC would rename the
            // owner of an artifact held by a player character who happens to be a namesake.
            db.prepare(`INSERT INTO artifacts (campaign_id, name, owner_name, owner_type, short_id)
                VALUES (2, 'Lanterna', 'Vier', 'NPC', 'art11')`).run();
            db.prepare(`INSERT INTO artifacts (campaign_id, name, owner_name, owner_type, short_id)
                VALUES (2, 'Corda', 'Vier', 'PC', 'art12')`).run();

            const report = await renameEntityCascade(
                2, 'npcs', { id: 9, name: 'Vier' } as never, { id: 9, name: 'Vierre' } as never,
            );

            expect(report.holders_repointed).toBe(1);
            expect(db.prepare("SELECT owner_name FROM artifacts WHERE owner_type = 'NPC'").get())
                .toEqual({ owner_name: 'Vierre' });
            expect(db.prepare("SELECT owner_name FROM artifacts WHERE owner_type = 'PC'").get())
                .toEqual({ owner_name: 'Vier' });
        });

        it('stays out of another campaign that uses the same name', async () => {
            db.prepare("INSERT INTO campaigns (id, guild_id, name) VALUES (3, 'g1', 'Altrove')").run();
            db.prepare(`INSERT INTO quests (id, campaign_id, title, status, short_id) VALUES (1, 2, 'Indagare', 'OPEN', 'q1111')`).run();
            db.prepare(`INSERT INTO quests (id, campaign_id, title, status, short_id) VALUES (2, 3, 'Indagare', 'OPEN', 'q2222')`).run();
            db.prepare(`INSERT INTO quest_history (campaign_id, entity_id, quest_title, session_id, description, event_type)
                VALUES (2, 1, 'Indagare', 's1', 'Partiti.', 'PROGRESS')`).run();
            db.prepare(`INSERT INTO quest_history (campaign_id, entity_id, quest_title, session_id, description, event_type)
                VALUES (3, 2, 'Indagare', 's1', 'Un altro tavolo.', 'PROGRESS')`).run();

            const report = await renameEntityCascade(
                2, 'quests',
                { id: 1, title: 'Indagare' } as never,
                { id: 1, title: 'Indagare su Pestum' } as never,
            );

            expect(report.holders_repointed).toBe(1);
            expect(db.prepare('SELECT quest_title FROM quest_history WHERE campaign_id = 3').get())
                .toEqual({ quest_title: 'Indagare' });
        });

        it('finds nothing left to do when the repository already moved its own history', async () => {
            // Six families repoint their primary history themselves, inside the write. The pass
            // matches on the old name, which is no longer there — so it is a no-op rather than a
            // second, conflicting opinion, and the two can coexist without anybody choosing.
            db.prepare(`INSERT INTO quests (id, campaign_id, title, status, short_id) VALUES (1, 2, 'Indagare su Pestum', 'OPEN', 'q1111')`).run();
            db.prepare(`INSERT INTO quest_history (campaign_id, entity_id, quest_title, session_id, description, event_type)
                VALUES (2, 1, 'Indagare su Pestum', 's1', 'Partiti.', 'PROGRESS')`).run();

            const report = await renameEntityCascade(
                2, 'quests',
                { id: 1, title: 'Indagare' } as never,
                { id: 1, title: 'Indagare su Pestum' } as never,
            );

            expect(report.holders_repointed).toBe(0);
            expect(db.prepare('SELECT quest_title FROM quest_history').get())
                .toEqual({ quest_title: 'Indagare su Pestum' });
        });
    });

    it('does nothing at all when the name did not change', async () => {
        fragment('Pestum', 'Livelli di Superficie');

        const report = await renameEntityCascade(2, 'locations', BEFORE, BEFORE);

        expect(report).toEqual({
            cards_removed: 0, fragments_repointed: 0, mentions_renamed: 0,
            vectors_recomputed: 0, holders_repointed: 0, card_rebuilt: false,
        });
        expect(rebuildAtlasCard).not.toHaveBeenCalled();
    });
});
