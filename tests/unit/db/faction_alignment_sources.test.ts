/**
 * Where a faction's alignment comes from.
 *
 *  - its own weighted events (the starting label, its acts as a body);
 *  - every weighted event of its CURRENT active leaders and members, tagged
 *    or not, read live from the member's history: joining brings them in,
 *    leaving takes them out, and nothing is copied into faction_history;
 *    allies, enemies and prisoners do not count;
 *  - never, for the party, the PCs' own growth.
 *
 * Plus the memberships a person set, which ingestion must not undo.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { npcRepository } from '../../../src/db/repositories/NpcRepository';
import { characterRepository } from '../../../src/db/repositories/CharacterRepository';
import { factionRepository } from '../../../src/db/repositories/FactionRepository';
import { eventRepository } from '../../../src/db/repositories/EventRepository';
import { realignDriftedFactions, seedFactionAlignments } from '../../../src/db/maintenance/factionAlignmentSeed';
import { db } from '../../../src/db';
import { seedNpc, npcId, factionId, characterId } from '../../fixtures/entities';

const SESSION = 'sess-faction-sources';
let campaignId: number;

function faction(name: string) {
    return factionRepository.findFactionByName(campaignId, name)!;
}

function npc(name: string) {
    seedNpc(campaignId, name, 'Test NPC', undefined, undefined, SESSION);
    return npcRepository.findNpcByName(campaignId, name)!;
}

beforeEach(() => {
    wipeDatabase();
    campaignId = campaignRepository.createCampaign('Faction Sources', 'test_faction_sources');
});

describe('member actions', () => {
    test('count while the actor is an active member, retroactively, and stop when they leave', () => {
        const cult = factionRepository.createFaction(campaignId, 'Cult of Tyr')!;
        const antoine = npc('Antoine');

        // Before Antoine is a member: an interaction, no weight.
        npcRepository.addNpcEvent(npcId(campaignId, 'Antoine'), SESSION, 'Hands over the last supplies', 'ALLIANCE', false, undefined, 5, 0, cult.id);
        expect(faction('Cult of Tyr').moral_score).toBe(0);

        expect(factionRepository.addAffiliation(cult.id, 'npc', antoine.id, { role: 'LEADER' })).toBe('created');
        expect(faction('Cult of Tyr').moral_score).toBe(50);
        expect(faction('Cult of Tyr').alignment_moral).toBe('GOOD');

        expect(factionRepository.removeAffiliation(cult.id, 'npc', antoine.id)).toBe(true);
        expect(faction('Cult of Tyr').moral_score).toBe(0);

        expect(factionRepository.addAffiliation(cult.id, 'npc', antoine.id)).toBe('reactivated');
        expect(faction('Cult of Tyr').moral_score).toBe(50);
    });

    test('untagged events count, and so do events aimed at another faction — for the member\'s faction only', () => {
        const cult = factionRepository.createFaction(campaignId, 'Cult')!;
        const empire = factionRepository.createFaction(campaignId, 'Empire')!;
        const vier = npc('Vier');
        // Events from before the faction existed: they could never have been tagged.
        npcRepository.addNpcEvent(npcId(campaignId, 'Vier'), SESSION, 'Spreads the plague', 'BETRAYAL', false, undefined, -5, 0);
        factionRepository.addAffiliation(cult.id, 'npc', vier.id, { role: 'LEADER' });
        expect(faction('Cult').moral_score).toBe(-50);

        npcRepository.addNpcEvent(npcId(campaignId, 'Vier'), SESSION, 'Spies on the Empire', 'BETRAYAL', false, undefined, -3, -6, empire.id);

        expect(faction('Cult')).toMatchObject({ moral_score: -40, ethical_score: -60 });
        expect(faction('Empire').moral_score).toBe(0);
    });

    test('allies, enemies and prisoners do not act as the faction; changing the role recomputes', () => {
        const cult = factionRepository.createFaction(campaignId, 'Cult')!;
        const ciri = npc('Ciri');
        npcRepository.addNpcEvent(npcId(campaignId, 'Ciri'), SESSION, 'Frees the captives', 'ALLIANCE', false, undefined, 6, 0);

        factionRepository.addAffiliation(cult.id, 'npc', ciri.id, { role: 'PRISONER' });
        expect(faction('Cult').moral_score).toBe(0);

        expect(factionRepository.addAffiliation(cult.id, 'npc', ciri.id, { role: 'MEMBER' })).toBe('role_changed');
        expect(faction('Cult').moral_score).toBe(60);

        factionRepository.addAffiliation(cult.id, 'npc', ciri.id, { role: 'ALLY' });
        expect(faction('Cult').moral_score).toBe(0);
    });

    test('the boot pass realigns only factions whose stored score drifted', () => {
        const cult = factionRepository.createFaction(campaignId, 'Cult')!;
        factionRepository.createFaction(campaignId, 'Quiet');
        const vier = npc('Vier');
        factionRepository.addAffiliation(cult.id, 'npc', vier.id);
        npcRepository.addNpcEvent(npcId(campaignId, 'Vier'), SESSION, 'Heals the refugees', 'ALLIANCE', false, undefined, 4, 0);
        db.prepare(`UPDATE factions SET moral_score = 0, rag_sync_needed = 0 WHERE campaign_id = ?`).run(campaignId);

        realignDriftedFactions();

        expect(faction('Cult')).toMatchObject({ moral_score: 40, rag_sync_needed: 1 });
        expect(faction('Quiet').rag_sync_needed).toBe(0);
    });

    test('are never copied into faction_history, and legacy copies are ignored', () => {
        const cult = factionRepository.createFaction(campaignId, 'Cult')!;
        const vier = npc('Vier');
        factionRepository.addAffiliation(cult.id, 'npc', vier.id);
        npcRepository.addNpcEvent(npcId(campaignId, 'Vier'), SESSION, 'Heals the refugees', 'ALLIANCE', false, undefined, 4, 0, cult.id);

        db.prepare(`
            INSERT INTO faction_history (campaign_id, faction_name, session_id, event_type, description, timestamp, is_manual, reputation_change_value, moral_weight, ethical_weight, entity_id)
            VALUES (?, 'Cult', NULL, 'GENERIC', 'Contributo membro', ?, 0, 0, -10, -10, ?)
        `).run(campaignId, Date.now(), cult.id);
        factionRepository.recomputeAlignments(campaignId);

        expect(faction('Cult').moral_score).toBe(40);
        expect(factionRepository.getMemberContributions(campaignId, cult.id).map(e => e.source_name)).toEqual(['Vier']);
    });

    test('editing or deleting the member event recomputes the faction', () => {
        const cult = factionRepository.createFaction(campaignId, 'Cult')!;
        const vier = npc('Vier');
        factionRepository.addAffiliation(cult.id, 'npc', vier.id);
        npcRepository.addNpcEvent(npcId(campaignId, 'Vier'), SESSION, 'Heals the refugees', 'ALLIANCE', false, undefined, 4, 0, cult.id);
        const [event] = factionRepository.getMemberContributions(campaignId, cult.id);

        eventRepository.updateEvent('npc_history', event.id, 'Heals the refugees', undefined, undefined, undefined, { moral_weight: -6 });
        expect(faction('Cult').moral_score).toBe(-60);

        eventRepository.deleteEvent('npc_history', event.id);
        expect(faction('Cult').moral_score).toBe(0);
    });

    test('the party ignores its PCs\' own events even when tagged on it', () => {
        const party = factionRepository.createFaction(campaignId, 'The Party', { isParty: true })!;
        characterRepository.updateUserCharacter('pc-1', campaignId, 'character_name', 'Aria');
        const rowid = characterRepository.getCharacterRowId('pc-1', campaignId)!;
        factionRepository.addAffiliation(party.id, 'pc', rowid);

        characterRepository.addCharacterEvent(characterId(campaignId, 'Aria'), SESSION, 'Steals from a beggar', 'GROWTH', false, undefined, -8, -8, party.id);

        expect(faction('The Party').moral_score).toBe(0);
    });
});

describe('starting alignment', () => {
    test('becomes a weighted event that later events dilute', () => {
        factionRepository.createFaction(campaignId, 'Empire');
        expect(factionRepository.seedInitialAlignment(factionId(campaignId, 'Empire'), 'NEUTRAL', 'LAWFUL', SESSION)).toBe(true);

        expect(faction('Empire')).toMatchObject({ moral_score: 0, ethical_score: 30, alignment_moral: 'NEUTRAL', alignment_ethical: 'LAWFUL' });
        const [seed] = factionRepository.getFactionHistory(factionId(campaignId, 'Empire'));
        expect(seed).toMatchObject({ event_type: 'INITIAL_ALIGNMENT', moral_weight: 0, ethical_weight: 3 });

        factionRepository.addFactionEvent(factionId(campaignId, 'Empire'), SESSION, 'Breaks the treaty', 'GENERIC', false, 0, 0, -7);
        expect(faction('Empire').ethical_score).toBe(-20);
        expect(faction('Empire').alignment_ethical).toBe('NEUTRAL');
    });

    test('neutral on both axes writes nothing', () => {
        factionRepository.createFaction(campaignId, 'Nobody');
        expect(factionRepository.seedInitialAlignment(factionId(campaignId, 'Nobody'), 'NEUTRAL', 'NEUTRAL', SESSION)).toBe(false);
        expect(factionRepository.getFactionHistory(factionId(campaignId, 'Nobody'))).toHaveLength(0);
    });

    test('the boot backfill seeds existing factions once, skips the party, and a deleted seed stays deleted', () => {
        factionRepository.createFaction(campaignId, 'Empire');
        factionRepository.createFaction(campaignId, 'The Party', { isParty: true });
        db.prepare(`UPDATE factions SET alignment_moral = 'GOOD', alignment_ethical = 'LAWFUL', alignment_seeded = 0 WHERE campaign_id = ?`)
            .run(campaignId);

        seedFactionAlignments();
        expect(faction('Empire')).toMatchObject({ moral_score: 30, ethical_score: 30 });
        expect(factionRepository.getFactionHistory(factionId(campaignId, 'The Party'))).toHaveLength(0);

        const [seed] = factionRepository.getFactionHistory(factionId(campaignId, 'Empire'));
        eventRepository.deleteEvent('faction_history', seed.id);
        seedFactionAlignments();
        expect(factionRepository.getFactionHistory(factionId(campaignId, 'Empire'))).toHaveLength(0);
    });
});

describe('manual memberships', () => {
    test('ingestion neither changes the role nor ends a membership a person set', () => {
        const cult = factionRepository.createFaction(campaignId, 'Cult')!;
        const vier = npc('Vier');
        expect(factionRepository.addAffiliation(cult.id, 'npc', vier.id, { role: 'LEADER', isManual: true })).toBe('created');

        expect(factionRepository.addAffiliation(cult.id, 'npc', vier.id, { role: 'MEMBER' })).toBe('protected');
        expect(factionRepository.removeAffiliation(cult.id, 'npc', vier.id)).toBe(false);

        const [member] = factionRepository.listFactionMembersDetailed(cult.id);
        expect(member).toMatchObject({ role: 'LEADER' });
        expect(factionRepository.removeAffiliation(cult.id, 'npc', vier.id, { isManual: true })).toBe(true);
    });

    test('a repeated join with the same role is unchanged, a new role is reported', () => {
        const cult = factionRepository.createFaction(campaignId, 'Cult')!;
        const vier = npc('Vier');
        factionRepository.addAffiliation(cult.id, 'npc', vier.id, { role: 'MEMBER' });
        expect(factionRepository.addAffiliation(cult.id, 'npc', vier.id, { role: 'MEMBER' })).toBe('unchanged');
        expect(factionRepository.addAffiliation(cult.id, 'npc', vier.id, { role: 'LEADER' })).toBe('role_changed');
    });
});
