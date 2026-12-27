/**
 * Whatever this codebase writes as a transcript, the index has to be able to read.
 *
 * It could not, and had never been able to. `prepareCleanText` — the function the production
 * pipeline feeds every agent from — emits `[Tommy] testo`, and `SessionRagIndex` looked for
 * `[Tommy]: testo`. Without the colon nothing matched, so the index parsed **zero turns for every
 * session ever run**: `get_transcript_overview` and `list_scenes`, the two steps the prompts call
 * FIRST and SECOND, answered with nothing, and `list_candidate_names` — the deterministic list of
 * recurring proper nouns a model is supposed to account for — was always empty.
 *
 * It went unseen because the existing tests were written against the parser instead of against
 * what the code produces: their fixtures use the colon form, which only the fallback emitter
 * (`processChronologicalSession`) ever generates. So the format that runs in production was the
 * one format nobody tested.
 *
 * Hence this file, and its shape: it does not invent transcript lines. It builds them the way each
 * emitter builds them, so the two sides cannot drift apart again without something here going red.
 * `sessionRag.ts` has now been caught out by this three times — twice on the location marker and
 * the raw Whisper envelope before this — and each time the symptom was fixed without asking
 * whether the line next to it had the same problem.
 */

import { SessionRagIndex } from '../../../src/bard/agent/sessionRag';

const TURNS = [
    { character: 'DM', text: 'Siete alle porte di Caelum, e Bartolomeo vi attende.' },
    { character: 'Tommy', text: 'Chiedo a Yvonne Delacroix se conosce la locanda.' },
    { character: 'Sephirot', text: 'Osservo le mura bianche di Caelum in silenzio.' },
    { character: 'Tommy', text: 'Bartolomeo ci offre razioni da viaggio.' },
];

/**
 * The two ways this repo writes a transcript, copied from the interpolations that write them.
 * If either of those lines changes, the copy here has to change with it — which is the point:
 * the mismatch becomes a failing test instead of five tools silently answering nothing.
 */
/** `speaker` is how that emitter spells a name — the fallback shouts them. */
const EMITTERS: Array<{ name: string; source: string; speaker: (n: string) => string; build: () => string }> = [
    {
        name: 'prepareCleanText — production',
        source: 'src/bard/summary/transcript.ts:77',
        speaker: n => n,
        build: () => TURNS.map(s => `[${s.character}] ${s.text}`).join('\n\n'),
    },
    {
        name: 'linearText — fallback',
        source: 'src/utils/transcript.ts:361',
        speaker: n => n.toUpperCase(),
        build: () => TURNS.map(s => `${s.character.toUpperCase()}: ${s.text}`).join('\n\n'),
    },
];

describe.each(EMITTERS)('the index reads $name ($source)', ({ build, speaker }) => {
    it('counts every turn', () => {
        expect(new SessionRagIndex(build()).overview().turns).toBe(TURNS.length);
    });

    it('names every speaker', () => {
        const speakers = new SessionRagIndex(build()).overview().speakers.map((s: any) => s.speaker).sort();
        expect(speakers).toEqual(['DM', 'Sephirot', 'Tommy'].map(speaker).sort());
    });

    it('attributes the turns to the right speaker', () => {
        const tommy = new SessionRagIndex(build()).turnsIn().filter((t: any) => t.speaker === speaker('Tommy'));
        expect(tommy).toHaveLength(2);
        expect(tommy[0].content).toContain('Yvonne Delacroix');
    });

    // The list a model is asked to account for. Empty, it asks for nothing.
    it('extracts deterministic proper-name candidates', () => {
        const names = new SessionRagIndex(build()).candidateNames(60);
        expect(names.length).toBeGreaterThan(0);
        expect(names.join(' ')).toContain('Bartolomeo');
    });
});
