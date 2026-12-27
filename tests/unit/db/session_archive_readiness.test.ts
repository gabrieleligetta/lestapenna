import { createCampaign, deleteCampaign } from '../../../src/db';
import { db } from '../../../src/db/client';
import { sessionRepository } from '../../../src/db/repositories/SessionRepository';

describe('session archive readiness', () => {
    const guildId = `archive-readiness-${process.pid}`;
    const readyId = `archive-ready-${process.pid}`;
    const waitingId = `archive-waiting-${process.pid}`;
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Archive readiness', guildId);
        sessionRepository.createSession(readyId, guildId, campaignId);
        sessionRepository.createSession(waitingId, guildId, campaignId);
        db.prepare("UPDATE sessions SET summary_data = ?, processing_phase = 'DONE' WHERE session_id = ?")
            .run('{"session": "ready"}', readyId);
        db.prepare("UPDATE sessions SET summary_data = '  ', processing_phase = 'ERROR' WHERE session_id = ?")
            .run(waitingId);
        db.prepare('UPDATE sessions SET audio_mix_warning = ? WHERE session_id = ?')
            .run('["fragment-lost"]', waitingId);
        db.prepare(`INSERT INTO recordings (session_id, filename, filepath, timestamp, status, transcription_text)
            VALUES (?, ?, '/tmp/ready.flac', 100, 'PROCESSED', 'Words from the table'),
                   (?, ?, '/tmp/waiting.flac', 200, 'PROCESSED', '  ')`)
            .run(readyId, `${readyId}.flac`, waitingId, `${waitingId}.flac`);
    });

    afterAll(() => {
        db.prepare('DELETE FROM recordings WHERE session_id IN (?, ?)').run(readyId, waitingId);
        deleteCampaign(campaignId);
    });

    it('returns the processing, chronicle and transcript states for each session', () => {
        const rows = sessionRepository.getAvailableSessions(guildId, campaignId);
        expect(rows.find((row) => row.session_id === readyId)).toMatchObject({
            processing_phase: 'DONE', audio_degraded: 0, chronicle_ready: 1, transcript_ready: 1,
        });
        expect(rows.find((row) => row.session_id === waitingId)).toMatchObject({
            processing_phase: 'ERROR', audio_degraded: 1, chronicle_ready: 0, transcript_ready: 0,
        });
    });
});
