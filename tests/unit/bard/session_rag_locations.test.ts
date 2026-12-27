import { SessionRagIndex } from '../../../src/bard/agent/sessionRag';

/**
 * Where the session happened.
 *
 * `utils/transcript.ts` writes `--- SCENE CHANGE: [macro] - [micro] ---`; this index only ever
 * looked for `[LUOGO: …]`. The two never met, so a session whose every recording carried
 * "Famine / Rovine Sotterranee" read as having happened nowhere: no locations, every turn
 * unplaced, no `@place` on any deterministic evidence — while the Analyst was asked, from that
 * same index, for `location_updates`, `travel_sequence` and `npc_locations`.
 *
 * The marker is shared between two files and the prompts quote it, so it is pinned here.
 */

const SESSION = [
    '--- SCENE CHANGE: [Famine] - [Rovine Sotterranee] ---',
    '[t=1m] [Tommy]: Scendiamo.',
    '--- SCENE CHANGE: [Unchanged] - [Cripta] ---',
    '[t=2m] [DM]: La porta cede.',
    '--- SCENE CHANGE: [Caelum] - [Unchanged] ---',
    '[t=3m] [Kanuii]: Siamo altrove.',
].join('\n');

describe('SessionRagIndex locations', () => {
    it('reads the marker the transcript actually writes', () => {
        expect(new SessionRagIndex(SESSION).locationsInOrder()).toEqual([
            'Famine - Rovine Sotterranee',
            'Famine - Cripta',
            'Caelum - Cripta',
        ]);
    });

    it('keeps the half that did not move instead of writing "Unchanged" into it', () => {
        const turns = new SessionRagIndex(SESSION).speakerTurns('DM', 5);
        expect(turns[0].location).toBe('Famine - Cripta');
    });

    it('places every turn under the scene it was spoken in', () => {
        const index = new SessionRagIndex(SESSION);
        expect(index.speakerTurns('Tommy', 5)[0].location).toBe('Famine - Rovine Sotterranee');
        expect(index.speakerTurns('Kanuii', 5)[0].location).toBe('Caelum - Cripta');
    });

    it('still reads the bracketed spelling, which notes and older transcripts use', () => {
        const index = new SessionRagIndex('[LUOGO: Nosocomio]\n[t=1m] [Piero]: Qui.');
        expect(index.locationsInOrder()).toEqual(['Nosocomio']);
        expect(index.speakerTurns('Piero', 5)[0].location).toBe('Nosocomio');
    });

    it('says nowhere when the transcript really marks nowhere', () => {
        expect(new SessionRagIndex('[t=1m] [Tommy]: Ciao.').locationsInOrder()).toEqual([]);
    });
});
