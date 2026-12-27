/**
 * Which character a sync lands on.
 *
 * `syncAllDirtyCharacters` reads the rows that need reindexing and then used to
 * re-enter the sync through `user_id` — resolving back to whichever sheet that
 * player is playing. For as long as a player could only ever have one character
 * the round trip was harmless. It stopped being harmless the moment they could
 * have two, and it could only lose: reprocessing an old session marks the
 * character who was in it dirty, and that character may be dead.
 *
 * Demonstrated on a copy of production before the fix: the batch announced
 * «1 PG» naming Kanuii and then logged `Kanuii → Yuki: nessun nuovo evento`. The
 * flag was cleared on the heir, the dead one stayed dirty for ever, and with
 * events to integrate the heir's biography would have been rewritten out of a
 * dead character's history.
 *
 * These use the no-new-events path on purpose: it clears the flag without
 * calling a model, which is enough to say where the write landed.
 */
import { createCampaign, deleteCampaign, db, characterRepository } from '../../../src/db';
import { syncAllDirtyCharacters } from '../../../src/bard/sync/character';

const PLAYER = 'user-with-a-past';

describe('who a character sync writes to', () => {
    let campaignId: number;
    let deadId: number;
    let heirId: number;

    beforeAll(() => {
        campaignId = createCampaign('Sync routing', 'sync-guild');
        db.prepare('UPDATE campaigns SET allow_auto_character_update = 1 WHERE id = ?').run(campaignId);

        characterRepository.updateUserCharacter(PLAYER, campaignId, 'character_name', 'Kanuii');
        // A biography each: with none, the no-new-events path answers null and
        // the batch reports nothing, which would hide where the write went.
        characterRepository.updateUserCharacter(PLAYER, campaignId, 'description', 'Un monaco minotauro.');
        deadId = characterRepository.getCharacterRowId(PLAYER, campaignId)!;
        characterRepository.succeedCharacter(PLAYER, campaignId, 'DEAD');
        characterRepository.updateUserCharacter(PLAYER, campaignId, 'character_name', 'Yuki');
        characterRepository.updateUserCharacter(PLAYER, campaignId, 'description', 'Una ladra tabaxi.');
        heirId = characterRepository.getCharacterRowId(PLAYER, campaignId)!;
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* the file is thrown away anyway */ }
    });

    const flags = () => Object.fromEntries(
        (db.prepare('SELECT id, rag_sync_needed FROM characters WHERE campaign_id = ?')
            .all(campaignId) as Array<{ id: number; rag_sync_needed: number }>)
            .map(row => [row.id, row.rag_sync_needed]),
    );

    it('reaches the character that is dirty, even when they are no longer played', async () => {
        db.prepare('UPDATE characters SET rag_sync_needed = 0 WHERE campaign_id = ?').run(campaignId);
        db.prepare('UPDATE characters SET rag_sync_needed = 1 WHERE id = ?').run(deadId);

        const result = await syncAllDirtyCharacters(campaignId);

        expect(result.names).toEqual(['Kanuii']);
        // The dead one is what got cleared. Keyed on the player it was the heir,
        // and the dead one stayed dirty on every pass for ever after.
        expect(flags()[deadId]).toBe(0);
        expect(flags()[heirId]).toBe(0);
    });

    it('leaves the character nobody flagged alone', async () => {
        db.prepare('UPDATE characters SET rag_sync_needed = 0 WHERE campaign_id = ?').run(campaignId);
        db.prepare('UPDATE characters SET rag_sync_needed = 1 WHERE id = ?').run(heirId);

        const result = await syncAllDirtyCharacters(campaignId);

        expect(result.names).toEqual(['Yuki']);
    });
});
