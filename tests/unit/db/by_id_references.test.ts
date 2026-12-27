/**
 * The references that were still names, now ids.
 *
 * Every case here is a name that, read later, followed whoever held it then: session 25 of a
 * production campaign called La Regina «La Spietata», a name that two sessions later belonged
 * to another NPC, and the book linked the wrong one.
 */
jest.mock('../../../src/bard/bio', () => ({
    ...jest.requireActual('../../../src/bard/bio'),
    // Under 100 characters: the sync withdraws the PC's card instead of writing one.
    generateBio: jest.fn().mockResolvedValue('Too short for a card.'),
}));

import { db } from '../../../src/db/client';
import { createCampaign, deleteCampaign, characterRepository } from '../../../src/db';
import { npcRepository } from '../../../src/db/repositories/NpcRepository';
import { sessionRepository } from '../../../src/db/repositories/SessionRepository';
import { analystEntryShortId, stampAnalystIds } from '../../../src/services/entityResolver';
import { recordingCharacterId } from '../../../src/db/migrations/1011_recording_character_id';
import { syncCharacterIfNeeded } from '../../../src/bard/sync/character';
import { seedNpc } from '../../fixtures/entities';

const GUILD = 'by-id-guild';

describe('references by id, not by name', () => {
    let campaignId: number;
    beforeAll(() => { campaignId = createCampaign('By id', GUILD); });
    afterAll(() => { try { deleteCampaign(campaignId); } catch { /* the file is thrown away anyway */ } });

    const record = (sessionId: string, userId: string, fields: Record<string, unknown>) => {
        const columns = Object.keys(fields);
        db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status${columns.map((c) => `, ${c}`).join('')})
            VALUES (?, ?, ?, ?, ?, 'PROCESSED'${columns.map(() => ', ?').join('')})`)
            .run(sessionId, `${sessionId}-${userId}-${Math.random()}.flac`, '/tmp/x.flac', userId, Date.now(), ...Object.values(fields));
    };

    describe('the stored analysis', () => {
        it('gains the id of what the evening created, keeps a valid one and leaves an unknown name alone', () => {
            const queen = seedNpc(campaignId, 'La Regina Stamp');
            const known = seedNpc(campaignId, 'Marcell Stamp');
            const analyst: Record<string, any> = {
                npc_events: [{ name: 'La Regina Stamp', event: 'Hosts the dinner.' }, { name: 'Nobody Here', event: '?' }],
                npc_dossier_updates: [{ id: known.short_id, name: 'Marcell Stamp' }],
            };

            expect(stampAnalystIds(campaignId, analyst)).toBe(true);
            expect(analyst.npc_events[0].id).toBe(queen.short_id);
            expect(analyst.npc_events[1].id).toBeUndefined();
            expect(analyst.npc_dossier_updates[0].id).toBe(known.short_id);
            expect(stampAnalystIds(campaignId, analyst)).toBe(false);
        });

        it('keeps meaning the same NPC after it is renamed and its old name is taken', () => {
            const hostess = seedNpc(campaignId, 'La Spietata Stamp');
            const entry = { name: 'La Spietata Stamp' };
            stampAnalystIds(campaignId, { npc_events: [entry] });

            npcRepository.renameNpc(hostess.id, 'La Regina Renamed');
            const general = seedNpc(campaignId, 'La Spietata Stamp');

            expect(analystEntryShortId(campaignId, 'npcs', entry)).toBe(hostess.short_id);
            expect(analystEntryShortId(campaignId, 'npcs', { name: 'La Spietata Stamp' })).toBe(general.short_id);
        });
    });

    it('lists the NPCs a session met by history and links, not by the names its recordings froze', () => {
        const sessionId = 'by-id-npcs';
        sessionRepository.createSession(sessionId, GUILD, campaignId);
        const met = seedNpc(campaignId, 'Met Tonight', '', undefined, undefined, sessionId);
        npcRepository.addNpcEvent(met.id, sessionId, 'Spoke at the gate.', 'INTERACTION', false, Date.now());
        const elsewhere = seedNpc(campaignId, 'Only A Name');
        record(sessionId, 'speaker', { present_npcs: JSON.stringify(['Met Tonight', elsewhere.name]) });

        const names = npcRepository.getSessionEncounteredNPCs(sessionId).map((npc) => npc.name);
        expect(names).toContain('Met Tonight');
        expect(names).not.toContain('Only A Name');
    });

    describe('who spoke', () => {
        it('follows the sheet the recording froze, after a rename', () => {
            const sessionId = 'by-id-speakers';
            sessionRepository.createSession(sessionId, GUILD, campaignId);
            const first = characterRepository.createCharacter('player-1', campaignId, 'Vier');
            record(sessionId, 'player-1', { character_name_snapshot: 'Vier', character_id: first });

            db.prepare('UPDATE characters SET character_name = ? WHERE id = ?').run('Vierre', first);
            // The player has moved on to another sheet: the old fallback would land here.
            db.prepare("UPDATE characters SET status = 'DEAD' WHERE id = ?").run(first);
            characterRepository.createCharacter('player-1', campaignId, 'Heir');

            const [speaker] = sessionRepository.getSessionParticipants(sessionId);
            expect(speaker.character_id).toBe(first);
            expect(speaker.character_name).toBe('Vier');
        });

        it('backfills the sheet from the frozen name only when exactly one sheet has it', () => {
            const sessionId = 'by-id-backfill';
            sessionRepository.createSession(sessionId, GUILD, campaignId);
            const unique = characterRepository.createCharacter('player-2', campaignId, 'Sephirot');
            characterRepository.createCharacter('player-3', campaignId, 'Twin');
            characterRepository.createCharacter('player-4', campaignId, 'Twin');
            record(sessionId, 'player-2', { character_name_snapshot: ' sephirot ' });
            record(sessionId, 'player-3', { character_name_snapshot: 'Twin' });
            record(sessionId, 'dm', { character_name_snapshot: 'Dungeon Master' });

            recordingCharacterId.up(db);

            const ids = Object.fromEntries((db.prepare('SELECT user_id, character_id FROM recordings WHERE session_id = ?')
                .all(sessionId) as Array<{ user_id: string; character_id: number | null }>).map((r) => [r.user_id, r.character_id]));
            expect(ids).toEqual({ 'player-2': unique, 'player-3': null, dm: null });
        });
    });

    it("withdraws a PC's card by its ref, leaving the card of a PC whose name contains it", async () => {
        db.prepare('UPDATE campaigns SET allow_auto_character_update = 1 WHERE id = ?').run(campaignId);
        const pier = characterRepository.createCharacter('player-5', campaignId, 'Pier');
        const piero = characterRepository.createCharacter('player-6', campaignId, 'Piero');
        const card = db.prepare(`INSERT INTO knowledge_fragments
            (campaign_id, content, embedding_model, card_kind, associated_npcs, associated_entity_ids, created_at)
            VALUES (?, ?, 'test', 'CHARACTER_UPDATE', ?, ?, ?)`);
        card.run(campaignId, 'Pier card', JSON.stringify(['Pier']), `pc:${pier}`, Date.now());
        card.run(campaignId, 'Piero card', JSON.stringify(['Piero']), `pc:${piero}`, Date.now());
        sessionRepository.createSession('by-id-cards', GUILD, campaignId);
        characterRepository.addCharacterEvent(pier, 'by-id-cards', 'Grew a beard.', 'GROWTH');

        await syncCharacterIfNeeded(campaignId, pier, true);

        const left = (db.prepare("SELECT content FROM knowledge_fragments WHERE campaign_id = ? AND card_kind = 'CHARACTER_UPDATE'")
            .all(campaignId) as Array<{ content: string }>).map((row) => row.content);
        expect(left).toEqual(['Piero card']);
    });
});
