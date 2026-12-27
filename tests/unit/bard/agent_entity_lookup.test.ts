import { createAgentTools } from '../../../src/bard/agent/tools';
import { SessionRagIndex } from '../../../src/bard/agent/sessionRag';
import { listNpcs, findNpcByName, getCampaignCharacters, listAtlasEntries, getAtlasHistory, getNpcHistory } from '../../../src/db';

/**
 * The Analyst asks for names the way a person would, and the register holds them the way a person
 * wrote them. Between those two the old rule was a contiguous `includes()`, which fails on a
 * dropped article: `find_entities {"query":"Mangiatrice Farfalle"}` returned `[]` for an NPC filed
 * as **Mangiatrice di Farfalle**, and `resolve_entity` — whose whole job is to prevent duplicates —
 * answered "new NPC" about one already on record.
 *
 * The forgiveness has a limit that matters as much as the fix: matching stays an AND over the
 * query's words, so a lookup does not quietly become a search that answers with everything.
 */

jest.mock('../../../src/db', () => ({
    listNpcs: jest.fn(),
    findNpcByName: jest.fn(),
    listAtlasEntries: jest.fn(() => []),
    getCampaignSnapshot: jest.fn(), getQuestHistory: jest.fn(), getOpenQuests: jest.fn(),
    getNpcHistory: jest.fn(), getAtlasHistory: jest.fn(), getInventoryHistory: jest.fn(),
    getBestiaryHistory: jest.fn(), getCampaignCharacters: jest.fn(() => []),
    factionRepository: { listFactions: jest.fn(() => []) },
    recordingRepository: {}, artifactRepository: { listArtifacts: jest.fn(() => []) },
    questRepository: { listAllQuests: jest.fn(() => []) },
    inventoryRepository: { listAllInventory: jest.fn(() => []) },
    bestiaryRepository: { listAllMonsters: jest.fn(() => []) },
    getLatestSessionId: jest.fn(), getFragmentsBySessionId: jest.fn(),
    getExplicitSessionNumber: jest.fn(),
    entityProfileRepository: { getForEntity: jest.fn() },
    renderPersonality: jest.fn(() => ''),
}));

jest.mock('../../../src/db/repositories/shared', () => ({ getByShortId: jest.fn(() => null) }));
import { getByShortId } from '../../../src/db/repositories/shared';

const REGISTER = [
    // Deliberately in this order: the two that merely *mention* her come first in the table, which
    // is how the register really answered — and how she fell off the end of a short list.
    { id: 1, name: 'Trillo', short_id: '98see', status: 'alive', aliases: '', description: 'Teme la Mangiatrice di Farfalle.' },
    { id: 2, name: 'Dama Pallida', short_id: 'b7x11', status: 'dead', aliases: '', description: 'Distinta dalla Mangiatrice di Farfalle.' },
    { id: 3, name: 'Mangiatrice di Farfalle', short_id: 'x3q7c', status: 'alive', aliases: '' },
    { id: 4, name: 'Tabita', short_id: 'k1a2b', status: 'alive', aliases: '' },
];

function tools() {
    return createAgentTools(2, new SessionRagIndex('irrelevant for these lookups'), '');
}

function tool(name: string) {
    const found = tools().find(candidate => candidate.name === name);
    if (!found) throw new Error(`tool ${name} not registered`);
    return found;
}

beforeEach(() => {
    (listNpcs as jest.Mock).mockReturnValue(REGISTER);
    (findNpcByName as jest.Mock).mockReturnValue(null);
});

/**
 * The player characters, in the register that says what exists.
 *
 * Every other species is filed under `name`; a PC is filed under
 * `character_name`, and the register read only the first — so the table's own
 * five characters were invisible to every agent that asked «does this name exist
 * anywhere?». It cost nothing while the answer was only a hint; it costs the
 * scene brief its subjects, which it looks up by name.
 */
describe('the register knows the player characters', () => {
    beforeEach(() => {
        (getCampaignCharacters as jest.Mock).mockReturnValue([
            { user_id: '100000000000000004', character_name: 'Sephirot', class: 'Warlock' },
        ]);
    });

    it('says where a PC is, when the transcript does not say it', async () => {
        const answer: any = await tool('search_session_rag').run({ query: 'Sephirot' });

        // Not `{count: 0}`: an empty answer reads as «this does not exist», and
        // he does exist — he is at the table.
        expect(answer.hint).toContain('Sephirot');
        expect(answer.found[0]).toEqual({ name: 'Sephirot', type: 'character' });
    });
});

