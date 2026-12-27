import { IngestionService } from '../../../src/publisher/services/IngestionService';

// The resolver, over the lookups this file mocks: the short id first, then the name — the order the
// real one follows. Only NPCs are resolved here.
jest.mock('../../../src/services/entityResolver', () => {
    const resolveEntity = (campaignId: number, family: string, ref: { id?: string; names?: string[] }) => {
        if (family !== 'npcs') return null;
        const db = jest.requireMock('../../../src/db');
        return (ref.id ? db.npcRepository.getNpcByShortId(campaignId, ref.id) : null)
            ?? (ref.names?.[0] ? db.findNpcByName(campaignId, ref.names[0]) : null)
            ?? null;
    };
    const { placeIdMatchesNames } = jest.requireActual('../../../src/services/entityResolver');
    return { resolveEntity, placeIdMatchesNames, resolveEntityId: (...args: [number, string, any]) => resolveEntity(...args)?.id ?? null };
});

jest.mock('../../../src/db', () => ({
    addWorldEvent: jest.fn(),
    getSessionStartTime: jest.fn().mockReturnValue(1234567890),
    updateSessionTitle: jest.fn(),
    addCharacterEvent: jest.fn(),
    addNpcEvent: jest.fn(),
    addLoot: jest.fn(),
    removeLoot: jest.fn(),
    addQuest: jest.fn(),
    updateNpcEntry: jest.fn(),
    findNpcByName: jest.fn(),
    updateAtlasEntry: jest.fn(),
    upsertMonster: jest.fn(),
    updateSessionPresentNPCs: jest.fn(),
    markCharacterDirty: jest.fn(),
    markNpcDirty: jest.fn(),
    markAtlasDirty: jest.fn(),
    clearSessionDerivedData: jest.fn(),
    clearSessionLog: jest.fn(),
    addSessionLog: jest.fn(),
    addInventoryEvent: jest.fn(),
    addQuestEvent: jest.fn(),
    addBestiaryEvent: jest.fn(),
    addAtlasEvent: jest.fn(),
    getNpcByAlias: jest.fn(),
    getNpcHistory: jest.fn().mockReturnValue([]),
    factionRepository: {
        getPartyFaction: jest.fn().mockReturnValue(null),
        getFactionByShortId: jest.fn().mockReturnValue(null),
        addFactionEvent: jest.fn()
    },
    npcRepository: {
        getNpcByShortId: jest.fn().mockReturnValue(null),
        updateNpcLastSeenLocation: jest.fn()
    },
    locationRepository: {
        clearSessionLocationHistory: jest.fn(),
        getAtlasEntryByShortId: jest.fn(),
        findAtlasEntryByName: jest.fn(),
        // Only the place the reused id points at is ever updated by id here.
        updateAtlasDescription: jest.fn(() => { mockWritten.push('Pestum|Nosocomio'); }),
    }
}));

// The places written, in order: by id (the matched entry) or by name (describePlace).
const mockWritten: string[] = [];
jest.mock('../../../src/services/atlasEntries', () => ({
    arriveAt: jest.fn(),
    describePlace: jest.fn((_campaignId: number, macro: string, micro: string) => {
        mockWritten.push(`${macro}|${micro}`);
        return { id: 900 + mockWritten.length, macro_location: macro, micro_location: micro };
    }),
}));

jest.mock('../../../src/bard', () => ({
    ingestSessionComplete: jest.fn(),
    validateBatch: jest.fn().mockResolvedValue({
        npc_events: { keep: [], skip: [] },
        character_events: { keep: [], skip: [] },
        world_events: { keep: [], skip: [] },
        artifact_events: { keep: [], skip: [] },
        loot: { keep: [], skip: [] },
        loot_removed: { keep: [], skip: [] },
        quests: { keep: [], skip: [] },
        atlas: { action: 'keep', text: '' }
    }),
    ingestBioEvent: jest.fn(),
    ingestWorldEvent: jest.fn(),
    ingestLootEvent: jest.fn(),
    ingestGenericEvent: jest.fn(),
    deduplicateItemBatch: jest.fn().mockResolvedValue([]),
    reconcileItemName: jest.fn(),
    deduplicateNpcBatch: jest.fn().mockResolvedValue([]),
    reconcileNpcName: jest.fn(),
    smartMergeBios: jest.fn(),
    reconcileLocationName: jest.fn().mockResolvedValue(null),
    // Pass-through: the batch deduplicator has its own tests, here it must not hide entries.
    deduplicateLocationBatch: jest.fn().mockImplementation(async (locs: any[]) => locs),
    normalizeLocationNames: jest.fn().mockImplementation((macro: string, micro: string) => ({
        macro,
        micro: micro.startsWith(`${macro} - `) ? micro.substring(macro.length + 3) : micro
    })),
    deduplicateMonsterBatch: jest.fn().mockResolvedValue([]),
    reconcileMonsterName: jest.fn(),
    reconcileQuestTitle: jest.fn(),
    syncAllDirtyNpcs: jest.fn(),
    syncAllDirtyCharacters: jest.fn(),
    syncAllDirtyAtlas: jest.fn(),
    syncAllDirtyBestiary: jest.fn(),
    syncAllDirtyInventory: jest.fn(),
    syncAllDirtyQuests: jest.fn(),
    syncAllDirtyFactions: jest.fn(),
    syncAllDirtyArtifacts: jest.fn(),
    cleanEntityName: jest.fn().mockImplementation((name: string) => ({ name, extra: null }))
}));

