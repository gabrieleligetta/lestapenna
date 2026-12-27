
process.env.DISCORD_BOT_TOKEN = 'mock-token';
process.env.DISCORD_CLIENT_ID = 'mock-client-id';

import { IngestionService } from '../../../src/publisher/services/IngestionService';
import { validateBatch } from '../../../src/bard/validation';
import * as db from '../../../src/db';

// Mock dependencies
jest.mock('../../../src/bard/validation');
// SessionPhaseManager uses the real SQLite client: without a mock it would require the
// schema to be initialized (it used to pass only thanks to the leftover schema of the shared DB).
jest.mock('../../../src/services/SessionPhaseManager', () => ({
    sessionPhaseManager: { setPhase: jest.fn(), getPhase: jest.fn(() => null), markFailed: jest.fn() }
}));
jest.mock('../../../src/db', () => ({
    // The id of the quest it wrote to: the event is filed under that.
    addQuest: jest.fn(() => 31),
    addQuestEvent: jest.fn(),
    getSessionStartTime: jest.fn(() => 123456789),
    updateSessionPresentNPCs: jest.fn(),
    addSessionLog: jest.fn(),
    upsertMonster: jest.fn(),
    addBestiaryEvent: jest.fn(),
    addNpcEvent: jest.fn(),
    addCharacterEvent: jest.fn(),
    addWorldEvent: jest.fn(),
    addLoot: jest.fn(),
    addInventoryEvent: jest.fn(),
    markNpcDirty: jest.fn(),
    markAtlasDirty: jest.fn(),
    markCharacterDirty: jest.fn(),
    getNpcIdByName: jest.fn(),
    normalizeQuestStatus: (value: unknown) =>
        ['OPEN', 'IN_PROGRESS', 'COMPLETED', 'FAILED'].includes(String(value)) ? value : null,
    normalizeQuestType: (value: unknown) =>
        ['MAJOR', 'MINOR'].includes(String(value)) ? value : null,
    QuestStatus: { OPEN: 'OPEN', IN_PROGRESS: 'IN_PROGRESS', COMPLETED: 'COMPLETED', FAILED: 'FAILED' },
    questLifecycleRepository: {
        createSuggestion: jest.fn(),
        resolveSuggestion: jest.fn()
    },
    questRepository: {
        getQuestByShortId: jest.fn(),
        findQuestByTitle: jest.fn(),
        getQuest: jest.fn((id: number) => ({ id, title: "Convocazione dall'imperatore", status: 'IN_PROGRESS' })),
        recordAiProgressByShortId: jest.fn(() => true)
    }
}));

// Mock RAG
jest.mock('../../../src/bard/rag', () => ({
    ingestBioEvent: jest.fn(),
    ingestWorldEvent: jest.fn(),
    ingestLootEvent: jest.fn(),
    ingestGenericEvent: jest.fn(),
    ingestSessionComplete: jest.fn()
}));

// Mock Sync
jest.mock('../../../src/bard/sync', () => ({
    syncAllDirtyNpcs: jest.fn(),
    syncAllDirtyCharacters: jest.fn(),
    syncAllDirtyAtlas: jest.fn(),
    syncAllDirtyBestiary: jest.fn(),
    syncAllDirtyInventory: jest.fn(),
    syncAllDirtyQuests: jest.fn(),
    cleanEntityName: (n: string) => ({ name: n, extra: null })
}));

jest.mock('../../../src/bard/reconciliation/quest', () => ({
    reconcileQuestTitle: jest.fn().mockResolvedValue(null),
    deduplicateQuestBatch: jest.fn()
}));

