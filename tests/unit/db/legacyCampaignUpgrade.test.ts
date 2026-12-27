/**
 * The two migrations this release needs on a database that predates it: a table
 * whose size was never asked for, and the seat that says who narrates.
 */
import { initDatabase, createCampaign, deleteCampaign, getCampaignById, db } from '../../../src/db';
import { characterRepository } from '../../../src/db/repositories/CharacterRepository';
import { campaignMemberRepository } from '../../../src/db/repositories/CampaignMemberRepository';
import { countNarrators } from '../../../src/services/worldReadiness';

describe('upgrading a table that predates the question', () => {
    let campaignId: number;

    beforeAll(() => {
        // A database from before the runner: user_version below 1000.
        db.pragma('user_version = 0');
        initDatabase();
        campaignId = createCampaign('Legacy', 'guild-legacy');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* the file is thrown away anyway */ }
    });

    it('reads the size of the table off the people already at it', () => {
        characterRepository.updateUserCharacter('u1', campaignId, 'character_name', 'Alira');
        characterRepository.updateUserCharacter('u2', campaignId, 'character_name', 'Brune');
        characterRepository.updateUserCharacter('u3', campaignId, 'character_name', 'DM');
        db.prepare('UPDATE campaigns SET expected_players = NULL WHERE id = ?').run(campaignId);

        // A database from before the runner: user_version below 1000.

        db.pragma('user_version = 0');

        initDatabase();

        expect(getCampaignById(campaignId)!.expected_players).toBe(3);
    });

    it('never lowers a number somebody typed, and never goes under a table of two', () => {
        db.prepare('UPDATE campaigns SET expected_players = 8 WHERE id = ?').run(campaignId);
        // A database from before the runner: user_version below 1000.
        db.pragma('user_version = 0');
        initDatabase();
        expect(getCampaignById(campaignId)!.expected_players).toBe(8);

        const empty = createCampaign('Legacy empty', 'guild-legacy');
        db.prepare('UPDATE campaigns SET expected_players = NULL WHERE id = ?').run(empty);
        // A database from before the runner: user_version below 1000.
        db.pragma('user_version = 0');
        initDatabase();
        expect(getCampaignById(empty)!.expected_players).toBe(2);
        deleteCampaign(empty);
    });

    it('moves a legacy DM placeholder and recap address into the seat exactly once', () => {
        const legacy = createCampaign('Legacy DM sheet', 'guild-legacy');
        characterRepository.updateUserCharacter('legacy-dm', legacy, 'character_name', 'DM');
        characterRepository.updateUserCharacter('legacy-dm', legacy, 'email', 'dm@example.test');
        campaignMemberRepository.upsert(legacy, 'legacy-dm', 'MASTER');
        db.prepare('UPDATE campaign_members SET seat_model_version = 0 WHERE campaign_id = ?').run(legacy);

        // A database from before the runner: user_version below 1000.

        db.pragma('user_version = 0');

        initDatabase();

        expect(campaignMemberRepository.get(legacy, 'legacy-dm')).toMatchObject({
            role: 'MASTER', recap_email: 'dm@example.test',
        });
        expect(characterRepository.listUserCharacters('legacy-dm', legacy)[0].status).toBe('INACTIVE');

        // Clearing an address is a durable choice; startup must not import the
        // old character column again.
        campaignMemberRepository.setRecapEmail(legacy, 'legacy-dm', null);
        // A database from before the runner: user_version below 1000.
        db.pragma('user_version = 0');
        initDatabase();
        expect(campaignMemberRepository.get(legacy, 'legacy-dm')?.recap_email).toBeNull();
        deleteCampaign(legacy);
    });

    it('does not infer that a legacy campaign creator with a real PC is its DM', () => {
        const legacy = createCampaign('Legacy player creator', 'guild-legacy');
        characterRepository.updateUserCharacter('creator-player', legacy, 'character_name', 'Seren');
        campaignMemberRepository.upsert(legacy, 'creator-player', 'MASTER');
        db.prepare('UPDATE campaign_members SET seat_model_version = 0 WHERE campaign_id = ?').run(legacy);

        // A database from before the runner: user_version below 1000.

        db.pragma('user_version = 0');

        initDatabase();

        expect(campaignMemberRepository.getRole(legacy, 'creator-player')).toBe('PLAYER');
        expect(characterRepository.getUserName('creator-player', legacy)).toBe('Seren');
        deleteCampaign(legacy);
    });

    it('counts the narrator by the seat, not by the name on the sheet', () => {
        // Both campaigns in production call that sheet `DM`: matching the name
        // the web panel writes would have told two live tables that nobody runs
        // them, and `$listen` would have refused.
        campaignMemberRepository.upsert(campaignId, 'u1', 'PLAYER');
        campaignMemberRepository.upsert(campaignId, 'u3', 'MASTER');
        expect(countNarrators(campaignId)).toBe(1);

        // A DM needs no synthetic character: attribution is the stable literal
        // "Dungeon Master", and the unique seat prevents ambiguous narration.
        expect(() => campaignMemberRepository.upsert(campaignId, 'u4', 'MASTER')).toThrow();
        expect(countNarrators(campaignId)).toBe(1);
    });
});
