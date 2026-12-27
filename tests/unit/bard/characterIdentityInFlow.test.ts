/**
 * Two places in the flow that name a character, and used to name a person.
 *
 * Both were correct for exactly as long as a player could hold only one
 * character. Neither raises when it goes wrong: one leaves an unnormalised name
 * to open a history under, the other writes a successor's name into the record
 * of an evening they were not at.
 */
import { createCampaign, deleteCampaign, characterRepository } from '../../../src/db';
import { validateBatch } from '../../../src/bard/validation';
import { processChronologicalSession } from '../../../src/utils/transcript';

const PLAYER = 'user-with-two-characters';

describe('naming a character in the flow', () => {
    let campaignId: number;
    let kanuiiShortId: string;

    beforeAll(() => {
        campaignId = createCampaign('Identity in flow', 'identity-guild');
        characterRepository.updateUserCharacter(PLAYER, campaignId, 'character_name', 'Kanuii');
        kanuiiShortId = characterRepository.getActiveCharacter(PLAYER, campaignId)!.short_id!;
        characterRepository.succeedCharacter(PLAYER, campaignId, 'DEAD');
        characterRepository.updateUserCharacter(PLAYER, campaignId, 'character_name', 'Yuki');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* the file is thrown away anyway */ }
    });

    /**
     * The prompt asks for «the PC's ID», and every list the model reads now hands
     * it a short id — the roster, the manifesto, `find_entities`. Resolved as a
     * Discord id it matches nobody and the misspelt name goes through, opening a
     * second history beside the character's own.
     */
    it('resolves an event id the way the model was given it', async () => {
        const result = await validateBatch(campaignId, {
            character_events: [{ id: kanuiiShortId, name: 'Kanui', event: 'Ha parato il colpo.', type: 'ACHIEVEMENT' }],
        } as never);

        expect(result).toBeDefined();
        // Whatever the validator decides to keep, the name must have been
        // corrected to the character that id belongs to — the dead one, not the
        // sheet their player holds now.
        const kept = (result as { character_events?: { keep?: Array<{ name: string }> } }).character_events?.keep ?? [];
        for (const event of kept) expect(event.name).toBe('Kanuii');
    });

    it('names a note\'s author as they were that evening', () => {
        const { segments } = processChronologicalSession(
            [{
                user_id: PLAYER,
                // `character_name` on a transcript line is already the frozen
                // snapshot: `getSessionTranscript` resolves it upstream.
                character_name: 'Kanuii',
                transcription_text: 'Colpisco.',
                timestamp: 1_000,
            }],
            [{ id: 1, session_id: 's', user_id: PLAYER, content: 'ricordare il patto', timestamp: 2_000, created_at: 2_000 }],
            1_000,
            campaignId,
        );

        const note = segments.find(segment => segment.type === 'note')!;
        expect(note.character).toBe('Kanuii');
    });

    it('falls back to the active sheet for somebody who never spoke', () => {
        const { segments } = processChronologicalSession(
            [],
            [{ id: 2, session_id: 's', user_id: PLAYER, content: 'una nota', timestamp: 3_000, created_at: 3_000 }],
            3_000,
            campaignId,
        );

        expect(segments.find(segment => segment.type === 'note')!.character).toBe('Yuki');
    });
});
