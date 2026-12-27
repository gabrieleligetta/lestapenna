/**
 * A use case that writes twice commits both or neither.
 *
 * The failure is real rather than mocked: a TEMP trigger makes the second write of each use case
 * abort, and the test reads what the first one left behind.
 */
jest.mock('../../../src/bard', () => ({
    deduplicateItemBatch: jest.fn(async (items: unknown[]) => items),
    reconcileItemName: jest.fn(async () => null),
    ingestLootEvent: jest.fn(),
    ingestBioEvent: jest.fn(),
    ingestWorldEvent: jest.fn(),
    cleanEntityName: (name: string) => ({ name, extra: null }),
}));

import { db } from '../../../src/db/client';
import { createCampaign, deleteCampaign, findInventoryItemByName } from '../../../src/db';
import { questRepository } from '../../../src/db/repositories/QuestRepository';
import { sessionRepository } from '../../../src/db/repositories/SessionRepository';
import { processValidatedEvents } from '../../../src/publisher/services/validatedEventIngestion';

const abortOn = (table: string, statement: 'INSERT' | 'DELETE') =>
    db.exec(`CREATE TEMP TRIGGER abort_${table} BEFORE ${statement} ON ${table}
        BEGIN SELECT RAISE(ABORT, 'second write refused'); END`);
const allow = (table: string) => db.exec(`DROP TRIGGER IF EXISTS temp.abort_${table}`);

// By message, not `rejects.toThrow`: the native module keeps the SqliteError class of the first
// test file a worker loaded, which in later files is not `instanceof Error` and reads as no throw.
const failureOf = (run: Promise<unknown>) => run.then(() => 'no failure', (error: { message: string }) => error.message);

describe('atomic use cases', () => {
    let campaignId: number;
    beforeAll(() => { campaignId = createCampaign('Atomic', 'test-guild-atomic'); });
    afterAll(() => { deleteCampaign(campaignId); });
    afterEach(() => { for (const table of ['quest_history', 'inventory_history', 'session_logs']) allow(table); });

    const events = (loot: unknown[], lootRemoved: unknown[] = []) => ({
        character_events: { keep: [] }, npc_events: { keep: [] }, world_events: { keep: [] }, artifact_events: { keep: [] },
        loot: { keep: loot }, loot_removed: { keep: lootRemoved }, quests: { keep: [] },
    });

    it('a manual quest does not exist without its CREATED event', () => {
        abortOn('quest_history', 'INSERT');
        expect(() => questRepository.createManualQuest(campaignId, { title: 'Mai nata', status: 'OPEN' as never, type: 'MAJOR' as never }))
            .toThrow(/second write refused/);
        expect(questRepository.findQuestByTitle(campaignId, 'Mai nata')).toBeNull();
    });

    it('loot is not counted without its history line', async () => {
        abortOn('inventory_history', 'INSERT');
        expect(await failureOf(processValidatedEvents(campaignId, 's1', events([{ name: 'Rubino', quantity: 2 }]), 1000))).toBe('second write refused');
        expect(findInventoryItemByName(campaignId, 'Rubino')).toBeNull();
    });

    it('a spent item keeps its quantity when the history line cannot be written', async () => {
        await processValidatedEvents(campaignId, 's1', events([{ name: 'Smeraldo', quantity: 3 }]), 1000);
        abortOn('inventory_history', 'INSERT');
        expect(await failureOf(processValidatedEvents(campaignId, 's1', events([], [{ name: 'Smeraldo', quantity: 1 }]), 1000))).toBe('second write refused');
        expect(findInventoryItemByName(campaignId, 'Smeraldo')!.quantity).toBe(3);
    });

    it('sees every open quest when it looks for a duplicate, not the first page', () => {
        const distinct = (i: number) => `${String.fromCharCode(97 + i).repeat(8)} ${(i * 7919).toString(36).repeat(4)}`;
        for (let i = 0; i < 25; i++) questRepository.addQuest(campaignId, distinct(i), 's1', 'x');
        const last = questRepository.findQuestByTitle(campaignId, distinct(24))!;
        expect(questRepository.addQuest(campaignId, `${distinct(24)}!`, 's1', 'y')).toBe(last.id);
    });

    it('clearing a session is all or nothing', () => {
        db.prepare(`INSERT INTO world_history (campaign_id, session_id, description, event_type, timestamp, short_id)
            VALUES (?, 'clear-me', 'evento', 'EVENT', 1, 'clr11')`).run(campaignId);
        abortOn('session_logs', 'DELETE');
        db.prepare(`INSERT INTO session_logs (session_id, content) VALUES ('clear-me', 'riga')`).run();
        expect(() => sessionRepository.clearSessionDerivedData('clear-me')).toThrow(/second write refused/);
        expect(db.prepare(`SELECT COUNT(*) FROM world_history WHERE session_id = 'clear-me'`).pluck().get()).toBe(1);
    });
});
