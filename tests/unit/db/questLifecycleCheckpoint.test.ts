/**
 * The last paid stage of the summary that could still be bought twice.
 *
 * Every act is checkpointed, so a failure after the acts resumed them for free
 * and then replayed the quest-lifecycle agent in full, at full price. It is
 * stored as the analyst work it is, under act 0: the acts own 1..n, so the slot
 * is free, and the table's CHECK constraint allows no third role name.
 */

import { initDatabase } from '../../../src/db/schema';
import { wipeDatabase } from '../../../src/db/maintenance';
import { db } from '../../../src/db/client';
import { getSessionSummaryCheckpoint, saveSessionSummaryCheckpoint } from '../../../src/db';
import { summaryCheckpointHash } from '../../../src/bard/summary/checkpoints';

const SESSION = 'lifecycle-session';
const run = { data: { decisions: [{ id: 'q1', action: 'STATUS_CHANGE' }] }, tokens: { input: 900, output: 120 } };

beforeEach(() => {
    initDatabase();
    wipeDatabase();
    // The checkpoints hang off a real session by foreign key.
    db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?)').run(SESSION, 'guild-1');
});

it('gives the run back for the same inputs, under act 0', () => {
    const hash = summaryCheckpointHash(['quest-lifecycle', 7, 'the whole evening', 'manifesto']);

    saveSessionSummaryCheckpoint(SESSION, 0, 'analyst', hash, run);

    expect(getSessionSummaryCheckpoint(SESSION, 0, 'analyst', hash)).toEqual(run);
});

it('misses when anything the agent reads has changed', () => {
    const hash = summaryCheckpointHash(['quest-lifecycle', 7, 'the whole evening', 'manifesto']);
    saveSessionSummaryCheckpoint(SESSION, 0, 'analyst', hash, run);

    const afterEdit = summaryCheckpointHash(['quest-lifecycle', 7, 'the evening, corrected', 'manifesto']);

    expect(getSessionSummaryCheckpoint(SESSION, 0, 'analyst', afterEdit)).toBeNull();
});

it('does not collide with the first act, which is where the confusion would be', () => {
    const hash = summaryCheckpointHash(['quest-lifecycle', 7]);
    saveSessionSummaryCheckpoint(SESSION, 0, 'analyst', hash, run);
    saveSessionSummaryCheckpoint(SESSION, 1, 'analyst', hash, { data: 'act one' });

    expect(getSessionSummaryCheckpoint(SESSION, 0, 'analyst', hash)).toEqual(run);
    expect(getSessionSummaryCheckpoint(SESSION, 1, 'analyst', hash)).toEqual({ data: 'act one' });
});
