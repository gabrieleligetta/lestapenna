import { db } from '../../../src/db';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';
import { sessionPhaseManager } from '../../../src/services/SessionPhaseManager';

const SESSION_ID = 'test-done-session-with-failed-audio';

describe('session recovery state', () => {
    beforeEach(() => {
        db.prepare('DELETE FROM recordings WHERE session_id = ?').run(SESSION_ID);
        db.prepare('DELETE FROM sessions WHERE session_id = ?').run(SESSION_ID);
        db.prepare(`
            INSERT INTO sessions (session_id, processing_phase, phase_started_at)
            VALUES (?, 'DONE', ?)
        `).run(SESSION_ID, Date.now());
    });

    afterEach(() => {
        db.prepare('DELETE FROM recordings WHERE session_id = ?').run(SESSION_ID);
        db.prepare('DELETE FROM sessions WHERE session_id = ?').run(SESSION_ID);
    });

    function addRecording(filename: string, status: string, error: string | null = null): void {
        db.prepare(`
            INSERT INTO recordings (session_id, filename, filepath, timestamp, status, error_log)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(SESSION_ID, filename, `/tmp/${filename}`, Date.now(), status, error);
    }

    it('recovers a DONE session when one of its recordings is terminally failed', () => {
        addRecording('failed.flac', 'ERROR', 'remote unavailable');

        expect(sessionPhaseManager.getRecoveryStartPhase(SESSION_ID, 'DONE')).toBe('TRANSCRIBING');

        const recordings = recordingRepository.resetUnfinishedRecordings(SESSION_ID);
        expect(recordings).toEqual(expect.arrayContaining([
            expect.objectContaining({ filename: 'failed.flac', status: 'PENDING', error_log: null }),
        ]));
    });

    it('does not reopen a genuinely completed DONE session', () => {
        addRecording('complete.flac', 'PROCESSED');

        expect(sessionPhaseManager.getRecoveryStartPhase(SESSION_ID, 'DONE')).toBeNull();
    });

    it('leaves a session given up after the owner deadline at rest at boot', () => {
        addRecording('parked.flac', 'PENDING');
        sessionPhaseManager.markFailed(SESSION_ID, 'BLOCKED_GAVE_UP after 7d: storage degraded');

        expect(sessionPhaseManager.resumesAtBoot(SESSION_ID)).toBe(false);
    });

    it('leaves a transcription hole for platform intervention across restarts', () => {
        addRecording('hole.flac', 'ERROR', 'TRANSCRIPT_RECOVERY_EXHAUSTED');
        db.prepare(`UPDATE recordings SET transcript_recovery_state = 'exhausted'
            WHERE filename = 'hole.flac'`).run();
        sessionPhaseManager.markFailed(SESSION_ID, 'TRANSCRIPTION_HOLES: 1 fragments could not be transcribed');

        expect(sessionPhaseManager.resumesAtBoot(SESSION_ID)).toBe(false);
        const rows = recordingRepository.resetUnfinishedRecordings(SESSION_ID);
        expect(rows[0]).toMatchObject({ status: 'ERROR', transcript_recovery_state: 'exhausted' });
    });

    it('restores a live corrupt-text recovery to TRANSCRIBED without resetting its budget', () => {
        addRecording('recover.flac', 'PROCESSING');
        db.prepare(`UPDATE recordings SET transcript_recovery_state = 'needed',
            transcript_recovery_attempts = 1, transcription_text = '{broken' WHERE filename = 'recover.flac'`).run();

        const rows = recordingRepository.resetUnfinishedRecordings(SESSION_ID);
        expect(rows[0]).toMatchObject({ status: 'TRANSCRIBED', transcript_recovery_attempts: 1 });
    });

    it('still resumes an ordinary failed session at boot', () => {
        addRecording('parked.flac', 'PENDING');
        sessionPhaseManager.markFailed(SESSION_ID, 'Queue hand-off: redis down');

        expect(sessionPhaseManager.resumesAtBoot(SESSION_ID)).toBe(true);
    });

    it('does not resume a genuinely completed DONE session at boot', () => {
        addRecording('ok.flac', 'PROCESSED');

        expect(sessionPhaseManager.resumesAtBoot(SESSION_ID)).toBe(false);
    });
});
