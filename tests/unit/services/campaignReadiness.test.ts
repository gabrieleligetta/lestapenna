/**
 * A campaign of its own is ready or not; a server is shut or not. They used to
 * be the same question, and one unfinished campaign locked a table out of the
 * one it actually plays. See `setupProgress.ts`.
 */
import { initDatabase, createCampaign, deleteCampaign, getCampaignById } from '../../../src/db';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { characterRepository } from '../../../src/db/repositories/CharacterRepository';
import { factionRepository } from '../../../src/db/repositories/FactionRepository';
import { locationRepository } from '../../../src/db/repositories/LocationRepository';
import { confirmEmbeddingChoice, pinEmbeddingModel } from '../../../src/bard/ai/embeddings';
import { isCampaignReady, setupIncomplete, type SetupProgress } from '../../../src/services/setupProgress';
import { campaignMemberRepository } from '../../../src/db/repositories/CampaignMemberRepository';
import { arriveAt } from '../../../src/services/atlasEntries';

const SERVER_DONE = { channels: true, keys: true, embedding: true, storage: true } as const;

function progress(overrides: Partial<SetupProgress>): SetupProgress {
    return {
        ...SERVER_DONE,
        campaign: false,
        characters: false,
        charactersExpected: null,
        charactersPresent: 0,
        hasCampaign: true,
        ...overrides,
    };
}

describe('campaign readiness', () => {
    let campaignId: number;

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Readiness', 'guild-readiness');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* the file is thrown away anyway */ }
    });

    const reload = () => getCampaignById(campaignId)!;

    it('is owed until the world, the table, the names and the memory model are all there', () => {
        expect(isCampaignReady(reload())).toBe(false);

        campaignRepository.setCampaignYear(campaignId, 1492);
        arriveAt(campaignId, 'Sword Coast', 'Neverwinter', { skipHistory: true });
        factionRepository.createPartyFaction(campaignId, 'The Ember Crown');
        expect(isCampaignReady(reload())).toBe(false);

        // A table of one is the one running it and nobody else: their own sheet
        // used to finish the setup with no player configured at all.
        campaignRepository.setExpectedPlayers(campaignId, 1);
        campaignMemberRepository.upsert(campaignId, 'dm', 'MASTER');
        expect(isCampaignReady(reload())).toBe(false);

        campaignRepository.setExpectedPlayers(campaignId, 3);
        expect(isCampaignReady(reload())).toBe(false);

        characterRepository.updateUserCharacter('u1', campaignId, 'character_name', 'Alira');
        characterRepository.updateUserCharacter('u2', campaignId, 'character_name', 'Brune');
        // Three at the table: two named PCs plus the DM seat, whose transcript
        // identity is the literal "Dungeon Master" rather than a fake sheet.
        expect(isCampaignReady(reload())).toBe(false);

        pinEmbeddingModel(campaignId, 'nomic-embed-text', 768);
        // A technical pin from an old pipeline is not an explicit choice.
        expect(isCampaignReady(reload())).toBe(false);
        confirmEmbeddingChoice(campaignId, 'dm');
        expect(isCampaignReady(reload())).toBe(true);
    });

    it('wants one narrator, and only one, and asks the seat rather than the name', () => {
        // None and every voice in the transcript is a player, with nobody
        // describing the room; two and one table has two narrators. `$listen`
        // refuses in both cases, from this same count.
        //
        // The seat, not the name: both campaigns in production call that sheet
        // `DM`, so matching the name the web panel writes would have told two
        // live tables that nobody was running them.
        expect(isCampaignReady(reload())).toBe(true);

        campaignMemberRepository.setRole(campaignId, 'dm', 'PLAYER');
        expect(isCampaignReady(reload())).toBe(false);

        campaignMemberRepository.setRole(campaignId, 'dm', 'MASTER');
        expect(() => campaignMemberRepository.upsert(campaignId, 'u1', 'MASTER')).toThrow();
        expect(campaignMemberRepository.countMasters(campaignId)).toBe(1);
        expect(isCampaignReady(reload())).toBe(true);
    });

    it('shuts the server for its own two steps and for nothing else', () => {
        expect(setupIncomplete(progress({ keys: false }))).toBe(true);
        expect(setupIncomplete(progress({ embedding: false }))).toBe(true);
        expect(setupIncomplete(progress({ storage: false }))).toBe(true);
        expect(setupIncomplete(progress({ channels: false }))).toBe(true);
        // Not for having no campaign: the deck is where one is made, and the
        // deck is behind this gate — shutting it would be a loop.
        expect(setupIncomplete(progress({ hasCampaign: false }))).toBe(false);
    });

    it('lets a configured server through even when a campaign on it is unfinished', () => {
        // The whole point: one campaign made five minutes ago must not lock the
        // table out of the one it has been playing for a year.
        expect(setupIncomplete(progress({ campaign: false, characters: false }))).toBe(false);
    });
});
