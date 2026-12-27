import sharp from 'sharp';
import { centreSquare, transformImageVariants } from '../../../src/utils/imageTransform';

/**
 * Taking the frame away from a reference that was only ever asked for material.
 *
 * The prompt already forbade reproducing an input's framing, in three separate
 * sentences, in the very request that came back as its location reference
 * re-edited. What it could not say is that the reference and the output shared an
 * aspect ratio to four decimal places — 1376x768 against 1600x893 — and that a
 * landscape image at the output's aspect is an image to edit. So this stops
 * arguing and changes the shape.
 */
describe('centreSquare', () => {
    const landscape = () => sharp({
        create: { width: 1376, height: 768, channels: 3, background: '#404040' },
    }).webp().toBuffer();

    it('turns a wide reference into a square window on its middle', async () => {
        const cropped = await centreSquare(await landscape());
        const { width, height } = await sharp(cropped).metadata();

        expect(width).toBe(768);
        expect(height).toBe(768);
    });

    it('leaves a picture that is already square alone, rather than re-encoding it', async () => {
        const square = await sharp({
            create: { width: 512, height: 512, channels: 3, background: '#404040' },
        }).webp().toBuffer();

        expect(await centreSquare(square)).toBe(square);
    });
});

/**
 * The machine-readable «AI-generated» mark (AI Act, Art. 50(2)).
 *
 * Transcoding strips metadata, the provider's C2PA manifest included, so a drawn
 * picture has to get its mark back — and an upload must not get one, because
 * stripping is what keeps the GPS out of a phone photograph.
 */
describe('transformImageVariants AI marking', () => {
    const source = () => sharp({
        create: { width: 640, height: 480, channels: 3, background: '#404040' },
    }).png().toBuffer();

    const marked = async (buffer: Buffer) =>
        ((await sharp(buffer).metadata()).xmp?.toString() ?? '').includes('trainedAlgorithmicMedia');

    it('marks both variants of a generated picture', async () => {
        const variants = await transformImageVariants(await source(), { aiGenerated: true });

        expect(await marked(variants.display)).toBe(true);
        expect(await marked(variants.thumbnail)).toBe(true);
    });

    it('leaves an upload without any mark', async () => {
        const variants = await transformImageVariants(await source());

        expect(await marked(variants.display)).toBe(false);
        expect(await marked(variants.thumbnail)).toBe(false);
    });
});
