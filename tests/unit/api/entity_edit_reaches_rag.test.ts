/**
 * An edit saved from the web has to reach the card the Bard answers from — and if it cannot
 * reach it today, something has to be left behind that brings the cron back for it tomorrow.
 *
 * That second half is the reason this file exists. The design is written down in
 * `entity-crud.service.ts`: the save rewrites the card at once, and `rag_sync_needed` is the
 * fallback for when that rewrite cannot happen. Every layer was tested, and the fallback did
 * not work at all — three write paths never raised the flag, and the ones that did had it
 * lowered again by a card that was never written, because an embedding failure is swallowed
 * deep in `ingestText` and every caller read that silence as success.
 *
 * So what is asserted here is the whole chain and nothing in between: the words go in at the
 * service, the words come out of `knowledge_fragments`. The only thing mocked is the network
 * call to the embedding provider, which is also the thing turned off on purpose in the second
 * half of each case.
 */
const embedText = jest.fn(async () => [0.1, 0.2, 0.3]);
jest.mock('../../../src/bard/llm/embeddings', () => ({
    embedText: (...args: unknown[]) => embedText(...(args as [])),
    embedTexts: jest.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3])),
}));
jest.mock('../../../src/bard/ai/embeddings', () => ({
    resolveEmbedding: jest.fn(async () => ({ model: 'test', dimension: 3, pinned: true })),
    pinEmbeddingModel: jest.fn(),
    campaignEmbeddingModel: () => 'test',
}));
// No model is asked anything on this path, and a test that could accidentally call one would
// be hiding the fact.
jest.mock('../../../src/bard/bio', () => ({ generateBio: jest.fn(), generateBioBatch: jest.fn() }));

import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { EntityCrudService } from '../../../src/api/campaigns/crud/entity-crud.service';
import { RagSweepService } from '../../../src/api/campaigns/ragSweep.service';
import { projectEntity } from '../../../src/api/campaigns/crud/entity-crud.projection';
import { ENTITY_GRAPH } from '../../../src/services/entityGraph';
import type { CrudEntityType, CrudRow } from '../../../src/api/campaigns/crud/entity-crud.registry';
import type { AiJobRow } from '../../../src/db/repositories/AiJobRepository';
import { setFactionMember } from '../../../src/api/campaigns/factionMembers';

const CAMPAIGN = 7;

/** Long enough to clear every family's floor: the atlas wants 50, a PC sheet 100. */
const BEFORE = 'Una sala lunga e bassa, con le brande allineate contro il muro e un odore di calce '
    + 'che non copre quello che c\'è sotto. Nessuno dei Reduci ha voluto dormirci.';
const AFTER = 'La sala delle brande è stata svuotata e bruciata dai Reduci, che hanno lasciato '
    + 'sul muro un segno di gesso per chi verrà dopo di loro a cercarla. Il nome lo hanno scelto loro.';

interface Family {
    type: CrudEntityType;
    create: Record<string, unknown>;
    /** The edit, which must change the words the card is built from. */
    edit: Record<string, unknown>;
}

/**
 * One case per family the registry serves. They differ only in the shape of the create, which
 * is the point: the answer to «does a saved edit reach the memory» must not depend on it.
 */
const FAMILIES: Family[] = [
    { type: 'npcs', create: { name: 'Miccia', description: BEFORE }, edit: { description: AFTER } },
    {
        type: 'locations',
        create: { macro_location: 'Pestum', micro_location: 'Nosocomio', description: BEFORE },
        edit: { description: AFTER },
    },
    { type: 'factions', create: { name: 'Reduci', description: BEFORE }, edit: { description: AFTER } },
    {
        type: 'quests',
        create: { title: 'Svuotare il Nosocomio', description: BEFORE, status: 'OPEN', type: 'MAJOR' },
        edit: { description: AFTER },
    },
    { type: 'inventory', create: { item_name: 'Segno di gesso', description: BEFORE }, edit: { description: AFTER } },
    { type: 'artifacts', create: { name: 'Lanterna cieca', description: BEFORE }, edit: { description: AFTER } },
    { type: 'bestiary', create: { name: 'Larva umanoide', description: BEFORE }, edit: { description: AFTER } },
    { type: 'timeline', create: { description: BEFORE }, edit: { description: AFTER } },
];

const crud = new EntityCrudService();
const sweep = new RagSweepService();