describe('find_entities', () => {
    it('finds a name the model wrote without its article', async () => {
        const rows = await tool('find_entities').run({ type: 'npc', query: 'Mangiatrice Farfalle' });
        expect(rows.map((r: any) => r.name)).toContain('Mangiatrice di Farfalle');
    });

    it('still finds it written in full', async () => {
        const rows = await tool('find_entities').run({ type: 'npc', query: 'Mangiatrice di Farfalle' });
        expect(rows.map((r: any) => r.name)).toContain('Mangiatrice di Farfalle');
    });

    it('puts the one the query names before the ones that merely mention it', async () => {
        const rows = await tool('find_entities').run({ type: 'npc', query: 'Mangiatrice Farfalle' });
        expect(rows[0].name).toBe('Mangiatrice di Farfalle');
    });

    it('keeps her even when the model asks for only one result', async () => {
        const rows = await tool('find_entities').run({ type: 'npc', query: 'Mangiatrice Farfalle', limit: '1' });
        expect(rows).toHaveLength(1);
        expect(rows[0].name).toBe('Mangiatrice di Farfalle');
    });

    it('does not answer with everything when one word matches', async () => {
        const rows = await tool('find_entities').run({ type: 'npc', query: 'Mangiatrice Ossa' });
        expect(rows).toHaveLength(0);
    });

    it('returns the whole list when no query is given', async () => {
        const rows = await tool('find_entities').run({ type: 'npc' });
        expect(rows).toHaveLength(REGISTER.length);
    });
});

describe('resolve_entity', () => {
    it('recognises the NPC instead of declaring it new', async () => {
        const result = await tool('resolve_entity').run({ type: 'npc', name: 'Mangiatrice Farfalle' });
        expect(result.match).toBe(true);
        expect(result.canonical).toBe('Mangiatrice di Farfalle');
        expect(result.id).toBe('x3q7c');
    });

    it('still reports a genuinely new NPC as new', async () => {
        const result = await tool('resolve_entity').run({ type: 'npc', name: 'Ferrante il Cieco' });
        expect(result.match).toBe(false);
    });

    it('strips the role in parentheses before matching, as it always did', async () => {
        const result = await tool('resolve_entity').run({ type: 'npc', name: 'Tabita (diavolessa)' });
        expect(result.match).toBe(true);
        expect(result.canonical).toBe('Tabita');
    });
});

/**
 * The dossier read a name literally while `resolve_entity`, two entries down the
 * same tool list, already knew how to read it the way a person writes it. In
 * production the Bard asked for `Il Retore delle Spore` filed as `Retore delle
 * Spore`, got nothing, and spent a whole agent turn — a minute of a two-minute
 * answer — working out to try `find_entities` instead.
 */
describe('get_npc_dossier', () => {
    it('finds the NPC whose name the model wrote without its article', async () => {
        const result = await tool('get_npc_dossier').run({ name: 'Mangiatrice Farfalle' });
        expect(result?.name).toBe('Mangiatrice di Farfalle');
    });

    it('answers nothing for an NPC that is genuinely not on record', async () => {
        expect(await tool('get_npc_dossier').run({ name: 'Ferrante il Cieco' })).toBeFalsy();
    });
});

/**
 * A history lookup queries tables keyed on the canonical spelling, and a model
 * writes the spoken one. Both halves of that were broken and neither raised
 * anything: an NPC filed with its article answered zero events, and a place
 * named without its macro answered zero always — `lower(macro_location) =
 * lower('')` matches no row in any campaign.
 */
describe('get_entity_history', () => {
    const ATLAS = [
        { id: 11, macro_location: 'Caelum', micro_location: 'Locanda', short_id: 'l0c01' },
        { id: 12, macro_location: 'Caelum', micro_location: 'Locanda - La Lancia di Tyr', short_id: 'l0c02' },
        { id: 13, macro_location: 'Pestum', micro_location: 'Nosocomio', short_id: 'l0c03' },
    ];

    beforeEach(() => {
        (listAtlasEntries as jest.Mock).mockReturnValue(ATLAS);
        (getAtlasHistory as jest.Mock).mockReturnValue([]);
        (getNpcHistory as jest.Mock).mockReturnValue([]);
    });

    it('finds the place when the model names it without its macro', async () => {
        await tool('get_entity_history').run({ type: 'location', name: 'Nosocomio' });
        expect(getAtlasHistory).toHaveBeenCalledWith(13);
    });

    it('does not file the longer name under the shorter one it contains', async () => {
        await tool('get_entity_history').run({ type: 'location', name: 'Caelum - Locanda - La Lancia di Tyr' });
        expect(getAtlasHistory).toHaveBeenCalledWith(12);
    });

    it('asks the register for the NPC under the name it is filed as', async () => {
        await tool('get_entity_history').run({ type: 'npc', name: 'Mangiatrice Farfalle' });
        expect(getNpcHistory).toHaveBeenCalledWith(3);
    });
});

describe('a short id copied from the context', () => {
    it('finds the entity by it even when the name beside it is spelled otherwise', async () => {
        (getByShortId as jest.Mock).mockImplementation((table: string, _campaign: number, id: string) =>
            (table === 'npc_dossier' && id === 'x3q7c' ? REGISTER[2] : null));

        await tool('get_entity_history').run({ type: 'npc', id: 'x3q7c', name: 'La Mangiatrice' });
        expect(getNpcHistory).toHaveBeenCalledWith(3);
        expect(await tool('get_npc_dossier').run({ id: 'x3q7c', name: 'Tabita' }))
            .toMatchObject({ name: 'Mangiatrice di Farfalle' });
    });
});
