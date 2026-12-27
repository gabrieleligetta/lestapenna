/**
 * Finalization can run twice over the same session: a crash between two side
 * effects, `$reprocess`, `$racconta`. The history tables are append-only and
 * the alignment scores are recomputed from them, while faction reputation is
 * accumulated — so a replayed event used to move the numbers a second time.
 *
 * What a human wrote is exempt: repeating yourself on purpose is data, not a
 * replay.
 */

import { randomUUID as uuidv4 } from 'crypto';
import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { characterRepository } from '../../../src/db/repositories/CharacterRepository';
import { npcRepository } from '../../../src/db/repositories/NpcRepository';
import { factionRepository } from '../../../src/db/repositories/FactionRepository';
import { db } from '../../../src/db';
import { seedNpc, npcId, factionId, characterId } from '../../fixtures/entities';

const GUILD = 'test_replayed_events';
let campaignId: number;
let sessionId: string;

const countRows = (table: string, column: string, name: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE campaign_id = ? AND ${column} = ?`)
        .get(campaignId, name) as { n: number }).n;

beforeAll(() => {
    wipeDatabase();
    campaignId = campaignRepository.createCampaign(GUILD, 'Replayed events');
    sessionId = uuidv4();
});

afterAll(() => {
    wipeDatabase();
});

describe('replaying a session', () => {
    it('does not count a generated character event twice', () => {
        characterRepository.updateUserCharacter('user-1', campaignId, 'character_name', 'Mira');
        const apply = () => characterRepository.addCharacterEvent(
            characterId(campaignId, 'Mira'), sessionId, 'Saves the caravan', 'ACHIEVEMENT', false, undefined, 5, 0,
        );

        apply();
        apply();

        expect(countRows('character_history', 'character_name', 'Mira')).toBe(1);
        expect((db.prepare('SELECT moral_score FROM characters WHERE campaign_id = ? AND character_name = ?')
            .get(campaignId, 'Mira') as { moral_score: number }).moral_score).toBe(32);
    });

    it('does not count a generated NPC event twice', () => {
        seedNpc(campaignId, 'Leosin', 'A monk', undefined, undefined, sessionId);
        const apply = () => npcRepository.addNpcEvent(npcId(campaignId, 'Leosin'), sessionId, 'Frees a prisoner', 'ACHIEVEMENT', false, undefined, 5, 0,
        );

        apply();
        apply();

        expect(countRows('npc_history', 'npc_name', 'Leosin')).toBe(1);
        expect(npcRepository.findNpcByName(campaignId, 'Leosin')).toMatchObject({ moral_score: 32 });
    });

    it('does not apply an accumulated reputation change twice', () => {
        factionRepository.createFaction(campaignId, 'Grey Watch', { description: 'Militia', type: 'ORGANIZATION' });
        const apply = () => factionRepository.addFactionEvent(factionId(campaignId, 'Grey Watch'), sessionId, 'Helped the party', 'REPUTATION_CHANGE', false, 10, 5, 0,
        );

        apply();
        apply();

        expect(countRows('faction_history', 'faction_name', 'Grey Watch')).toBe(1);
        expect(db.prepare(`SELECT reputation_score FROM faction_reputation
            WHERE campaign_id = ? AND faction_id = (SELECT id FROM factions WHERE campaign_id = ? AND name = ?)`)
            .get(campaignId, campaignId, 'Grey Watch')).toMatchObject({ reputation_score: 10 });
    });

    it('keeps a repeated manual event, because a human meant it', () => {
        characterRepository.updateUserCharacter('user-2', campaignId, 'character_name', 'Aldric');
        const apply = () => characterRepository.addCharacterEvent(
            characterId(campaignId, 'Aldric'), sessionId, 'Drinks at the inn', 'GROWTH', true, undefined, 0, 0,
        );

        apply();
        apply();

        expect(countRows('character_history', 'character_name', 'Aldric')).toBe(2);
    });
});
