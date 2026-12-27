
import { validateBatch } from '../../../src/bard/validation';
import { getMetadataClient } from '../../../src/bard/config';

// Mock getMetadataClient
// The resolver reads the database this file mocks away: no entity resolves by name here.
jest.mock('../../../src/services/entityResolver', () => ({ resolveEntity: jest.fn(() => null), resolveEntityId: jest.fn(() => null) }));

jest.mock('../../../src/bard/config', () => ({
    ...jest.requireActual('../../../src/bard/config'),
    getMetadataClient: jest.fn()
}));

// Mock the moral reassessment second-pass: this file tests validateBatch's own
// ID/impact-preservation logic, not the reassessment feature (covered separately in
// moralReassessment.test.ts) — echo candidates back unchanged so BETRAYAL-tier fixtures
// here don't trigger real client construction / network calls.
jest.mock('../../../src/bard/moralReassessment', () => ({
    reassessNpcMoralWeights: jest.fn(async (candidates: any[]) => candidates.map(c => ({
        name: c.name,
        moral_impact: c.moral_impact,
        ethical_impact: c.ethical_impact,
        motive: 'mocked: unchanged'
    })))
}));

// Mock DB dependencies
jest.mock('../../../src/db', () => ({
    getNpcHistory: jest.fn().mockReturnValue([]),
    getCharacterHistory: jest.fn().mockReturnValue([]),
    getOpenQuests: jest.fn().mockReturnValue([]),
    npcRepository: { getNpcByShortId: jest.fn().mockReturnValue(null) },
    characterRepository: {
        // A character is resolved by its own short id first; the Discord id is
        // the fallback for a model still answering the way it was asked before
        // characters had one.
        getCharacterByShortId: jest.fn().mockReturnValue(null),
        getActiveCharacter: jest.fn().mockReturnValue(null),
        getUserProfile: jest.fn().mockReturnValue({ character_name: null }),
    },
    artifactRepository: { getArtifactByShortId: jest.fn().mockReturnValue(null), getArtifactHistory: jest.fn().mockReturnValue([]) },
    inventoryRepository: { getInventoryItemByShortId: jest.fn().mockReturnValue(null) },
    questRepository: { getQuestByShortId: jest.fn().mockReturnValue(null) },
    locationRepository: { getAtlasEntryByShortId: jest.fn().mockReturnValue(null) },
}));

