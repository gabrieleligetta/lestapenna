/**
 * A hand-written description survives a sync.
 *
 * The single-entity sync paths for quest, monster, faction and artifact used to pass the DM's
 * manual text into the *prompt* — asking the model not to contradict it — and then persist whatever
 * came back. `$faction … sync` therefore overwrote a description a DM had typed.
 *
 * Those single-entity paths are gone: nothing in the application called them, and an
 * unreachable copy of a rule is a copy that drifts. They had in fact drifted, on the exact
 * question this file is about — they read `manual_description` with `!= null`, so a blank
 * counted as manual, while every batch call site read it with `||`, so a blank counted as
 * absent and handed the entity back to the model. This now runs against the batch pass,
 * which is the only pass, and `manualBioOverride` is the one place the question is answered.
 */
const generateBioBatch = jest.fn().mockResolvedValue({ 'Cerchio di Ferro': 'AI-WRITTEN TEXT' });
jest.mock('../../../src/bard/bio', () => ({
    generateBio: jest.fn(),
    generateBioBatch: (...args: unknown[]) => generateBioBatch(...args),
}));

const ingestEntitySnapshot = jest.fn().mockResolvedValue(true);
jest.mock('../../../src/bard/rag', () => ({
    ingestEntitySnapshot: (...args: unknown[]) => ingestEntitySnapshot(...args),
    ingestGenericEvent: jest.fn(),
}));

const faction = {
    id: 7,
    name: 'Cerchio di Ferro',
    type: 'GUILD',
    status: 'ACTIVE',
    description: 'vecchia descrizione',
    rag_sync_needed: 1,
    manual_description: "Scritta a mano dal DM: i fabbri giurano sul martello.",
};
const factionRepository = {
    findFactionByName: jest.fn(() => faction),
    getFactionHistory: jest.fn(() => []),
    listFactionMembersDetailed: jest.fn(() => [{ entity_type: 'npc', name: 'Helena', role: 'LEADER' }]),
    getFactionReputation: jest.fn(() => 0),
    clearFactionDirtyFlag: jest.fn(),
    updateFaction: jest.fn(),
    getDirtyFactions: jest.fn(() => []),
};
jest.mock('../../../src/db', () => ({ factionRepository }));

import { syncAllDirtyFactions } from '../../../src/bard/sync/faction';
import { manualBioOverride } from '../../../src/bard/sync/entitySync';

describe('Manual descriptions in the entity sync', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        factionRepository.getDirtyFactions.mockReturnValue([faction] as never);
    });

    it('never calls the AI for an entity the DM wrote by hand', async () => {
        await syncAllDirtyFactions(1);

        expect(generateBioBatch).not.toHaveBeenCalled();
        // The RAG card is still refreshed — with the DM's words, not the model's —
        // and it carries the faction's typed reference, which is what identifies
        // the card when the name or the header format changes under it.
        expect(ingestEntitySnapshot).toHaveBeenCalledWith(
            1, 'FACTION_UPDATE', expect.stringContaining('i fabbri giurano sul martello'), ['Cerchio di Ferro'],
            undefined, `faction:${faction.id}`,
        );
    });

    it('does not read an empty manual description as something the DM wrote', () => {
        // This assertion used to say the opposite, on the reasoning that blanking a description
        // is an edit like any other. The DM who owns the campaign this was written for says
        // otherwise, and the way they say it is worth keeping: they type NPC names into the web
        // app *during* a session, so the pipeline finds them already in the database when it
        // runs. That creation carries a name and nothing else — and every create path stores
        // the empty description it was handed into `manual_description` too, so the row came out
        // reading «hand-written, and the hand wrote nothing». Eleven NPCs on production carry
        // that string. They were never frozen in practice — the pass that runs read the column
        // with `||` and regenerated them anyway — so what this pins is the reading, not a
        // historical loss: consolidating every caller onto one reader is what would have made
        // the wrong one real.
        expect(manualBioOverride({ manual_description: '' })).toBeNull();
        expect(manualBioOverride({ manual_description: '   ' })).toBeNull();
        expect(manualBioOverride({ manual_description: null })).toBeNull();
        expect(manualBioOverride({})).toBeNull();
        expect(manualBioOverride({ manual_description: 'scritta a mano' })).toBe('scritta a mano');
    });

    it('writes the biography of an entity that was created with nothing but a name', async () => {
        // The case the DM actually performs, end to end: a name typed mid-session so the pipeline
        // has something to attach to. `is_manual` is 1 because a human made the row — that part
        // is true — but no prose was written, so there is nothing to protect and everything to
        // fill in.
        factionRepository.getDirtyFactions.mockReturnValueOnce(
            [{ ...faction, description: '', manual_description: '', is_manual: 1 }] as never,
        );

        await syncAllDirtyFactions(1);

        expect(generateBioBatch).toHaveBeenCalled();
        expect(factionRepository.updateFaction).toHaveBeenCalledWith(
            7, { description: 'AI-WRITTEN TEXT' }, false,
        );
    });

    it('regenerates normally when there is no manual description', async () => {
        factionRepository.getDirtyFactions.mockReturnValueOnce([{ ...faction, manual_description: null }] as never);

        await syncAllDirtyFactions(1);

        expect(generateBioBatch).toHaveBeenCalled();
        expect(factionRepository.updateFaction).toHaveBeenCalledWith(
            7, { description: 'AI-WRITTEN TEXT' }, false,
        );
    });
});
