import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';
import { expandTranscriptLines } from '../../../src/utils/transcript';

/**
 * The heading has to survive the trip out of the database.
 *
 * `getSessionTranscript` selected `scene_title` and its row mapper did not copy it, so every
 * line the transcript page and the places pass ever read came back with no heading — the
 * column was written, stored, and thrown away one layer above. The page's own tests could not
 * see it: they feed the API's shape directly and never cross this mapper.
 *
 * So this test starts where the bug lived: a row with a title, read back the way production
 * reads it.
 */
describe('the scene title survives the read', () => {
    beforeAll(() => initDatabase());

    beforeEach(() => {
        db.prepare('DELETE FROM recordings').run();
    });

    /** A processed fragment, the only kind `getSessionTranscript` returns. */
    function fragment(filename: string, text: string, timestamp: number, sceneTitle: string | null) {
        recordingRepository.addRecording('sess-1', filename, `/tmp/${filename}`, 'u1', timestamp);
        db.prepare(`UPDATE recordings SET status = 'PROCESSED', transcription_text = ?,
            character_name_snapshot = ?, macro_location = ?, micro_location = ?, scene_title = ?
            WHERE filename = ?`).run(text, 'Helena', 'Pestum', 'Nosocomio', sceneTitle, filename);
    }

    it('carries the heading onto every line of its fragment', () => {
        fragment('a.ogg', 'La porta è socchiusa.', 1_000, 'La trattativa');

        const [line] = expandTranscriptLines(recordingRepository.getSessionTranscript('sess-1'));

        expect(line.sceneTitle).toBe('La trattativa');
        expect(line.microLocation).toBe('Nosocomio');
    });

    it('keeps two headings apart on one evening', () => {
        fragment('a.ogg', 'Trattiamo.', 1_000, 'La trattativa');
        fragment('b.ogg', 'Si combatte.', 2_000, 'Lo scontro');

        const titles = expandTranscriptLines(recordingRepository.getSessionTranscript('sess-1'))
            .map(line => line.sceneTitle);

        expect(titles).toEqual(['La trattativa', 'Lo scontro']);
    });

    it('reports a fragment nobody named as unnamed, not as somewhere else', () => {
        fragment('a.ogg', 'Silenzio.', 1_000, null);

        const [line] = expandTranscriptLines(recordingRepository.getSessionTranscript('sess-1'));

        expect(line.sceneTitle).toBeNull();
    });

    it('gives every phrase of a multi-segment fragment the same heading', () => {
        const segments = JSON.stringify([
            { start: 0, end: 2, text: 'Prima frase.' },
            { start: 30, end: 32, text: 'Seconda frase, molto dopo.' },
        ]);
        fragment('a.ogg', segments, 1_000, 'La trattativa');

        const lines = expandTranscriptLines(recordingRepository.getSessionTranscript('sess-1'));

        expect(lines).toHaveLength(2);
        expect(lines.map(line => line.sceneTitle)).toEqual(['La trattativa', 'La trattativa']);
    });
});