describe('validateBatch ID Preservation', () => {
    let mockCreate: jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();
        mockCreate = jest.fn();
        (getMetadataClient as jest.Mock).mockResolvedValue({
            client: { chat: { completions: { create: mockCreate } } },
            model: 'gpt-4o',
            provider: 'openai'
        });
    });

    it('should hydrate IDs from input when AI omits them', async () => {
        const input = {
            npc_events: [
                { id: 'npc01', name: 'Gundren Rockseeker', event: 'Found alive', type: 'STATUS_CHANGE' }
            ],
            character_events: [
                { id: 'pc01', name: 'Test Subject', event: 'Leveled up', type: 'GROWTH' }
            ],
            artifact_events: [
                { id: 'art01', name: 'Dragon Mask', event: 'Activated', type: 'ACTIVATION' }
            ],
            world_events: [],
            loot: [],
            loot_removed: [],
            quests: []
        };

        mockCreate.mockResolvedValue({
            usage: { prompt_tokens: 100, completion_tokens: 50 },
            choices: [{
                message: {
                    content: JSON.stringify({
                        npc_events: {
                            keep: [{ name: 'Gundren Rockseeker', event: 'Found alive in improved condition', type: 'STATUS_CHANGE' }],
                            skip: []
                        },
                        character_events: {
                            keep: [{ name: 'Test Subject', event: 'Gained a level', type: 'GROWTH' }],
                            skip: []
                        },
                        artifact_events: {
                            keep: [{ name: 'Dragon Mask', event: 'Glowed with power', type: 'ACTIVATION' }],
                            skip: []
                        }
                    })
                }
            }]
        });

        const result = await validateBatch(1, input);

        expect(result.npc_events.keep[0]).toHaveProperty('id', 'npc01');
        expect(result.character_events.keep[0]).toHaveProperty('id', 'pc01');
        expect(result.artifact_events.keep[0]).toHaveProperty('id', 'art01');

        expect(result.npc_events.keep[0].event).toBe('Found alive in improved condition');
    });

    // The Validator prompt never lists artifact_events or loot_removed, so its answer
    // carries neither: filtering against it used to drop every entry of both sections,
    // and removeLoot was never reached in production.
    it('should keep sections the Validator is never asked about', async () => {
        const input = {
            npc_events: [],
            character_events: [],
            artifact_events: [
                { name: 'Bastone del Guaritore Impazzito', event: 'Rinvenuto a terra', type: 'DISCOVERY' }
            ],
            world_events: [],
            loot: [],
            loot_removed: [
                { name: 'Pozione di Cura Leggera', quantity: 1, description: 'Bevuta da Kanuii' }
            ],
            quests: []
        };

        mockCreate.mockResolvedValue({
            usage: { prompt_tokens: 100, completion_tokens: 50 },
            choices: [{
                message: {
                    content: JSON.stringify({
                        npc_events: { keep: [], skip: [] },
                        character_events: { keep: [], skip: [] },
                        world_events: { keep: [], skip: [] },
                        loot: { keep: [], skip: [] },
                        quests: { keep: [], skip: [] }
                    })
                }
            }]
        });

        const result = await validateBatch(1, input);

        expect(result.artifact_events.keep).toHaveLength(1);
        expect(result.artifact_events.keep[0].name).toBe('Bastone del Guaritore Impazzito');
        expect(result.loot_removed.keep).toHaveLength(1);
        expect(result.loot_removed.keep[0].name).toBe('Pozione di Cura Leggera');
    });

    it('should preserve the loot category the Validator drops', async () => {
        const input = {
            npc_events: [],
            character_events: [],
            artifact_events: [],
            world_events: [],
            loot: [{ name: 'Maschera Antigas', quantity: 1, description: 'Filtra i gas', category: 'TOOL' }],
            loot_removed: [],
            quests: []
        };

        mockCreate.mockResolvedValue({
            usage: { prompt_tokens: 100, completion_tokens: 50 },
            choices: [{
                message: {
                    content: JSON.stringify({
                        npc_events: { keep: [], skip: [] },
                        character_events: { keep: [], skip: [] },
                        world_events: { keep: [], skip: [] },
                        loot: { keep: [{ name: 'Maschera Antigas', quantity: 1, description: 'Filtra i gas' }], skip: [] },
                        quests: { keep: [], skip: [] }
                    })
                }
            }]
        });

        const result = await validateBatch(1, input);

        expect(result.loot.keep[0]).toHaveProperty('category', 'TOOL');
    });

    it('never loses loot, whatever the model decides', async () => {
        const loot = [
            { name: 'Spada corta', quantity: 1, description: 'Comune' },
            { name: 'Anello di Tyr', quantity: 1, description: 'Sacro' },
        ];
        mockCreate.mockResolvedValue({
            usage: { prompt_tokens: 100, completion_tokens: 50 },
            choices: [{
                message: {
                    content: JSON.stringify({
                        npc_events: { keep: [], skip: [] },
                        character_events: { keep: [], skip: [] },
                        world_events: { keep: [], skip: [] },
                        loot: { keep: [{ name: 'Anello di Tyr', quantity: 1, description: 'Sacro' }], skip: ['Spada corta: common'] },
                        quests: { keep: [], skip: [] }
                    })
                }
            }]
        });

        const result = await validateBatch(1, { loot, npc_events: [], character_events: [], artifact_events: [], world_events: [], loot_removed: [], quests: [] });

        expect(result.loot.keep.map((item: any) => item.name)).toEqual(['Spada corta', 'Anello di Tyr']);
        expect(result.loot.skip).toEqual([]);
    });

    it('should preserve moral and ethical impact from input', async () => {
        const input = {
            npc_events: [
                { id: 'npc03', name: 'Leosin Erantar', event: 'Betrayed party', type: 'BETRAYAL', moral_impact: -8, ethical_impact: -9 }
            ],
            character_events: [],
            artifact_events: [],
            world_events: [],
            loot: [],
            loot_removed: [],
            quests: []
        };

        mockCreate.mockResolvedValue({
            usage: { prompt_tokens: 100, completion_tokens: 50 },
            choices: [{
                message: {
                    content: JSON.stringify({
                        npc_events: {
                            keep: [{ name: 'Leosin Erantar', event: 'Confirmed betrayal', type: 'BETRAYAL' }],
                            skip: []
                        },
                        character_events: { keep: [], skip: [] },
                        artifact_events: { keep: [], skip: [] }
                    })
                }
            }]
        });

        const result = await validateBatch(1, input);

        expect(result.npc_events.keep[0]).toHaveProperty('id', 'npc03');
        expect(result.npc_events.keep[0]).toHaveProperty('moral_impact', -8);
        expect(result.npc_events.keep[0]).toHaveProperty('ethical_impact', -9);
    });

    it('should match case-insensitively when merging', async () => {
        const input = {
            npc_events: [
                { id: 'npc02', name: 'Sildar Hallwinter', event: 'Arrived', type: 'EVENT' }
            ],
            character_events: [],
            artifact_events: [],
            world_events: [],
            loot: [],
            loot_removed: [],
            quests: []
        };

        mockCreate.mockResolvedValue({
            usage: { prompt_tokens: 100, completion_tokens: 50 },
            choices: [{
                message: {
                    content: JSON.stringify({
                        npc_events: {
                            keep: [{ name: 'sildar hallwinter', event: 'Arrived safely', type: 'EVENT' }],
                            skip: []
                        }
                    })
                }
            }]
        });

        const result = await validateBatch(1, input);

        expect(result.npc_events.keep[0]).toHaveProperty('id', 'npc02');
    });
    // Production, session 29: the Validator rewrites without weights, and merged by name every
    // event of a PC took the first one's — a TRAUMA scored 0 by the Analyst was stored as +2.
    describe('several events of the same PC or NPC', () => {
        const input = () => ({
            npc_events: [
                { name: 'La Spietata', event: 'Opens the duel', type: 'COMBAT', moral_impact: 0, ethical_impact: 0 },
                { name: 'La Spietata', event: 'Executes a prisoner', type: 'COMBAT', moral_impact: -5, ethical_impact: 2 },
            ],
            character_events: [
                { name: 'Piero', event: 'Pins the enemy', type: 'ACHIEVEMENT', moral_impact: 2, ethical_impact: 0 },
                { name: 'Piero', event: 'Falls in battle', type: 'TRAUMA', moral_impact: 0, ethical_impact: 0 },
                { name: 'Piero', event: 'Spares the herald', type: 'ACHIEVEMENT', moral_impact: 3, ethical_impact: 1 },
            ],
            artifact_events: [], world_events: [], loot: [], loot_removed: [], quests: []
        });
        const answer = (npc: any[], pc: any[]) => mockCreate.mockResolvedValue({
            usage: { prompt_tokens: 100, completion_tokens: 50 },
            choices: [{ message: { content: JSON.stringify({
                npc_events: { keep: npc, skip: [] },
                character_events: { keep: pc, skip: [] },
            }) } }]
        });
        const weights = (events: any[]) => events.map(e => [e.moral_impact, e.ethical_impact]);

        it('gives each event back its own weights through the ref it was sent with', async () => {
            answer(
                [{ ref: 'n0', name: 'La Spietata', event: 'Duel', type: 'COMBAT' },
                 { ref: 'n1', name: 'La Spietata', event: 'Execution', type: 'COMBAT' }],
                [{ ref: 'c0', name: 'Piero', event: 'Pin', type: 'ACHIEVEMENT' },
                 { ref: 'c1', name: 'Piero', event: 'Falls', type: 'TRAUMA' },
                 { ref: 'c2', name: 'Piero', event: 'Mercy', type: 'ACHIEVEMENT' }],
            );

            const result = await validateBatch(1, input());

            const prompt = JSON.stringify(mockCreate.mock.calls[0][0]);
            expect(prompt).toContain('\\"ref\\": \\"c2\\"');
            expect(weights(result.npc_events.keep)).toEqual([[0, 0], [-5, 2]]);
            expect(weights(result.character_events.keep)).toEqual([[2, 0], [0, 0], [3, 1]]);
            expect(result.character_events.keep[0]).not.toHaveProperty('ref');
        });

        it('without refs, takes each input once by name and type instead of copying the first', async () => {
            // The TRAUMA was skipped: the second ACHIEVEMENT must not land on it.
            answer(
                [{ name: 'La Spietata', event: 'Duel', type: 'COMBAT' },
                 { name: 'La Spietata', event: 'Execution', type: 'COMBAT' }],
                [{ name: 'Piero', event: 'Pin', type: 'ACHIEVEMENT' },
                 { name: 'Piero', event: 'Mercy', type: 'ACHIEVEMENT' }],
            );

            const result = await validateBatch(1, input());

            expect(weights(result.npc_events.keep)).toEqual([[0, 0], [-5, 2]]);
            expect(weights(result.character_events.keep)).toEqual([[2, 0], [3, 1]]);
        });

        it('keeps the Analyst weights when the Validator writes its own', async () => {
            answer([], [{ ref: 'c1', name: 'Piero', event: 'Falls', type: 'TRAUMA', moral_impact: 4, ethical_impact: 4 }]);

            const result = await validateBatch(1, input());

            expect(weights(result.character_events.keep)).toEqual([[0, 0]]);
        });

        it('ignores a ref copied onto another name', async () => {
            answer([], [{ ref: 'c0', name: 'Kanuii', event: 'Strikes', type: 'ACHIEVEMENT' }]);

            const result = await validateBatch(1, input());

            expect(result.character_events.keep[0].moral_impact).toBeUndefined();
        });
    });
});
