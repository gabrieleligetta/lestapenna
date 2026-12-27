/**
 * A card that has been written is no longer owed.
 *
 * `rebuildNpcCard` and `rebuildAtlasCard` ingest directly rather than through their family's
 * `finalize*Sync`, and both used to skip the one line that lowers `rag_sync_needed`. The unit
 * tests around them were green: they asserted the ingest, which happened.
 *
 * Production said the rest. The first sweep reported `{"written":8,"empty":0,"failed":0}` and
 * left exactly those eight entities still flagged — an hourly pass that would have rewritten
 * the same eight cards, and bought the same eight embeddings, for ever. So what is asserted
 * here is the flag and not the call.
 */
// Both now answer whether the memory actually took the text, and the flag is lowered on the
// strength of that answer: `true` is the ordinary case, and the last test here is the other one.
const ingestEntitySnapshot = jest.fn().mockResolvedValue(true);
const ingestWorldEvent = jest.fn().mockResolvedValue(true);
jest.mock('../../../../src/bard/rag', () => ({
    ingestEntitySnapshot: (...args: unknown[]) => ingestEntitySnapshot(...args),
    ingestWorldEvent: (...args: unknown[]) => ingestWorldEvent(...args),
    ingestGenericEvent: jest.fn()
}));
jest.mock('../../../../src/bard/bio', () => ({ generateBio: jest.fn(), generateBioBatch: jest.fn() }));

import { db } from '../../../../src/db/client';
import { initDatabase } from '../../../../src/db/schema';
import { rebuildNpcCard } from '../../../../src/bard/sync/npc';
import { rebuildAtlasCard } from '../../../../src/bard/sync/atlas';
import { rebuildTimelineCard } from '../../../../src/bard/sync/timeline';
import { npcId, placeId } from '../../../fixtures/entities';

const LONG = 'Una colossale voragine ha svelato antiche rovine sommerse da un fiume stagnante.';

