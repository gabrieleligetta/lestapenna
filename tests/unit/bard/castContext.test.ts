/**
 * Who the prompt says was in the room.
 *
 * The cast used to be built from the speakers' Discord ids, each resolved to
 * that player's current sheet. With one character per player for ever the two
 * were the same sentence — they stopped being it the moment a character could
 * die and be replaced.
 *
 * Measured on session #1 of a production campaign, reprocessed with the
 * character who spoke 113 times in it killed off first: the cast declared a
 * successor who had not been there, named nobody the transcript kept calling
 * `Kanuii`, and the extraction came back with that character's growth missing
 * and four other counts lower. Nothing raised. `character_name_snapshot` is what
 * the recording froze precisely so a session can be read as it was.
 */

import {
    createCampaign,
    deleteCampaign,
    characterRepository,
    factionRepository,
} from '../../../src/db';
import { buildCastContext } from '../../../src/bard/summary/hydration';

const PLAYER = 'user-who-lost-a-character';
const OTHER = 'user-who-did-not';

describe('the cast a session prompt declares', () => {
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Cast context', 'cast-guild');

        characterRepository.updateUserCharacter(PLAYER, campaignId, 'character_name', 'Kanuii');
        characterRepository.updateUserCharacter(PLAYER, campaignId, 'race', 'Minotauro');
        characterRepository.updateUserCharacter(PLAYER, campaignId, 'class', 'Monaco');
        characterRepository.updateUserCharacter(OTHER, campaignId, 'character_name', 'Piero');

        // The evening happened; then the character died and another took the seat.
        characterRepository.succeedCharacter(PLAYER, campaignId, 'DEAD');
        characterRepository.updateUserCharacter(PLAYER, campaignId, 'character_name', 'Yuki');
        characterRepository.updateUserCharacter(PLAYER, campaignId, 'race', 'Tabaxi');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* the file is thrown away anyway */ }
    });

    /** A session's lines as the recorder froze them. */
    const transcript = [
        { user_id: PLAYER, character_name_snapshot: 'Kanuii', transcription_text: 'Colpisco.' },
        { user_id: OTHER, character_name_snapshot: 'Piero', transcription_text: 'Aspetta.' },
        { user_id: PLAYER, character_name_snapshot: 'Kanuii', transcription_text: 'Troppo tardi.' },
    ];

    it('names the character that spoke, not the one their player has now', () => {
        const { castContext, playerCharacterNames } = buildCastContext(
            transcript, campaignId, factionRepository.getPartyFaction(campaignId),
        );

        expect(playerCharacterNames).toContain('Kanuii');
        expect(playerCharacterNames).not.toContain('Yuki');
        expect(castContext).toContain('Kanuii');
        expect(castContext).not.toContain('Yuki');
    });

    it('carries that character\'s own build, not their successor\'s', () => {
        const { castContext } = buildCastContext(
            transcript, campaignId, factionRepository.getPartyFaction(campaignId),
        );

        // Minotauro Monaco was Kanuii; Tabaxi is Yuki, who was not there.
        expect(castContext).toContain('Minotauro');
        expect(castContext).not.toContain('Tabaxi');
    });

    it('falls back to the player\'s active sheet for recordings older than the snapshot', () => {
        // Every recording made before `character_name_snapshot` existed carries
        // null, and those sessions still have to be readable.
        const { playerCharacterNames } = buildCastContext(
            [{ user_id: PLAYER, character_name_snapshot: null, transcription_text: 'Ehm.' }],
            campaignId,
            factionRepository.getPartyFaction(campaignId),
        );

        expect(playerCharacterNames).toEqual(['Yuki']);
    });
});
