import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';

describe('a fragment thrown away stays thrown away', () => {
    beforeAll(() => initDatabase());

    beforeEach(() => {
        db.prepare('DELETE FROM recordings').run();
        db.prepare('DELETE FROM recording_tombstone').run();
    });

    it('remembers the name of what it deleted', () => {
        recordingRepository.addRecording('sess-1', 'ghost.ogg', '/tmp/ghost.ogg', 'u1', 1000);

        const removed = recordingRepository.deleteRecording('ghost.ogg', 'suspect bin');

        expect(removed?.filename).toBe('ghost.ogg');
        expect(recordingRepository.isTombstoned('ghost.ogg')).toBe(true);
        // The row is gone: this is what the orphan scan sees, and why it used to recover it.
        expect(recordingRepository.getRecording('ghost.ogg')).toBeUndefined();
    });

    it('says nothing about a fragment nobody deleted', () => {
        recordingRepository.addRecording('sess-1', 'kept.ogg', '/tmp/kept.ogg', 'u1', 1000);
        expect(recordingRepository.isTombstoned('kept.ogg')).toBe(false);
    });

    it('keeps one note per name when the same file is deleted twice', () => {
        recordingRepository.addRecording('sess-1', 'ghost.ogg', '/tmp/ghost.ogg', 'u1', 1000);
        recordingRepository.deleteRecording('ghost.ogg');
        recordingRepository.addRecording('sess-1', 'ghost.ogg', '/tmp/ghost.ogg', 'u1', 1000);
        recordingRepository.deleteRecording('ghost.ogg', 'again');

        const notes = db.prepare('SELECT reason FROM recording_tombstone WHERE filename = ?').all('ghost.ogg');
        expect(notes).toEqual([{ reason: 'again' }]);
    });
});