describe('rebuilding a card settles the debt that asked for it', () => {
    beforeAll(() => initDatabase());

    beforeEach(() => {
        jest.clearAllMocks();
        for (const table of ['npc_dossier', 'location_atlas', 'world_history', 'campaigns']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare("INSERT INTO campaigns (id, guild_id, name) VALUES (2, 'g1', 'Caelum')").run();
    });

    const flagOf = (sql: string, ...params: unknown[]) =>
        (db.prepare(sql).get(...params) as { rag_sync_needed: number } | undefined)?.rag_sync_needed;

    it('lowers the flag on an npc whose card it wrote', async () => {
        db.prepare(`INSERT INTO npc_dossier (campaign_id, name, description, rag_sync_needed, short_id)
            VALUES (2, 'Vierre', ?, 1, 'tncte')`).run(LONG);

        await expect(rebuildNpcCard(2, npcId(2, 'Vierre'))).resolves.toBe(true);

        expect(ingestEntitySnapshot).toHaveBeenCalled();
        expect(flagOf("SELECT rag_sync_needed FROM npc_dossier WHERE name = 'Vierre'")).toBe(0);
    });

    it('lowers the flag on a place whose card it wrote', async () => {
        db.prepare(`INSERT INTO location_atlas (campaign_id, macro_location, micro_location, description, rag_sync_needed, short_id)
            VALUES (2, 'Pestum', 'Nosocomio', ?, 1, 'ztc6g')`).run(LONG);

        await expect(rebuildAtlasCard(2, placeId(2, 'Pestum', 'Nosocomio'))).resolves.toBe(true);

        expect(ingestEntitySnapshot).toHaveBeenCalled();
        expect(flagOf("SELECT rag_sync_needed FROM location_atlas WHERE micro_location = 'Nosocomio'")).toBe(0);
    });

    it('lowers the flag on a world event, the family the sweep could not reach', async () => {
        // `timeline` declared no `rebuildCard`, so `waitingFor` skipped it: thirty-one events
        // on production were marked dirty and carded by nothing between one session and the
        // next. The handle is the id, because a world event has no name.
        const { lastInsertRowid } = db.prepare(`INSERT INTO world_history (campaign_id, description, event_type, rag_sync_needed)
            VALUES (2, ?, 'CALAMITY', 1)`).run(LONG);

        await expect(rebuildTimelineCard(2, Number(lastInsertRowid))).resolves.toBe(true);

        expect(ingestWorldEvent).toHaveBeenCalled();
        expect(flagOf('SELECT rag_sync_needed FROM world_history WHERE id = ?', lastInsertRowid)).toBe(0);
    });

    it('refuses a world event that belongs to another campaign', async () => {
        // The id arrives from a caller's row rather than from a lookup, so the chronicle it
        // belongs to is checked and not assumed.
        db.prepare("INSERT INTO campaigns (id, guild_id, name) VALUES (3, 'g2', 'Altrove')").run();
        const { lastInsertRowid } = db.prepare(`INSERT INTO world_history (campaign_id, description, event_type, rag_sync_needed)
            VALUES (3, ?, 'CALAMITY', 1)`).run(LONG);

        await expect(rebuildTimelineCard(2, Number(lastInsertRowid))).resolves.toBe(false);

        expect(ingestWorldEvent).not.toHaveBeenCalled();
        expect(flagOf('SELECT rag_sync_needed FROM world_history WHERE id = ?', lastInsertRowid)).toBe(1);
    });

    it('leaves the flag up when there was nothing worth indexing', async () => {
        // Nothing was written, so nothing is settled: the entity still owes a card, and will
        // get one as soon as somebody writes it a description worth indexing.
        db.prepare(`INSERT INTO npc_dossier (campaign_id, name, description, rag_sync_needed, short_id)
            VALUES (2, 'Comparsa', '', 1, 'aaa11')`).run();

        await expect(rebuildNpcCard(2, npcId(2, 'Comparsa'))).resolves.toBe(false);

        expect(ingestEntitySnapshot).not.toHaveBeenCalled();
        expect(flagOf("SELECT rag_sync_needed FROM npc_dossier WHERE name = 'Comparsa'")).toBe(1);
    });

    /**
     * The failure this whole file is about, one layer down.
     *
     * `ingestText` swallows an embedding error on purpose — one unreachable provider must not
     * abort a session's ingestion — and every caller read that silence as success. So the
     * provider went down, the card was never written, and this line lowered the flag anyway:
     * the sweep, the one thing that would have come back for it, never saw the entity again.
     * An hour's delay and never are not the same failure.
     */
    it('leaves the flag up when the memory would not take the card', async () => {
        ingestEntitySnapshot.mockResolvedValueOnce(false);
        db.prepare(`INSERT INTO npc_dossier (campaign_id, name, description, rag_sync_needed, short_id)
            VALUES (2, 'Vierre', ?, 1, 'tncte')`).run(LONG);

        await expect(rebuildNpcCard(2, npcId(2, 'Vierre'))).resolves.toBe(false);

        expect(ingestEntitySnapshot).toHaveBeenCalled();
        expect(flagOf("SELECT rag_sync_needed FROM npc_dossier WHERE name = 'Vierre'")).toBe(1);
    });

    it('leaves a world event flagged when the memory would not take it', async () => {
        ingestWorldEvent.mockResolvedValueOnce(false);
        const { lastInsertRowid } = db.prepare(`INSERT INTO world_history (campaign_id, description, event_type, rag_sync_needed)
            VALUES (2, ?, 'CALAMITY', 1)`).run(LONG);

        await expect(rebuildTimelineCard(2, Number(lastInsertRowid))).resolves.toBe(false);

        expect(flagOf('SELECT rag_sync_needed FROM world_history WHERE id = ?', lastInsertRowid)).toBe(1);
    });
});
