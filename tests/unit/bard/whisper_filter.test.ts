/**
 * The hallucination filter must not eat the game.
 *
 * Several patterns used to delete a whole segment whose text was exactly "A te.", "Ah", "Oh" or
 * "Mille." — all ordinary at a table, where "a te" is how a turn is handed over. A player line that
 * happened to be one of those words was permanently lost with no way to recover it.
 */
import { dropRepeatedFillerSegments, filterWhisperHallucinations } from '../../../src/utils/filters/whisper';

describe('Whisper hallucination filter', () => {
    it('keeps the short lines people actually say at a table', () => {
        expect(filterWhisperHallucinations('A te.')).toBe('A te.');
        expect(filterWhisperHallucinations('Ah!')).toBe('Ah!');
        expect(filterWhisperHallucinations('Oh.')).toBe('Oh.');
        expect(filterWhisperHallucinations('Mille.')).toBe('Mille.');
        expect(filterWhisperHallucinations('A tutti.')).toBe('A tutti.');
    });

    it('still strips the decoder loops that motivated those patterns', () => {
        expect(filterWhisperHallucinations('A tutti. A tutti. A tutti. A tutti.').trim()).toBe('');
        expect(filterWhisperHallucinations('A te, A te, A te,').trim()).toBe('');
    });

    it('still strips the subtitle boilerplate', () => {
        expect(filterWhisperHallucinations('Sottotitoli creati dalla comunità Amara.org').trim()).toBe('');
        expect(filterWhisperHallucinations('Grazie per la visione.').trim()).toBe('');
        expect(filterWhisperHallucinations('Thanks for watching').trim()).toBe('');
    });

    // The whole reason the list stopped being Italian: a table that plays in
    // Spanish or German used to keep every one of these, and they travelled from
    // the transcript into the RAG and into the summary.
    it.each([
        ['es', 'Subtítulos realizados por la comunidad de Amara.org'],
        ['fr', "Sous-titres réalisés par la communauté d'Amara.org"],
        ['de', 'Untertitel der Amara.org-Community'],
        ['pt-BR', 'Legendas pela comunidade Amara.org'],
        ['en', 'Subtitles by the Amara.org community'],
    ])('strips the subtitle credit in %s', (_locale, line) => {
        expect(filterWhisperHallucinations(line)).toBe('');
    });

    it.each([
        ['es', '¡Gracias por ver el video!'],
        ['fr', "Merci d'avoir regardé cette vidéo"],
        ['de', 'Vielen Dank für\'s Zuschauen'],
        ['pt-BR', 'Obrigado por assistir'],
        ['en', 'Thanks for watching!'],
    ])('strips the channel outro in %s', (_locale, line) => {
        expect(filterWhisperHallucinations(line)).toBe('');
    });

    it('strips a whole-segment audio marker whatever its language', () => {
        for (const marker of ['[Musica]', '[Música]', '[Applaudissements]', '[Lachen]', '*risos*']) {
            expect(filterWhisperHallucinations(marker)).toBe('');
        }
    });

    it('keeps brackets that are part of a real sentence', () => {
        const line = 'Il ladro [sussurrando] dice che la porta è aperta.';
        expect(filterWhisperHallucinations(line)).toBe(line);
    });

    it('leaves real dialogue untouched', () => {
        const line = 'Tiro investigazione sulla porta: venti.';
        expect(filterWhisperHallucinations(line)).toBe(line);
    });

    describe('the decoder loop that spans segments', () => {
        // The other shape of the same fault, and the patterns above cannot see
        // it: each segment on its own is a legitimate "ok". It only becomes an
        // artefact in the aggregate. This used to run on the table's computer,
        // with an Italian phrase list hardcoded into a speech server that had no
        // business knowing Italian.
        const filler = (count: number) => Array.from({ length: count }, (_, index) => ({
            start: index * 2, end: index * 2 + 1, text: 'Ok.',
        }));

        it('drops a filler word once it repeats enough to be a loop', () => {
            expect(dropRepeatedFillerSegments(filler(8))).toEqual([]);
        });

        it('leaves it alone below the bar, because that is a conversation', () => {
            const few = filler(7);
            expect(dropRepeatedFillerSegments(few)).toEqual(few);
        });

        it('keeps a long segment even when its words are filler', () => {
            // Duration is what separates a stuck decoder from somebody saying
            // "ok" while thinking: an artefact is short.
            const slow = Array.from({ length: 10 }, (_, index) => ({
                start: index * 5, end: index * 5 + 4, text: 'Ok.',
            }));
            expect(dropRepeatedFillerSegments(slow)).toEqual(slow);
        });

        it('never touches dialogue that merely contains the word', () => {
            const segments = [
                ...filler(8),
                { start: 100, end: 103, text: 'Ok, tiro investigazione sulla porta.' },
            ];
            expect(dropRepeatedFillerSegments(segments)).toEqual([segments[8]]);
        });
    });
});
