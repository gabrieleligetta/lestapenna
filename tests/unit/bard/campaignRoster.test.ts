/**
 * The canonical roster replaces the location-only atlas the Analyst prompt used to carry, on all
 * three paths. These tests pin the three properties that make the swap safe: every seeded entity
 * is listed with its own short id, the "CANONICAL ATLAS" title survives verbatim (two places in
 * prompts.ts quote it to the model by name), and an over-cap campaign says out loud that its list
 * was shortened instead of silently handing over a partial index as if it were complete.
 */

import {
    createCampaign,
    deleteCampaign,
    npcRepository,
    locationRepository,
    questRepository,
    artifactRepository,
    characterRepository,
    factionRepository,
    inventoryRepository,
    bestiaryRepository
} from '../../../src/db';
import { buildCampaignRoster } from '../../../src/bard/summary/campaignRoster';
import { seedNpc, seedPlace } from '../../fixtures/entities';

describe('buildCampaignRoster', () => {
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Test Canonical Roster', 'roster-guild');

        characterRepository.updateUserCharacter('user-1', campaignId, 'character_name', 'Kaelen');
        characterRepository.updateUserCharacter('user-1', campaignId, 'race', 'Elf');
        characterRepository.updateUserCharacter('user-1', campaignId, 'class', 'Ranger');
        characterRepository.updateUserCharacter('user-2', campaignId, 'character_name', 'Brann');

        seedPlace(campaignId, 'Valle di Ferro', 'Taverna del Corvo', 'A smoky inn.', 'sess-1');
        seedNpc(campaignId, 'Mirella', 'The innkeeper.', 'innkeeper', 'ALIVE', 'sess-1');
        questRepository.addQuest(campaignId, 'La Piaga di Ferro', 'sess-1', 'Find the source.');
        factionRepository.createFaction(campaignId, 'Corvi Neri', { type: 'GUILD', sessionId: 'sess-1' });
        artifactRepository.upsertArtifact(campaignId, 'Spada del Vespro', 'FUNCTIONAL', 'sess-1', { description: 'A dusk blade.' });
        bestiaryRepository.upsertMonster(campaignId, 'Goblin', 'DEFEATED', 'sess-1', { description: 'Small and mean.' });
        inventoryRepository.addLoot(campaignId, 'Corda di canapa', 1, 'sess-1');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* the temp DB dies with the worker anyway */ }
    });

    it('lists every seeded entity, each under its own section', () => {
        const { text } = buildCampaignRoster(campaignId);

        for (const name of ['Kaelen', 'Brann', 'Taverna del Corvo', 'Mirella', 'La Piaga di Ferro', 'Corvi Neri', 'Spada del Vespro', 'Goblin', 'Corda di canapa']) {
            expect(text).toContain(name);
        }
        for (const section of ['PARTY (player characters)', 'CANONICAL ATLAS', 'NPCS', 'QUESTS', 'FACTIONS', 'ARTIFACTS', 'BESTIARY', 'PARTY INVENTORY']) {
            expect(text).toContain(`### ${section}`);
        }
    });

    it('carries the short id of every entity that has one, so the model can reuse instead of re-create', () => {
        const { text } = buildCampaignRoster(campaignId);

        const npc = npcRepository.findNpcByName(campaignId, 'Mirella')!;
        const location = locationRepository.findAtlasEntryByName(campaignId, 'Valle di Ferro', 'Taverna del Corvo')!;
        expect(npc.short_id).toBeTruthy();
        expect(text).toContain(`[${npc.short_id}]`);
        expect(text).toContain(`[${location.short_id}]`);
    });

    it('keeps the "CANONICAL ATLAS" title verbatim — prompts.ts quotes it to the model by name', () => {
        const { text } = buildCampaignRoster(campaignId);

        expect(text).toContain('### CANONICAL ATLAS');
        expect(text).toContain('Do not invent IDs.');
    });

    it('returns the PC names alongside the block, for the chunk triage', () => {
        const { playerCharacterNames } = buildCampaignRoster(campaignId);

        expect(playerCharacterNames.sort()).toEqual(['Brann', 'Kaelen']);
    });

    it('is far denser than the 12000-char atlas budget it replaces', () => {
        const { text } = buildCampaignRoster(campaignId);

        expect(text.length).toBeGreaterThan(0);
        expect(text.length).toBeLessThan(12000);
    });

    it('has nothing to say without a campaign', () => {
        expect(buildCampaignRoster(null)).toEqual({ text: '', playerCharacterNames: [] });
        expect(buildCampaignRoster(undefined).text).toBe('');
    });
});

describe('buildCampaignRoster over the size cap', () => {
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Test Roster Cap', 'roster-cap-guild');
        characterRepository.updateUserCharacter('user-1', campaignId, 'character_name', 'Kaelen');
        seedPlace(campaignId, 'Valle di Ferro', 'Taverna del Corvo', 'A smoky inn.', 'sess-1');
        // Inventory is the first section to be trimmed, so overflow it on its own.
        for (let i = 0; i < 1200; i++) {
            inventoryRepository.addLoot(campaignId, `Oggetto numero ${i} dal nome deliberatamente lungo`, 1, 'sess-1');
        }
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* the temp DB dies with the worker anyway */ }
    });

    it('declares the elision instead of silently handing over a partial index', () => {
        // The cap is declared here rather than assumed: what is being pinned is that overflowing it
        // *says so*, not what the default happens to be. It was 24.000 — a share of a 32768 window
        // — and is now measured against the real one.
        process.env.ROSTER_MAX_CHARS = '24000';
        try {
            const { text } = buildCampaignRoster(campaignId);
            expect(text.length).toBeLessThanOrEqual(24000);
            expect(text).toMatch(/… \+\d+ more not listed/);
        } finally {
            delete process.env.ROSTER_MAX_CHARS;
        }
    });

    it('never trims the sections that carry the short ids the output schema asks for', () => {
        const { text } = buildCampaignRoster(campaignId);

        expect(text).toContain('Taverna del Corvo');
        expect(text).toContain('Kaelen');
    });

    /**
     * Measured on a real session, reprocessed with a character killed off in the
     * meantime: the extraction lost that character's growth entirely and four
     * other counts with it, and nothing raised. `playerCharacterNames` is the
     * guard `withoutPlayerCharacters` and the Scout both read, so a character
     * dropping out of it the moment they die is how they get written back into
     * the world as an NPC with their own name.
     */
    it('keeps a character who died in the guard that says «this is not an NPC»', () => {
        const killed = createCampaign('Roster with a death', 'roster-guild');
        characterRepository.updateUserCharacter('u-fallen', killed, 'character_name', 'Kanuii');
        characterRepository.succeedCharacter('u-fallen', killed, 'DEAD');
        characterRepository.updateUserCharacter('u-fallen', killed, 'character_name', 'Yuki');

        const { text, playerCharacterNames } = buildCampaignRoster(killed);

        expect(playerCharacterNames).toContain('Kanuii');
        expect(playerCharacterNames).toContain('Yuki');
        // The party the model is shown is still the living one: who sits at the
        // table and what is not an NPC are two different questions.
        expect(text).toContain('Yuki');
        expect(text).not.toContain('Kanuii');

        deleteCampaign(killed);
    });
});
