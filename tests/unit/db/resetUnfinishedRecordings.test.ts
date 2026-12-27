/**
 * What a redeploy must not destroy.
 *
 * A fragment sitting in a provider batch is QUEUED and carries that batch's
 * note. Boot recovery used to wipe both unconditionally, which turned a session
 * mid-batch into one that looked untranscribed — and the next pass would have
 * bought all of it from Gemini a second time.
 */

import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { wipeDatabase } from '../../../src/db/maintenance';
import { batchSubmittedNote, recordingRepository } from '../../../src/db/repositories/RecordingRepository';
import { sessionRepository } from '../../../src/db/repositories/SessionRepository';

const SESSION = 'reset-session';
const JOB = 'batches/paid';

function seed(filename: string, status: string, errorLog: string | null) {
    db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, error_log)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(SESSION, filename, `/tmp/${filename}`, 'u1', 1, status, errorLog);
}

const statusOf = (filename: string) =>
    (db.prepare('SELECT status, error_log FROM recordings WHERE filename = ?').get(filename) as any);

beforeEach(() => {
    initDatabase();
    wipeDatabase();
    db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?)').run(SESSION, 'guild-1');
});

it('leaves the fragments a live batch is holding exactly where they are', () => {
    sessionRepository.setBatchTranscriptionJob(SESSION, {
        provider: 'gemini', jobName: JOB, submittedAt: 1, model: 'gemini-3.8-flash',
        fileCount: 1, keys: ['inbatch.ogg'],
    } as never);
    seed('inbatch.ogg', 'QUEUED', batchSubmittedNote(JOB));

    recordingRepository.resetUnfinishedRecordings(SESSION);

    expect(statusOf('inbatch.ogg')).toMatchObject({
        status: 'QUEUED', error_log: batchSubmittedNote(JOB),
    });
});

it('still rewinds everything else, including a note from an older batch', () => {
    sessionRepository.setBatchTranscriptionJob(SESSION, {
        provider: 'gemini', jobName: JOB, submittedAt: 1, model: 'gemini-3.8-flash',
        fileCount: 1, keys: ['inbatch.ogg'],
    } as never);
    seed('stale.ogg', 'QUEUED', batchSubmittedNote('batches/yesterday'));
    seed('broken.ogg', 'ERROR', 'boom');
    seed('midflight.ogg', 'PROCESSING', null);

    recordingRepository.resetUnfinishedRecordings(SESSION);

    for (const name of ['stale.ogg', 'broken.ogg', 'midflight.ogg']) {
        expect(statusOf(name)).toMatchObject({ status: 'PENDING', error_log: null });
    }
});

it('rewinds a queued fragment when no batch is live at all', () => {
    seed('orphan.ogg', 'QUEUED', batchSubmittedNote(JOB));

    recordingRepository.resetUnfinishedRecordings(SESSION);

    expect(statusOf('orphan.ogg')).toMatchObject({ status: 'PENDING', error_log: null });
});
