/**
 * Reading a scene, rather than the line that names it.
 *
 * A recording row is one speaker's segment — measured on a real campaign, 8.119 rows
 * averaging 262 characters — so `searchTranscripts`, which answers one row at a time,
 * cannot show what happened around a moment however wide a window it is given:
 * `substring` does not cross a row boundary.
 *
 * That cost a real scene. The Retore delle Spore introduces himself in session 18 and
 * the forty rows around it hold the whole meeting; the reading agent saw the 243
 * characters of the introduction and answered «not recorded», which the scene job
 * then drew from imagination. These are the guarantees that stop it happening again.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { db } from '../../../src/db/client';
import { createCampaign, recordingRepository, sessionRepository } from '../../../src/db';
import { createTranscriptReadingTools } from '../../../src/bard/agent/tools';

const GUILD = 'gilda-trascrizioni';
const SESSION = 'sess-18';
let campaignId: number;

/** One row per speaker turn, which is what the recorder actually writes. */
function say(user: string, character: string, offsetSeconds: number, ...phrases: string[]) {
    const filename = `${user}-${offsetSeconds}.flac`;
    recordingRepository.addRecording(SESSION, filename, `/tmp/${filename}`, user, 1_000_000 + offsetSeconds * 1000);
    db.prepare('UPDATE recordings SET transcription_text = ?, status = ?, character_name_snapshot = ? WHERE filename = ?')
        .run(
            JSON.stringify(phrases.map((text, index) => ({ start: index * 4, end: index * 4 + 3, text }))),
            'PROCESSED',
            character,
            filename,
        );
}

beforeEach(() => {
    wipeDatabase();
    campaignId = createCampaign(GUILD, 'Pestum');
    sessionRepository.createSession(SESSION, GUILD, campaignId);
    sessionRepository.setSessionNumber(SESSION, 18);

    say('u1', 'Sephirot', 0, 'Resto fermo sulla soglia, ma sento una voce nella grotta e mi avvicino.');
    say('u2', 'Mortadella', 20, 'Chi sei tu esattamente?');
    say('u3', 'Il Retore', 40, 'Benvenuti, viandanti.', 'Mi presento subito. Il mio nome è il Retore delle Spore.');
    say('u2', 'Mortadella', 70, 'Quindi hai una ricompensa per noi.');
    say('u1', 'Sephirot', 90, 'Sarà la foresta a scegliere, non io.');
});

const read = (query: string, chars?: number) =>
    createTranscriptReadingTools(campaignId)[0].run({ query, ...(chars ? { chars } : {}) });

describe('read_transcript_around', () => {
    it('reads across rows, which is the whole reason it exists', async () => {
        const [passage] = await read('Retore delle Spore') as any[];

        // The line that matched, and both the question that led to it and the answer
        // that followed — three different speakers, three different recordings.
        expect(passage.excerpt).toContain('Il mio nome è il Retore delle Spore');
        expect(passage.excerpt).toContain('Chi sei tu esattamente?');
        expect(passage.excerpt).toContain('Quindi hai una ricompensa per noi');
        expect(passage.session).toBe(18);
    });

    it('reaches backwards as well as forwards', async () => {
        // A scene read only forwards begins after the thing that caused it.
        const [passage] = await read('Retore delle Spore') as any[];
        expect(passage.excerpt).toContain('Resto fermo sulla soglia');
    });

    it('keeps who said what', async () => {
        const [passage] = await read('Retore delle Spore') as any[];
        expect(passage.excerpt).toContain('Mortadella: Chi sei tu esattamente?');
    });

    it('honours the character budget instead of ignoring it', async () => {
        // The old path took a `chars` argument it could not act on: the row was the
        // limit, so asking for 3000 and asking for 120 returned the same thing.
        const [narrow] = await read('Retore delle Spore', 120) as any[];
        const [wide] = await read('Retore delle Spore', 6000) as any[];

        expect(narrow.excerpt.length).toBeLessThanOrEqual(120);
        expect(wide.excerpt.length).toBeGreaterThan(narrow.excerpt.length);
        // Narrow still keeps the moment itself, never an empty answer.
        expect(narrow.excerpt).toContain('Retore delle Spore');
    });

    it('says nothing rather than something else when the campaign never mentions it', async () => {
        expect(await read('la Mangiatrice di Farfalle')).toEqual([]);
    });
});