jest.mock('../../../src/services/SessionPhaseManager', () => ({
    sessionPhaseManager: { setPhase: jest.fn() }
}));

import { arriveAt } from '../../../src/services/atlasEntries';
import { locationRepository, npcRepository, findNpcByName } from '../../../src/db';

const CAMPAIGN = 2;
const SESSION = 'session-20';

// The real case: the Analyst spent the atlas id of "Pestum / Nosocomio" on two new
// places under it, and flattened the hierarchy into the macro field.
const NOSOCOMIO = { id: 312, short_id: 'ztc6g', macro_location: 'Pestum', micro_location: 'Nosocomio' };

const atlasPairs = () => [...mockWritten];

describe('IngestionService - atlas short id guard', () => {
    let service: IngestionService;

    beforeEach(() => {
        service = new IngestionService();
        jest.clearAllMocks();
        mockWritten.length = 0;
        (locationRepository.getAtlasEntryByShortId as jest.Mock).mockReturnValue(NOSOCOMIO);
        (locationRepository.findAtlasEntryByName as jest.Mock).mockReturnValue(null);
    });

    it('creates both places when one id is reused for two different ones', async () => {
        await (service as any).processLocationUpdates(CAMPAIGN, SESSION, [
            { id: 'ztc6g', macro: 'Pestum - Nosocomio', micro: 'Livelli di Superficie', description: 'Sala degenze invasa dalle escrescenze fungine.' },
            { id: 'ztc6g', macro: 'Pestum - Nosocomio', micro: 'Caverna del Fiume Sotterraneo', description: 'Rovine sommerse da un fiume stagnante.' }
        ], 1000);

        expect(atlasPairs()).toEqual([
            'Pestum - Nosocomio|Livelli di Superficie',
            'Pestum - Nosocomio|Caverna del Fiume Sotterraneo'
        ]);
        // The entry the id pointed at must not have absorbed either description.
        expect(atlasPairs()).not.toContain('Pestum|Nosocomio');
    });

    it('still follows an id that agrees with the names next to it', async () => {
        await (service as any).processLocationUpdates(CAMPAIGN, SESSION, [
            { id: 'ztc6g', macro: 'Pestum', micro: 'Nosocomio', description: 'Il cuore dell infezione è stato ridotto in cenere.' }
        ], 1000);

        expect(atlasPairs()).toEqual(['Pestum|Nosocomio']);
        expect(require('../../../src/bard').reconcileLocationName).not.toHaveBeenCalled();
    });

    it('does not spend the same id twice even when the names agree', async () => {
        await (service as any).processLocationUpdates(CAMPAIGN, SESSION, [
            { id: 'ztc6g', macro: 'Pestum', micro: 'Nosocomio', description: 'Prima osservazione.' },
            { id: 'ztc6g', macro: 'Pestum', micro: 'Obitorio', description: 'Seconda osservazione, luogo diverso.' }
        ], 1000);

        expect(atlasPairs()).toEqual(['Pestum|Nosocomio', 'Pestum|Obitorio']);
    });

    it('ignores an NPC location_id that points somewhere else', async () => {
        (findNpcByName as jest.Mock).mockReturnValue({ id: 7, name: 'Helena' });

        await (service as any).processNpcLastSeenLocations(
            CAMPAIGN,
            ['Helena'],
            [{ name: 'Helena', location_id: 'ztc6g', macro: 'Pestum - Nosocomio', micro: 'Caverna del Fiume Sotterraneo' }],
            []
        );

        // No atlas entry resolves by name either, so the position is skipped rather
        // than stamped onto the parent place the stale id names.
        expect(npcRepository.updateNpcLastSeenLocation).not.toHaveBeenCalled();
    });
});

describe('IngestionService - travel sequence naming', () => {
    let service: IngestionService;

    beforeEach(() => {
        service = new IngestionService();
        jest.clearAllMocks();
        (locationRepository.getAtlasEntryByShortId as jest.Mock).mockReturnValue(null);
        (locationRepository.findAtlasEntryByName as jest.Mock).mockReturnValue(null);
    });

    it('writes the history with the canonical atlas names, not the raw ones', async () => {
        require('../../../src/bard').reconcileLocationName.mockResolvedValue({
            canonicalMacro: 'Pestum',
            canonicalMicro: 'Nosocomio'
        });

        await service.processBatchEvents(CAMPAIGN, SESSION, {
            location_updates: [{ macro: 'Pestum - Citta', micro: 'Il Nosocomio', description: 'Un complesso labirintico infestato da muffe e gas tossici.' }],
            travel_sequence: [{ macro: 'Pestum - Citta', micro: 'Il Nosocomio', reason: 'Cercare la fonte del morbo' }]
        } as any, undefined, true);

        expect(arriveAt).toHaveBeenCalledWith(CAMPAIGN, 'Pestum', 'Nosocomio', {
            sessionId: SESSION, reason: 'Cercare la fonte del morbo', timestamp: expect.any(Number),
        });
    });

    it('leaves an unmatched travel entry untouched', async () => {
        await service.processBatchEvents(CAMPAIGN, SESSION, {
            travel_sequence: [{ macro: 'Terre Selvagge', micro: 'Strada per Pestum', reason: 'Viaggio' }]
        } as any, undefined, true);

        expect(arriveAt).toHaveBeenCalledWith(CAMPAIGN, 'Terre Selvagge', 'Strada per Pestum', {
            sessionId: SESSION, reason: 'Viaggio', timestamp: expect.any(Number),
        });
    });
});
