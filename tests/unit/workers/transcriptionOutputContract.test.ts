import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { wipeDatabase } from '../../../src/db/maintenance';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';
import { finalizeTranscription, parseOpenAiTranscript } from '../../../src/workers/shared';

beforeEach(() => {
    initDatabase();
    wipeDatabase();
    db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status)
        VALUES ('session-1', 'speaker.ogg', '/tmp/speaker.ogg', 'speaker', 1, 'PENDING')`).run();
});

describe('transcription hand-off contract', () => {
    it('preserves OpenAI timed segments and recovers a text-only response', () => {
        expect(parseOpenAiTranscript({ segments: [{ start: 0.5, end: 1.5, text: 'Ciao' }] }))
            .toEqual({ segments: [{ start: 0.5, end: 1.5, text: 'Ciao' }] });
        expect(parseOpenAiTranscript({ text: ' Ciao ', duration: 2.5 }))
            .toEqual({ segments: [{ start: 0, end: 2.5, text: 'Ciao' }] });
    });

    it('accepts explicit silence but rejects absent or malformed OpenAI output', () => {
        expect(parseOpenAiTranscript({ segments: [] })).toEqual({ segments: [] });
        for (const response of [null, {}, { text: '' }, { segments: null },
            { segments: 'wrong' }, { segments: [{ start: -1, end: 1, text: 'Ciao' }] },
            { segments: [{ start: 2, end: 1, text: 'Ciao' }] }]) {
            expect(() => parseOpenAiTranscript(response)).toThrow('TRANSCRIPTION_OUTPUT_INVALID');
        }
    });

    it('does not turn a missing or malformed engine result into a silent recording', async () => {
        const input = { sessionId: 'session-1', fileName: 'speaker.ogg', campaignId: null, userId: 'speaker' };
        for (const segments of [undefined, [{ start: 2, end: 1, text: 'wrong' }]]) {
            await expect(finalizeTranscription({ ...input, segments: segments as any }))
                .rejects.toThrow('TRANSCRIPTION_OUTPUT_INVALID');
            expect(recordingRepository.getRecording('speaker.ogg')?.status).toBe('PENDING');
        }
        await expect(finalizeTranscription({ ...input, segments: [] })).resolves.toMatchObject({
            status: 'skipped', reason: 'silence',
        });
    });
});
