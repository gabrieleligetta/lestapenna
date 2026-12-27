/**
 * The resolver turns an outside reference into a row: short id first, exact name next, alias
 * last; a place id only where it agrees with the names beside it.
 */
import { initDatabase, createCampaign, deleteCampaign } from '../../../src/db';
import { db } from '../../../src/db/client';
import { resolveEntity, resolveEntityId } from '../../../src/services/entityResolver';
import { findByName, getById, historyOf, markDirty, clearDirty, nameCopy, generatedEventExists } from '../../../src/db/repositories/shared';

describe('resolving an outside reference', () => {
    let campaignId: number;
    let other: number;

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Resolver', 'test-guild-resolver');
        other = createCampaign('Elsewhere', 'test-guild-resolver');
        db.prepare("INSERT INTO npc_dossier (campaign_id, name, aliases, short_id) VALUES (?, 'Marcell', 'il cavaliere,ser marcell', 'mrc01')").run(campaignId);
        db.prepare("INSERT INTO npc_dossier (campaign_id, name, short_id) VALUES (?, 'Remì', 'rem01')").run(campaignId);
        db.prepare("INSERT INTO npc_dossier (campaign_id, name, short_id) VALUES (?, 'Marcell', 'mrc99')").run(other);
        db.prepare("INSERT INTO location_atlas (campaign_id, macro_location, micro_location, short_id) VALUES (?, 'Bellum', 'Bastiglia', 'bst01')").run(campaignId);
    });
    afterAll(() => {
        for (const id of [campaignId, other]) try { deleteCampaign(id); } catch { /* */ }
    });

    const npc = (name: string) => (db.prepare('SELECT id FROM npc_dossier WHERE campaign_id = ? AND name = ?').get(campaignId, name) as any).id;

    it('lets the short id win over the name beside it', () => {
        expect(resolveEntityId(campaignId, 'npcs', { id: '#rem01', names: ['Marcell'] })).toBe(npc('Remì'));
    });

    it('falls back to the exact name, then to an alias, within the campaign only', () => {
        expect(resolveEntityId(campaignId, 'npcs', { names: ['marcell'] })).toBe(npc('Marcell'));
        expect(resolveEntityId(campaignId, 'npcs', { names: ['Il Cavaliere'] })).toBe(npc('Marcell'));
        expect(resolveEntityId(campaignId, 'npcs', { id: 'mrc99' })).toBeNull();
        expect(resolveEntityId(campaignId, 'npcs', { names: ['Marcel'] })).toBeNull();
    });

    it('takes a place id only where it agrees with the names beside it', () => {
        expect(resolveEntity<any>(campaignId, 'locations', { id: 'bst01', names: ['bellum', 'BASTIGLIA'] })?.short_id).toBe('bst01');
        expect(resolveEntity(campaignId, 'locations', { id: 'bst01', names: ['Caelum', 'Ateneo'] })).toBeNull();
        expect(resolveEntity<any>(campaignId, 'locations', { id: 'bst01' })?.short_id).toBe('bst01');
    });

    it('offers the primitives by id that the repositories are built on', () => {
        const id = npc('Marcell');
        expect(getById<any>('npcs', id)?.name).toBe('Marcell');
        expect(findByName<any>('npcs', campaignId, ['MARCELL'])?.id).toBe(id);

        markDirty('npcs', id);
        expect(getById<any>('npcs', id)?.rag_sync_needed).toBe(1);
        clearDirty('npcs', id);
        expect(getById<any>('npcs', id)?.rag_sync_needed).toBe(0);

        db.prepare(`INSERT INTO npc_history (campaign_id, entity_id, npc_name, session_id, description, event_type, timestamp, is_manual)
            VALUES (?, ?, ${nameCopy('npcs')}, 's1', 'Giura fedeltà.', 'ALLIANCE', 1, 0)`).run(campaignId, id, id);
        expect(historyOf<any>('npcs', id)).toEqual([expect.objectContaining({ npc_name: 'Marcell', description: 'Giura fedeltà.' })]);
        expect(generatedEventExists('npcs', id, 's1', 'Giura fedeltà.')).toBe(true);
        expect(generatedEventExists('npcs', id, 's2', 'Giura fedeltà.')).toBe(false);
    });
});
