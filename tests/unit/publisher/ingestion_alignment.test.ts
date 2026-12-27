
import { IngestionService } from '../../../src/publisher/services/IngestionService';
import { addWorldEvent } from '../../../src/db';

// Mock dependencies
jest.mock('../../../src/db/repositories/CampaignRepository', () => ({
    campaignRepository: {
        updatePartyAlignment: jest.fn(),
        findFactionByName: jest.fn(),
        createFaction: jest.fn(),
        updateFaction: jest.fn(),
        getEntityFactions: jest.fn(),
        addAffiliation: jest.fn(),
        addFactionEvent: jest.fn(),
        adjustReputation: jest.fn(),
        setFactionReputation: jest.fn()
    }
}));

// The resolver, over the lookups this file mocks: the short id first, then the name — the order the
// real one follows. Only NPCs and factions are resolved here.
jest.mock('../../../src/services/atlasEntries', () => ({ arriveAt: jest.fn(), describePlace: jest.fn() }));
jest.mock('../../../src/services/entityResolver', () => {
    const resolveEntity = (campaignId: number, family: string, ref: { id?: string; names?: string[] }) => {
        const db = jest.requireMock('../../../src/db');
        if (family === 'factions') {
            return (ref.id ? db.factionRepository.getFactionByShortId(campaignId, ref.id) : null)
                ?? (ref.names?.[0] ? db.factionRepository.findFactionByName(campaignId, ref.names[0]) : null)
                ?? null;
        }
        // Every player character on this table is the sheet with id 3.
        if (family === 'characters') return ref.names?.[0] ? { id: 3, character_name: ref.names[0] } : null;
        if (family !== 'npcs') return null;
        return (ref.id ? db.npcRepository.getNpcByShortId(campaignId, ref.id) : null)
            ?? (ref.names?.[0] ? db.findNpcByName(campaignId, ref.names[0]) : null)
            ?? null;
    };
    return { resolveEntity, resolveEntityId: (...args: [number, string, any]) => resolveEntity(...args)?.id ?? null };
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
    addSessionLog: jest.fn(),
    addInventoryEvent: jest.fn(),
    addQuestEvent: jest.fn(),
    addBestiaryEvent: jest.fn(),
    addAtlasEvent: jest.fn(),
    getNpcByAlias: jest.fn(),
    campaignRepository: {
        updatePartyAlignment: jest.fn(),
        findFactionByName: jest.fn(),
        createFaction: jest.fn(),
        updateFaction: jest.fn(),
        getEntityFactions: jest.fn(),
        addAffiliation: jest.fn(),
        addFactionEvent: jest.fn(),
        adjustReputation: jest.fn(),
        setFactionReputation: jest.fn()
    },
    factionRepository: {
        findFactionByName: jest.fn(),
        createFaction: jest.fn(),
        updateFaction: jest.fn(),
        getEntityFactions: jest.fn(),
        addAffiliation: jest.fn(),
        addFactionEvent: jest.fn(),
        adjustReputation: jest.fn(),
        setFactionReputation: jest.fn(),
        getPartyFaction: jest.fn(),
        getFactionByShortId: jest.fn(),
        seedInitialAlignment: jest.fn(),
        removeAffiliation: jest.fn(),
        getFactionReputation: jest.fn(),
        clearSessionFactionEvents: jest.fn()
    },
    npcRepository: {
        updateNpcLastSeenLocation: jest.fn(),
        getNpcByShortId: jest.fn()
    },
    locationRepository: {
        clearSessionLocationHistory: jest.fn(),
        getAtlasEntryByShortId: jest.fn(),
        findAtlasEntryByName: jest.fn()
    }
}));