describe('IngestionService - Quest JSON Test', () => {
    const ingestionService = new IngestionService();

    beforeEach(() => {
        jest.clearAllMocks();
    });

    const userJson = {
        "quests": [
            {
                "title": "Raggiungere il pensatoio di Ogma",
                "description": "Il gruppo attiva il cerchio di teletrasporto con la parola di comando e fugge dalla Mano; viene poi guidato da 'Il Respiro' che conferma che dopo la Forma di Ogma troveranno il pensatoio. Il Respiro attiva un ulteriore teletrasporto verso il livello superiore dove li attende la Forma di Ogma e due pari.",
                "status": "OPEN",
                "type": "MAJOR"
            }
        ]
    };

    it('should correctly process and save the quest from the provided JSON', async () => {
        // Simulate validateBatch returning the quest as "keep" 
        // (This happens if AI confirms it OR if our new fallback kicks in)
        (validateBatch as jest.Mock).mockResolvedValue({
            npc_events: { keep: [], skip: [] },
            character_events: { keep: [], skip: [] },
            world_events: { keep: [], skip: [] },
            artifact_events: { keep: [], skip: [] },
            loot: { keep: [], skip: [] },
            loot_removed: { keep: [], skip: [] },
            quests: {
                keep: [...userJson.quests],
                skip: []
            },
            atlas: { action: 'keep' }
        });

        await ingestionService.processBatchEvents(1, 'test-session', userJson);

        // Verify addQuest was called with the correct data
        expect(db.addQuest).toHaveBeenCalledWith(
            1, // campaignId
            "Raggiungere il pensatoio di Ogma", // title
            "test-session", // sessionId
            expect.stringContaining("Il gruppo attiva il cerchio"), // description
            "OPEN", // status
            "MAJOR", // type
            false, // manual
            expect.any(Number) // timestamp
        );

        // Verify history was also tracked
        expect(db.addQuestEvent).toHaveBeenCalledWith(
            31,
            "test-session",
            expect.any(String),
            "PROGRESS",
            false,
            expect.any(Number)
        );
    });

    it('does not let an Analyst candidate bypass an empty lifecycle audit', async () => {
        await ingestionService.processBatchEvents(1, 'test-session', {
            ...userJson,
            quest_lifecycle: { decisions: [] }
        });

        expect(validateBatch).not.toHaveBeenCalled();
        expect(db.addQuest).not.toHaveBeenCalled();
        expect(db.questLifecycleRepository.createSuggestion).not.toHaveBeenCalled();
    });

    it('drops a quest invented by the Validator when lifecycle owns quest ingestion', async () => {
        (validateBatch as jest.Mock).mockResolvedValue({
            npc_events: { keep: [], skip: [] },
            character_events: { keep: [], skip: [] },
            world_events: { keep: [], skip: [] },
            artifact_events: { keep: [], skip: [] },
            loot: { keep: [], skip: [] },
            loot_removed: { keep: [], skip: [] },
            quests: {
                keep: [{
                    title: 'Indagare sulla scomparsa delle province',
                    description: 'Questa candidata non era nel batch del Validator.',
                    status: 'IN_PROGRESS',
                    type: 'MAJOR'
                }],
                skip: []
            },
            atlas: { action: 'keep' }
        });

        await ingestionService.processBatchEvents(1, 'test-session', {
            world_events: [{ event: 'Le province non rispondono.', type: 'POLITICAL' }],
            quests: userJson.quests,
            quest_lifecycle: { decisions: [] }
        });

        expect(validateBatch).toHaveBeenCalledTimes(1);
        expect(db.addQuest).not.toHaveBeenCalled();
        expect(db.addQuestEvent).not.toHaveBeenCalled();
    });

    it('creates an approved quest once through the lifecycle path', async () => {
        (db.questLifecycleRepository.createSuggestion as jest.Mock).mockReturnValue({
            id: 7,
            status: 'PENDING'
        });
        (db.questRepository.getQuestByShortId as jest.Mock).mockReturnValue(null);
        (db.questRepository.findQuestByTitle as jest.Mock).mockReturnValue({
            id: 11,
            title: "Convocazione dall'imperatore",
            status: 'IN_PROGRESS'
        });

        await ingestionService.processBatchEvents(1, 'test-session', {
            quests: [{
                title: "Convocazione dall'imperatore",
                description: 'Candidata originale dell’Analista.',
                status: 'IN_PROGRESS',
                type: 'MAJOR'
            }],
            quest_lifecycle: {
                decisions: [{
                    title: "Convocazione dall'imperatore",
                    proposed_status: 'IN_PROGRESS',
                    description: 'Il gruppo accetta la convocazione.',
                    type: 'MAJOR',
                    evidence: 'Yvonne li accompagnerà a palazzo.',
                    confidence: 'HIGH',
                    action: 'CREATE'
                }]
            }
        });

        expect(validateBatch).not.toHaveBeenCalled();
        expect(db.addQuest).toHaveBeenCalledTimes(1);
        expect(db.addQuest).toHaveBeenCalledWith(
            1,
            "Convocazione dall'imperatore",
            'test-session',
            'Il gruppo accetta la convocazione.',
            'IN_PROGRESS',
            'MAJOR',
            false,
            expect.any(Number)
        );
        expect(db.questLifecycleRepository.resolveSuggestion).toHaveBeenCalledWith(1, 7, 'APPLIED');
    });

    it('records a session of progress on a quest the audit left unchanged', async () => {
        await ingestionService.processBatchEvents(1, 'test-session', {
            quests: [],
            quest_lifecycle: {
                decisions: [{
                    id: 'ptsw4',
                    title: 'Indagare su Pestum e Bellum',
                    current_status: 'IN_PROGRESS',
                    proposed_status: 'IN_PROGRESS',
                    description: 'The party went down into the Nosocomio and destroyed the fungal complex.',
                    type: 'MAJOR',
                    evidence: 'They fought and defeated Condanna, Contagio and Frattura.',
                    confidence: 'HIGH',
                    action: 'NO_CHANGE'
                }]
            }
        });

        expect(db.questRepository.recordAiProgressByShortId).toHaveBeenCalledWith(
            1,
            'ptsw4',
            'test-session',
            'The party went down into the Nosocomio and destroyed the fungal complex.',
            expect.any(Number)
        );
        // Unchanged means unchanged: the journal gains an entry, the quest row does not move.
        expect(db.questLifecycleRepository.createSuggestion).not.toHaveBeenCalled();
        expect(db.addQuest).not.toHaveBeenCalled();
    });

    it('stays silent when the audit did not actually look', async () => {
        await ingestionService.processBatchEvents(1, 'test-session', {
            quests: [],
            quest_lifecycle: {
                decisions: [
                    // Rule 13's answer for "no mention this session": nothing happened, nothing to write.
                    {
                        id: 'ptsw4',
                        title: 'Indagare su Pestum e Bellum',
                        current_status: 'IN_PROGRESS',
                        proposed_status: 'IN_PROGRESS',
                        description: 'No mention this session.',
                        type: 'MAJOR',
                        evidence: 'no mention this session',
                        confidence: 'MEDIUM',
                        action: 'NO_CHANGE'
                    },
                    // The deterministic coverage entry for a quest the model omitted.
                    {
                        id: 'jag6x',
                        title: 'Indagine sulle Province',
                        current_status: 'IN_PROGRESS',
                        proposed_status: 'IN_PROGRESS',
                        description: '',
                        type: 'MAJOR',
                        evidence: '',
                        confidence: 'LOW',
                        action: 'NO_CHANGE'
                    }
                ]
            }
        });

        expect(db.questRepository.recordAiProgressByShortId).not.toHaveBeenCalled();
    });
});