/** Whatever the memory currently holds for this campaign, as one blob to search. */
const memory = (): string =>
    (db.prepare('SELECT content FROM knowledge_fragments WHERE campaign_id = ?')
        .all(CAMPAIGN) as Array<{ content: string }>)
        .map(row => row.content).join('\n');

const flagOf = (type: CrudEntityType, row: CrudRow): number | undefined =>
    (db.prepare(`SELECT rag_sync_needed FROM ${ENTITY_GRAPH[type].table} WHERE id = ?`)
        .get(row.id) as { rag_sync_needed: number } | undefined)?.rag_sync_needed;

describe('an edit saved from the web reaches the memory, or leaves word for the cron', () => {
    beforeAll(() => initDatabase());

    beforeEach(() => {
        jest.clearAllMocks();
        embedText.mockResolvedValue([0.1, 0.2, 0.3]);
        for (const table of [
            'knowledge_fragments', 'npc_dossier', 'location_atlas', 'factions', 'quests',
            'quest_history', 'inventory', 'artifacts', 'bestiary', 'world_history', 'campaigns',
            'faction_affiliations', 'faction_history',
        ]) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare("INSERT INTO campaigns (id, guild_id, name) VALUES (?, 'g1', 'Caelum')").run(CAMPAIGN);
    });

    describe.each(FAMILIES)('$type', ({ type, create, edit }) => {
        it('keeps a failed creation pending until the sweep can write its first card', async () => {
            embedText.mockRejectedValue(new Error('ECONNREFUSED'));
            const created = await crud.create(type, CAMPAIGN, create);

            expect(memory()).toBe('');
            expect(flagOf(type, created)).toBe(1);

            embedText.mockResolvedValue([0.1, 0.2, 0.3]);
            await sweep.run({ campaign_id: CAMPAIGN } as AiJobRow);

            expect(memory()).toContain(BEFORE);
            expect(flagOf(type, created)).toBe(0);
        });

        it('writes the new words into the card straight away', async () => {
            const created = await crud.create(type, CAMPAIGN, create);
            const updated = await crud.update(type, CAMPAIGN, String(created.short_id), edit);

            expect(memory()).toContain(AFTER);
            // Written, so nothing is owed: a flag left up here is an hourly pass rewriting a
            // card that is already correct, and buying the embedding again every time.
            expect(flagOf(type, updated)).toBe(0);
        });

        it('leaves the entity waiting when the provider will not answer, and the sweep finishes the job', async () => {
            const created = await crud.create(type, CAMPAIGN, create);

            embedText.mockRejectedValue(new Error('ECONNREFUSED'));
            const updated = await crud.update(type, CAMPAIGN, String(created.short_id), edit);

            // The save itself never fails on the memory: the words are in the database.
            expect(String(updated.description)).toContain(AFTER);
            expect(memory()).not.toContain(AFTER);
            // And this is the whole point. Without it there is nothing left in the system that
            // knows this entity is out of date, and the card stays wrong for ever.
            expect(flagOf(type, updated)).toBe(1);

            embedText.mockResolvedValue([0.1, 0.2, 0.3]);
            await sweep.run({ campaign_id: CAMPAIGN } as AiJobRow);

            expect(memory()).toContain(AFTER);
            expect(flagOf(type, updated)).toBe(0);
        });
    });

    /**
     * Who owns the prose, decided by the person saving rather than by the act of saving.
     *
     * Every repository raises `is_manual` and copies the description into `manual_description`
     * when a write says a human did it, and the web CRUD said so on every save — so correcting
     * a typo took the entity away from the model for good, with no indication and no route back.
     * The DM who reported it types NPC names in mid-session precisely so the pipeline will fill
     * them in, which is the case that hurts most.
     */
    describe('who owns the description', () => {
        const proseOf = (row: CrudRow) => (db.prepare(
            'SELECT manual_description FROM npc_dossier WHERE id = ?',
        ).get(row.id) as { manual_description: string | null }).manual_description;

        const rowFlagOf = (row: CrudRow) => (db.prepare(
            'SELECT is_manual FROM npc_dossier WHERE id = ?',
        ).get(row.id) as { is_manual: number }).is_manual;

        it('leaves it to the model unless the person saving says otherwise', async () => {
            const npc = await crud.create('npcs', CAMPAIGN, { name: 'Miccia', description: BEFORE });

            expect(proseOf(npc)).toBeNull();
        });

        it('protects it when they do say so', async () => {
            const npc = await crud.create('npcs', CAMPAIGN, {
                name: 'Miccia', description: BEFORE, description_is_manual: true,
            });

            expect(proseOf(npc)).toBe(BEFORE);
        });

        it('hands it back to the model when the protection is taken off', async () => {
            // The direction that had no route at all: `restoreManualDescription` exists and
            // does the opposite, and nothing anywhere set `manual_description` back to NULL.
            const npc = await crud.create('npcs', CAMPAIGN, {
                name: 'Miccia', description: BEFORE, description_is_manual: true,
            });

            const updated = await crud.update('npcs', CAMPAIGN, String(npc.short_id), {
                description: AFTER, description_is_manual: false,
            });

            expect(proseOf(updated)).toBeNull();
        });

        it('never lowers `is_manual`, which is a claim about the row and not the prose', async () => {
            // The distinction that matters: `$rebuild` reads `is_manual` to skip an entity
            // *whole* (`WHERE COALESCE(is_manual, 0) = 0`). A checkbox that says «let the AI
            // keep this description» must not, as a side effect, make the record itself
            // eligible for a wholesale rebuild.
            const npc = await crud.create('npcs', CAMPAIGN, {
                name: 'Miccia', description: BEFORE, description_is_manual: true,
            });
            expect(rowFlagOf(npc)).toBe(1);

            const updated = await crud.update('npcs', CAMPAIGN, String(npc.short_id), {
                description: AFTER, description_is_manual: false,
            });

            expect(proseOf(updated)).toBeNull();
            expect(rowFlagOf(updated)).toBe(1);
        });

        it('does not touch the ownership when the save carries no description', async () => {
            // Editing the status of a hand-written entity must not quietly release its prose.
            const npc = await crud.create('npcs', CAMPAIGN, {
                name: 'Miccia', description: BEFORE, description_is_manual: true,
            });

            const updated = await crud.update('npcs', CAMPAIGN, String(npc.short_id), { status: 'DEAD' });

            expect(proseOf(updated)).toBe(BEFORE);
        });

        it('says so in what it returns, so the editor can show it', async () => {
            // Nothing was in any projection, so the modal could not read the state it was
            // silently changing — and it is a derived answer, not the column: shipping
            // `manual_description` would be the same text twice.
            const npc = await crud.create('npcs', CAMPAIGN, {
                name: 'Miccia', description: BEFORE, description_is_manual: true,
            });

            expect(projectEntity('npcs', npc)).toMatchObject({ description_is_manual: true });
            expect(projectEntity('npcs', npc)).not.toHaveProperty('manual_description');
        });
    });

    it('a creation nobody could embed is picked up by the sweep too', async () => {
        // A faction used to be inserted without the column at all, so it fell on the schema
        // default of 0: created, never carded, and invisible to the one pass that looks.
        embedText.mockRejectedValue(new Error('ECONNREFUSED'));
        const created = await crud.create('factions', CAMPAIGN, { name: 'Reduci', description: BEFORE });

        expect(flagOf('factions', created)).toBe(1);

        embedText.mockResolvedValue([0.1, 0.2, 0.3]);
        await sweep.run({ campaign_id: CAMPAIGN } as AiJobRow);

        expect(memory()).toContain(BEFORE);
    });
    it('a membership set by hand leaves the faction for the sweep, whose card names members and places', async () => {
        const faction = await crud.create('factions', CAMPAIGN, { name: 'Culto di Tyr', description: BEFORE });
        const npc = await crud.create('npcs', CAMPAIGN, { name: 'Antoine', description: BEFORE });
        const place = await crud.create('locations', CAMPAIGN, { macro_location: 'Caelum', micro_location: 'Ateneo', description: BEFORE });
        await sweep.run({ campaign_id: CAMPAIGN } as AiJobRow);
        expect(flagOf('factions', faction)).toBe(0);

        const row = db.prepare('SELECT * FROM factions WHERE id = ?').get(faction.id) as never;
        setFactionMember(CAMPAIGN, row, { entityType: 'npc', shortId: npc.short_id, role: 'LEADER' });
        setFactionMember(CAMPAIGN, row, { entityType: 'location', shortId: place.short_id, role: 'HQ' });
        expect(flagOf('factions', faction)).toBe(1);

        await sweep.run({ campaign_id: CAMPAIGN } as AiJobRow);
        expect(memory()).toContain('NPC MEMBERS: Antoine (LEADER)');
        expect(memory()).toContain('PLACES: Caelum | Ateneo (HQ)');
    });
});