jest.mock('../../../src/bard', () => ({
    ingestSessionComplete: jest.fn(),
    validateBatch: jest.fn().mockImplementation((id, input) => {
        return {
            npc_events: { keep: [], skip: [] },
            character_events: { keep: [], skip: [] },
            world_events: { keep: [], skip: [] },
            artifact_events: { keep: [], skip: [] },
            loot: { keep: [], skip: [] },
            loot_removed: { keep: [], skip: [] },
            quests: { keep: [], skip: [] },
            atlas: { action: 'keep', text: '' }
        };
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
    reconcileLocationName: jest.fn(),
    deduplicateLocationBatch: jest.fn().mockResolvedValue([]),
    deduplicateMonsterBatch: jest.fn().mockResolvedValue([]),
    reconcileMonsterName: jest.fn(),
    syncAllDirtyNpcs: jest.fn(),
    syncAllDirtyCharacters: jest.fn(),
    syncAllDirtyAtlas: jest.fn(),
    syncAllDirtyBestiary: jest.fn(),
    syncAllDirtyInventory: jest.fn(),
    syncAllDirtyQuests: jest.fn(),
    syncAllDirtyFactions: jest.fn(),
    cleanEntityName: jest.fn().mockImplementation((name) => ({ name, extra: null }))
}));

// Mock SessionPhaseManager
jest.mock('../../../src/services/SessionPhaseManager', () => ({
    sessionPhaseManager: {
        setPhase: jest.fn()
    }
}));

import {
    addCharacterEvent,
    addNpcEvent,
    factionRepository,
    findNpcByName,
    locationRepository,
    npcRepository,
} from '../../../src/db';
import { arriveAt } from '../../../src/services/atlasEntries';

describe('IngestionService - event faction references', () => {
    let service: IngestionService;

    const processEvents = (characterFaction: unknown, npcFaction?: unknown) =>
        (service as any).processValidatedEvents(1, 'session-1', {
            character_events: { keep: [{ name: 'Hero', event: 'Acts', faction_id: characterFaction }] },
            npc_events: { keep: npcFaction === undefined ? [] : [{ name: 'Guide', event: 'Helps', faction_id: npcFaction }] },
            world_events: { keep: [] },
            artifact_events: { keep: [] },
            loot: { keep: [] },
            loot_removed: { keep: [] },
            quests: { keep: [] }
        }, 1000);

    beforeEach(() => {
        service = new IngestionService();
        jest.clearAllMocks();
        (factionRepository.getFactionByShortId as jest.Mock).mockReturnValue(null);
        (factionRepository.findFactionByName as jest.Mock).mockReturnValue(null);
    });

    it('resolves short ids for both character and NPC events', async () => {
        (factionRepository.getFactionByShortId as jest.Mock).mockReturnValue({ id: 7 });
        (findNpcByName as jest.Mock).mockReturnValue({ id: 5, name: 'Guide' });

        await processEvents('f0007', 'f0007');

        expect(addCharacterEvent).toHaveBeenCalledWith(3, 'session-1', 'Acts', 'GROWTH', false, 1000, 0, 0, 7);
        expect(addNpcEvent).toHaveBeenCalledWith(5, 'session-1', 'Helps', 'EVENT', false, 1000, 0, 0, 7);
    });

    it('falls back to a legacy faction name', async () => {
        (factionRepository.findFactionByName as jest.Mock).mockReturnValue({ id: 8 });

        await processEvents('Old Guard');

        expect(addCharacterEvent).toHaveBeenCalledWith(3, 'session-1', 'Acts', 'GROWTH', false, 1000, 0, 0, 8);
    });

    it('preserves a numeric database id', async () => {
        await processEvents(9);

        expect(addCharacterEvent).toHaveBeenCalledWith(3, 'session-1', 'Acts', 'GROWTH', false, 1000, 0, 0, 9);
        expect(factionRepository.findFactionByName).not.toHaveBeenCalled();
    });

    it('turns an unknown string reference into null', async () => {
        await processEvents('missing');

        expect(addCharacterEvent).toHaveBeenCalledWith(3, 'session-1', 'Acts', 'GROWTH', false, 1000, 0, 0, null);
    });
});

describe('IngestionService - Party Alignment', () => {
    let service: IngestionService;

    beforeEach(() => {
        service = new IngestionService();
        jest.clearAllMocks();
        // By default, return a party faction so addFactionEvent can be called
        (factionRepository.getPartyFaction as jest.Mock).mockReturnValue({
            id: 99, name: 'Gli Avventurieri', is_party: 1
        });
        (factionRepository.getFactionByShortId as jest.Mock).mockReturnValue(null);
        (findNpcByName as jest.Mock).mockReturnValue(null);
        (locationRepository.getAtlasEntryByShortId as jest.Mock).mockReturnValue(null);
        (locationRepository.findAtlasEntryByName as jest.Mock).mockReturnValue(null);
    });

    it('should process party_alignment_change via addFactionEvent', async () => {
        const campaignId = 1;
        const sessionId = 'session-123';
        const result = {
            party_alignment_change: {
                moral_impact: 5,
                ethical_impact: 3,
                reason: 'Heroic deeds and law-abiding behavior'
            }
        };

        await service.processBatchEvents(campaignId, sessionId, result);

        expect(factionRepository.addFactionEvent).toHaveBeenCalledWith(
            99,
            sessionId,
            expect.stringContaining('Heroic deeds'),
            'GENERIC',
            false,
            0,
            5,
            3,
            expect.any(Number)
        );

        expect(addWorldEvent).toHaveBeenCalledWith(
            campaignId,
            sessionId,
            expect.stringContaining('alignment'),
            'POLITICS',
            undefined,
            false,
            expect.any(Number)
        );
    });

    it('should process partial alignment change (only moral_impact)', async () => {
        const campaignId = 1;
        const sessionId = 'session-123';
        const result = {
            party_alignment_change: {
                moral_impact: -3,
                reason: 'Murder hoboing'
            }
        };

        await service.processBatchEvents(campaignId, sessionId, result);

        expect(factionRepository.addFactionEvent).toHaveBeenCalledWith(
            99,
            sessionId,
            expect.stringContaining('Murder hoboing'),
            'GENERIC',
            false,
            0,
            -3,
            0,
            expect.any(Number)
        );
    });

    it('should not update if no moral_impact or ethical_impact', async () => {
        const campaignId = 1;
        const sessionId = 'session-123';
        const result = {
            party_alignment_change: {
                // moral_impact and ethical_impact both missing/zero
                reason: 'Nothing happened'
            }
        };

        await service.processBatchEvents(campaignId, sessionId, result);

        expect(factionRepository.addFactionEvent).not.toHaveBeenCalled();
    });

    it('should not update if no alignment change provided', async () => {
        const campaignId = 1;
        const sessionId = 'session-123';
        const result = {};

        await service.processBatchEvents(campaignId, sessionId, result);

        expect(factionRepository.addFactionEvent).not.toHaveBeenCalled();
    });

    it('should resolve faction by short_id when id is provided', async () => {
        const campaignId = 1;
        const sessionId = 'session-123';
        const result = {
            party_alignment_change: {
                id: 'fac01',
                moral_impact: 2,
                reason: 'Test'
            }
        };

        (factionRepository.getFactionByShortId as jest.Mock).mockReturnValue({
            id: 5, name: 'Fazione Test', is_party: 0
        });

        await service.processBatchEvents(campaignId, sessionId, result);

        expect(factionRepository.getFactionByShortId).toHaveBeenCalledWith(campaignId, 'fac01');
        expect(factionRepository.addFactionEvent).toHaveBeenCalledWith(
            5,
            sessionId,
            expect.any(String),
            'GENERIC',
            false,
            0,
            2,
            0,
            expect.any(Number)
        );
    });

    it('should not stamp all present NPCs with final party location in multi-location sessions', async () => {
        const campaignId = 1;
        const sessionId = 'session-123';
        const result = {
            present_npcs: ['Helena', 'Ivonne'],
            travel_sequence: [
                { macro: 'Paestum', micro: 'Città in rovina' },
                { macro: 'Caelum', micro: 'Ateneo' }
            ]
        };

        await service.processBatchEvents(campaignId, sessionId, result);

        expect(locationRepository.clearSessionLocationHistory).toHaveBeenCalledWith(sessionId);
        expect(arriveAt).toHaveBeenCalledTimes(2);
        expect(npcRepository.updateNpcLastSeenLocation).not.toHaveBeenCalled();
    });

    it('should update NPC last_seen_location from explicit npc_locations resolved through atlas id', async () => {
        const campaignId = 1;
        const sessionId = 'session-123';
        const result = {
            present_npcs: ['Helena', 'Ivonne'],
            npc_locations: [
                { name: 'Helena', location_id: 'pae01' }
            ],
            travel_sequence: [
                { macro: 'Paestum', micro: 'Città in rovina' },
                { macro: 'Caelum', micro: 'Ateneo' }
            ]
        };

        (findNpcByName as jest.Mock).mockReturnValue({ id: 9, name: 'Helena' });
        (locationRepository.getAtlasEntryByShortId as jest.Mock).mockReturnValue({
            macro_location: 'Paestum',
            micro_location: 'Città in rovina'
        });

        await service.processBatchEvents(campaignId, sessionId, result);

        expect(npcRepository.updateNpcLastSeenLocation).toHaveBeenCalledTimes(1);
        expect(npcRepository.updateNpcLastSeenLocation).toHaveBeenCalledWith(9, 'Paestum - Città in rovina');
    });
});

describe('IngestionService - faction alignment', () => {
    let service: IngestionService;
    const processFactionUpdates = (updates: unknown[]) =>
        (service as any).processFactionUpdates(1, 'session-1', updates, 1000);
    const processFactionAffiliations = (affiliations: unknown[]) =>
        (service as any).processFactionAffiliations(1, 'session-1', affiliations, 1000);

    beforeEach(() => {
        service = new IngestionService();
        jest.clearAllMocks();
    });

    it('turns the label of a NEW faction into its starting alignment event, not a column', async () => {
        (factionRepository.getFactionByShortId as jest.Mock).mockReturnValue(null);
        (factionRepository.findFactionByName as jest.Mock).mockReturnValue(null);
        (factionRepository.createFaction as jest.Mock).mockReturnValue({ id: 5, name: 'Cult of Tyr', is_party: 0 });

        await processFactionUpdates([{ name: 'Cult of Tyr', alignment_moral: 'NEUTRAL', alignment_ethical: 'LAWFUL' }]);

        expect(factionRepository.seedInitialAlignment).toHaveBeenCalledWith(5, 'NEUTRAL', 'LAWFUL', 'session-1');
        expect(factionRepository.updateFaction).not.toHaveBeenCalledWith(1, expect.anything(), expect.objectContaining({ alignment_ethical: 'LAWFUL' }), false);
    });

    it('ignores the label on a KNOWN faction: its events decide', async () => {
        (factionRepository.getFactionByShortId as jest.Mock).mockReturnValue({ id: 5, name: 'Cult of Tyr', is_party: 0 });

        await processFactionUpdates([{ id: 'abcde', name: 'Cult of Tyr', alignment_moral: 'EVIL', alignment_ethical: 'CHAOTIC' }]);

        expect(factionRepository.seedInitialAlignment).not.toHaveBeenCalled();
        expect(factionRepository.updateFaction).not.toHaveBeenCalled();
    });

    it('records the faction acting as a body as a weighted event, clamped', async () => {
        (factionRepository.getFactionByShortId as jest.Mock).mockReturnValue({ id: 5, name: 'Cult of Tyr', is_party: 0 });

        await processFactionUpdates([{ id: 'abcde', name: 'Cult of Tyr', moral_impact: 14, ethical_impact: -3, impact_reason: 'Shelters the refugees against the edict' }]);

        expect(factionRepository.addFactionEvent).toHaveBeenCalledWith(
            5, 'session-1', 'Shelters the refugees against the edict', 'GENERIC', false, 0, 10, -3, 1000);
    });

    it('never records an impact on the party faction', async () => {
        (factionRepository.getFactionByShortId as jest.Mock).mockReturnValue({ id: 8, name: 'Reduci', is_party: 1 });

        await processFactionUpdates([{ id: 'party', name: 'Reduci', moral_impact: 5, ethical_impact: 5, impact_reason: 'x' }]);

        expect(factionRepository.addFactionEvent).not.toHaveBeenCalled();
    });

    it('logs MEMBER_JOIN only when the membership actually changed', async () => {
        (factionRepository.getFactionByShortId as jest.Mock).mockReturnValue({ id: 5, name: 'Empire', is_party: 0 });
        (npcRepository.getNpcByShortId as jest.Mock).mockReturnValue({ id: 42, name: 'Emperor' });
        const join = { faction_id: 'empir', faction_name: 'Empire', entity_type: 'npc', entity_id: 'emper', entity_name: 'Emperor', role: 'LEADER' };

        (factionRepository.addAffiliation as jest.Mock).mockReturnValue('unchanged');
        await processFactionAffiliations([join]);
        (factionRepository.addAffiliation as jest.Mock).mockReturnValue('protected');
        await processFactionAffiliations([join]);
        expect(factionRepository.addFactionEvent).not.toHaveBeenCalled();

        (factionRepository.addAffiliation as jest.Mock).mockReturnValue('created');
        await processFactionAffiliations([join]);
        expect(factionRepository.addFactionEvent).toHaveBeenCalledWith(5, 'session-1', expect.any(String), 'MEMBER_JOIN', false);
    });

    it('logs MEMBER_LEAVE only when an active, non-manual membership ended', async () => {
        (factionRepository.getFactionByShortId as jest.Mock).mockReturnValue({ id: 5, name: 'Empire', is_party: 0 });
        (npcRepository.getNpcByShortId as jest.Mock).mockReturnValue({ id: 42, name: 'Emperor' });
        (factionRepository.removeAffiliation as jest.Mock).mockReturnValue(false);

        await processFactionAffiliations([{ faction_id: 'empir', faction_name: 'Empire', entity_type: 'npc', entity_id: 'emper', entity_name: 'Emperor', action: 'LEAVE' }]);

        expect(factionRepository.addFactionEvent).not.toHaveBeenCalled();
    });
});
