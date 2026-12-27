/**
 * The guard on the voice pass.
 *
 * askBard answers in two calls: the first settles the facts under a JSON schema,
 * the second retells them in the bard's voice outside it (constrained decoding is
 * what flattened the persona — measured, not assumed). The second call is the one
 * with nothing verifying it, so the caller verifies it here rather than trusting
 * the prompt: a retelling that carries a number nobody recorded, or that quietly
 * summarises away half of what was asked for, is dropped and the plain answer is
 * shown instead. Dull is a bad outcome; invented is a broken promise.
 */

import { keepVoicedAnswer } from '../../../src/bard/rag/search';

const plain = 'Astrid Foe ha circa 30 anni, corporatura esile, alta 1,60 m. Ha occhi dorati e capelli bianchi.';
const evidence = 'age band: 30; build: esile; height: 1.60; eyes: dorati; hair: bianchi';

describe('keepVoicedAnswer', () => {
    it('keeps a retelling that only reuses recorded numbers', () => {
        const voiced = 'Ah, Astrid! Trent\'anni scarsi, esile come un giunco, sì e no 1,60 di altezza, con due occhi dorati sotto una chioma bianca. Una vista che non si dimentica, amico mio!';
        expect(keepVoicedAnswer(plain, voiced, evidence)).toBe(voiced);
    });

    it('rejects a retelling that invents a number nobody recorded', () => {
        const voiced = 'Ah, Astrid! Trent\'anni, esile, alta 1,60, e con 12 vittorie in duello alle spalle, amico mio! Occhi dorati e capelli bianchi come il ghiaccio.';
        expect(keepVoicedAnswer(plain, voiced, evidence)).toBe(plain);
    });

    it('accepts a number that is absent from the answer but present in the material', () => {
        const voiced = 'Trent\'anni, esile, 1,60 di altezza, e comanda 40 lance, dammi retta! Occhi dorati, capelli bianchi come il ghiaccio.';
        expect(keepVoicedAnswer(plain, voiced, `${evidence}; comanda 40 lance`)).toBe(voiced);
    });

    it('rejects a retelling that summarised instead of retelling', () => {
        expect(keepVoicedAnswer(plain, 'Astrid? Una tipa tosta!', evidence)).toBe(plain);
    });

    it('falls back to the plain answer when the retelling came back empty', () => {
        expect(keepVoicedAnswer(plain, '   ', evidence)).toBe(plain);
    });
});
