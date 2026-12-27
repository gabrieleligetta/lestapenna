/**
 * A regeneration may improve a place. It may not cost that place its card.
 *
 * `finalizeAtlasSync` indexes a description only above fifty characters and deletes the card
 * below, then lowers the dirty flag either way. Measured in production on «Pestum | Caverna del
 * Fiume Sotterraneo»: the bio pass answered with 37 characters where 203 stood, so the card was
 * deleted, the flag was cleared, and nothing was left to try again — with every step reporting
 * success. These tests hold that cliff shut.
 */
const generateBio = jest.fn();
jest.mock('../../../../src/bard/bio', () => ({
    generateBio: (...args: unknown[]) => generateBio(...args),
    generateBioBatch: jest.fn()
}));

// It answers whether the memory took the card, and the dirty flag is lowered on that answer.
const ingestEntitySnapshot = jest.fn().mockResolvedValue(true);
jest.mock('../../../../src/bard/rag', () => ({
    ingestEntitySnapshot: (...args: unknown[]) => ingestEntitySnapshot(...args),
    ingestGenericEvent: jest.fn()
}));

const LONG = 'Una colossale voragine ha svelato antiche rovine sommerse parzialmente da un fiume stagnante, '
    + 'cuore pulsante dell\'infezione.';
const SHORT = 'Rovine sotterranee sotto il Nosocomio';

const entry: any = { id: 4, macro_location: 'Pestum', micro_location: 'Caverna', description: LONG, rag_sync_needed: 1 };
const getAtlasEntry = jest.fn(() => entry);
const updateAtlasDescription = jest.fn();
const deleteEntityCards = jest.fn();
const clearAtlasDirtyFlag = jest.fn();
jest.mock('../../../../src/db', () => ({
    getAtlasEntry: (...a: unknown[]) => getAtlasEntry(...(a as [])),
    updateAtlasDescription: (...a: unknown[]) => updateAtlasDescription(...(a as [])),
    deleteEntityCards: (...a: unknown[]) => deleteEntityCards(...(a as [])),
    clearAtlasDirtyFlag: (...a: unknown[]) => clearAtlasDirtyFlag(...(a as [])),
    getAtlasHistory: jest.fn(() => []),
    getDirtyAtlasEntries: jest.fn(() => [])
}));

import { syncAtlasEntryIfNeeded } from '../../../../src/bard/sync/atlas';

describe('the card floor is a floor, not a cliff', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        entry.description = LONG;
        entry.manual_description = undefined;
    });

    it('refuses a regeneration that would leave the place without a card', async () => {
        generateBio.mockResolvedValue(SHORT);

        const kept = await syncAtlasEntryIfNeeded(1, 4);

        expect(kept).toBe(LONG);
        expect(updateAtlasDescription).toHaveBeenCalledWith(4, { description: LONG });
        // The card is rebuilt from what stands, never deleted.
        expect(ingestEntitySnapshot).toHaveBeenCalled();
        expect(deleteEntityCards).not.toHaveBeenCalled();
    });

    it('accepts a regeneration that carries its own card', async () => {
        const better = `${LONG} Ora i funghi sono ridotti in cenere.`;
        generateBio.mockResolvedValue(better);

        await syncAtlasEntryIfNeeded(1, 4);

        expect(updateAtlasDescription).toHaveBeenCalledWith(4, { description: better });
        expect(ingestEntitySnapshot).toHaveBeenCalled();
    });

    it('still drops the card of a place that never had a description worth one', async () => {
        // Nothing is lost here: a place discovered with no events should not be indexed as
        // a line of nothing, which is why the floor exists at all.
        entry.description = 'Poco.';
        generateBio.mockResolvedValue(SHORT);

        await syncAtlasEntryIfNeeded(1, 4);

        expect(updateAtlasDescription).toHaveBeenCalledWith(4, { description: SHORT });
        expect(deleteEntityCards).toHaveBeenCalled();
        expect(ingestEntitySnapshot).not.toHaveBeenCalled();
    });

    it('lowers the dirty flag whichever way it went', async () => {
        generateBio.mockResolvedValue(SHORT);

        await syncAtlasEntryIfNeeded(1, 4);

        expect(clearAtlasDirtyFlag).toHaveBeenCalledWith(4);
    });

    it('settles a place the regeneration left with nothing worth indexing', async () => {
        // The floor decided there is no card to write, and that is an answer: the entry stops
        // waiting. Distinct from the case below, where nobody decided anything.
        entry.description = 'Poco.';
        generateBio.mockResolvedValue(SHORT);

        await syncAtlasEntryIfNeeded(1, 4);

        expect(ingestEntitySnapshot).not.toHaveBeenCalled();
        expect(clearAtlasDirtyFlag).toHaveBeenCalledWith(4);
    });

    it('keeps the flag up when the card had somewhere to go and could not get there', async () => {
        // The third outcome, and the one this file was written about in the first place: the
        // description stands, the card was not written, and nothing says so. Lowering the flag
        // here is how «the provider was down for a minute» became «the place has no card».
        ingestEntitySnapshot.mockResolvedValueOnce(false);
        generateBio.mockResolvedValue(LONG);

        await syncAtlasEntryIfNeeded(1, 4);

        expect(ingestEntitySnapshot).toHaveBeenCalled();
        expect(clearAtlasDirtyFlag).not.toHaveBeenCalled();
    });
});
