/**
 * The sweep that writes the cards the memory still owes.
 *
 * `rag_sync_needed` was raised by every write and lowered only by the end of a session
 * ingestion, so a campaign edited between sessions kept a memory that did not know about the
 * edits: 51 entities waiting on production, 42 of which had never been carded at all.
 *
 * It is a job in the register rather than a quiet loop, because it spends on the table's own
 * provider account and belongs where every other spend is visible. What is asserted here is
 * what makes that safe to leave running: it asks no model for prose, a table that switched it
 * off is never queued, and the people told about it are the ones who can act on it.
 */
const rebuildNpcCard = jest.fn().mockResolvedValue(true);
jest.mock('../../../src/bard/sync/npc', () => ({
    rebuildNpcCard: (...args: unknown[]) => rebuildNpcCard(...args),
}));

const rebuildTimelineCard = jest.fn().mockResolvedValue(true);
jest.mock('../../../src/bard/sync/timeline', () => ({
    rebuildTimelineCard: (...args: unknown[]) => rebuildTimelineCard(...args),
    syncAllDirtyTimeline: jest.fn(),
}));

const generateBio = jest.fn();
jest.mock('../../../src/bard/bio', () => ({ generateBio, generateBioBatch: jest.fn() }));

const ragSweepEnabled = jest.fn(() => true);
jest.mock('../../../src/bard/ai/resolver', () => ({ ragSweepEnabled: () => ragSweepEnabled() }));
jest.mock('../../../src/bard/ai/scope', () => ({ scopeForCampaign: () => ({ guildId: 'g1', campaignId: 2 }) }));

import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { aiJobRepository } from '../../../src/db/repositories/AiJobRepository';
import { RagSweepService, waitingFor } from '../../../src/api/campaigns/ragSweep.service';
import { enqueueDueSweeps } from '../../../src/services/ragSweepScheduler';

const job = (campaignId = 2) => ({ id: 'j1', campaign_id: campaignId } as never);

describe('the card sweep', () => {
    const sweep = new RagSweepService();
    let nextShortId = 0;

    beforeAll(() => initDatabase());

    beforeEach(() => {
        jest.clearAllMocks();
        rebuildNpcCard.mockResolvedValue(true);
        for (const table of ['ai_job', 'npc_dossier', 'world_history', 'campaign_members', 'campaigns']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare("INSERT INTO campaigns (id, guild_id, name) VALUES (2, 'g1', 'Caelum')").run();
    });

    function dirtyNpc(name: string, dirty = 1) {
        nextShortId += 1;
        db.prepare(`INSERT INTO npc_dossier (campaign_id, name, description, rag_sync_needed, short_id)
            VALUES (2, ?, 'un paladino di Tyr', ?, ?)`)
            .run(name, dirty, `id${String(nextShortId).padStart(3, '0')}`);
    }

    describe('doing the work', () => {
        it('reaches the timeline, which declared no builder and was therefore skipped', async () => {
            // `waitingFor` walks the graph and passes over any family without a `rebuildCard`.
            // `timeline` had none, so thirty-one dirty world events on production were
            // invisible to the only pass that would ever have written them.
            db.prepare(`INSERT INTO world_history (campaign_id, description, event_type, rag_sync_needed)
                VALUES (2, 'Il contagio raggiunse le mura di Pestum.', 'CALAMITY', 1)`).run();

            expect(waitingFor(2).map(entry => entry.family)).toContain('timeline');

            await sweep.run(job());

            expect(rebuildTimelineCard).toHaveBeenCalledWith(2, expect.any(Number));
        });

        it('writes a card for every entity still waiting', async () => {
            dirtyNpc('Vierre');
            dirtyNpc('Helena');
            dirtyNpc('Antoine', 0);

            const outcome = await sweep.run(job());

            expect(outcome.summary).toMatchObject({ written: 2 });
            // The clean one is never touched: a sweep is not a rebuild of everything.
            expect(rebuildNpcCard.mock.calls.map(call => call[1])).not.toContain('Antoine');
        });

        it('asks no model for the prose', async () => {
            dirtyNpc('Vierre');

            await sweep.run(job());

            // The pass that does regenerate prose shortened a place from 203 characters to
            // 37 and deleted its card as a consequence. This one cannot.
            expect(generateBio).not.toHaveBeenCalled();
        });

        it('counts an entity with nothing to index apart from a failure', async () => {
            rebuildNpcCard.mockResolvedValueOnce(false);
            dirtyNpc('Vierre');

            const outcome = await sweep.run(job());

            expect(outcome.summary).toEqual({ written: 0, empty: 1, failed: 0 });
        });

        it('keeps going when one entity throws', async () => {
            rebuildNpcCard.mockRejectedValueOnce(new Error('provider down'));
            dirtyNpc('Vierre');
            dirtyNpc('Helena');

            const outcome = await sweep.run(job());

            expect(outcome.summary).toMatchObject({ written: 1, failed: 1 });
        });

        it('fails the job when nothing at all could be written', async () => {
            // Every one failing and none succeeding is a provider being unreachable, not
            // fifty separate accidents: the runner parks it rather than calling it done.
            rebuildNpcCard.mockRejectedValue(new Error('provider down'));
            dirtyNpc('Vierre');

            await expect(sweep.run(job())).rejects.toThrow(/did not answer/);
        });
    });

    describe('asking for the work', () => {
        it('queues a sweep for a campaign that has cards owing', () => {
            dirtyNpc('Vierre');

            expect(enqueueDueSweeps()).toBe(1);
            const queued = db.prepare("SELECT requested_by FROM ai_job WHERE kind = 'rag-sweep'")
                .all() as Array<{ requested_by: string }>;
            expect(queued).toHaveLength(1);
            // Nobody asked: it belongs to the table, not to whoever was last logged in.
            expect(queued[0].requested_by).toBe('');
        });

        it('queues nothing when the memory is already in step', () => {
            dirtyNpc('Vierre', 0);

            expect(enqueueDueSweeps()).toBe(0);
        });

        it('queues nothing for a table that switched it off', () => {
            // The spend lands on their provider account, so the choice is theirs — and a
            // switch read only by the settings page would be a switch that does nothing.
            ragSweepEnabled.mockReturnValueOnce(false);
            dirtyNpc('Vierre');

            expect(enqueueDueSweeps()).toBe(0);
        });
    });

    describe('who is told about it', () => {
        it('reaches the masters of that table and nobody else', () => {
            db.prepare("INSERT INTO campaign_members (campaign_id, user_id, role) VALUES (2, 'master1', 'MASTER')").run();
            db.prepare("INSERT INTO campaign_members (campaign_id, user_id, role) VALUES (2, 'player1', 'PLAYER')").run();
            dirtyNpc('Vierre');
            enqueueDueSweeps();

            // A player has no say over the provider settings and cannot switch the sweep
            // off, so a cost they cannot act on would be noise in the one place that has to
            // stay worth looking at.
            expect(aiJobRepository.listForUser('master1').map(row => row.kind)).toEqual(['rag-sweep']);
            expect(aiJobRepository.listForUser('player1')).toEqual([]);
            expect(aiJobRepository.listForUser('stranger')).toEqual([]);
        });
    });
});
