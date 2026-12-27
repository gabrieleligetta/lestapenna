import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';

const ALLOWED_INPUT_FORMATS = new Set(['jpeg', 'png', 'webp']);

export interface ImageVariants {
    display: Buffer;
    thumbnail: Buffer;
    width: number;
    height: number;
}

export interface TransformImageOptions {
    displaySize?: number;
    thumbnailSize?: number;
    maxInputBytes?: number;
    maxInputPixels?: number;
    /**
     * The picture came out of an image model. Its variants then carry the IPTC
     * `DigitalSourceType` mark, the machine-readable «AI-generated» flag that the
     * AI Act asks of generative systems (Art. 50(2)).
     */
    aiGenerated?: boolean;
}

/**
 * The XMP packet that marks a picture as made by a trained model.
 *
 * Needed because transcoding drops every piece of metadata, and with it the
 * C2PA manifest the provider wrote into its own output. Stripping stays the rule
 * for uploads — it is what takes the GPS out of a phone photograph — so this
 * is written back only on what the model drew.
 *
 * ponytail: an unsigned IPTC field, not a signed C2PA manifest; add signing if
 * the Code of Practice or an authority comes to require it.
 */
export const AI_GENERATED_XMP = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/">
<Iptc4xmpExt:DigitalSourceType>http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia</Iptc4xmpExt:DigitalSourceType>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

/**
 * Validate, EXIF-orient and transcode an uploaded image into a display and a
 * thumbnail WebP variant. Shared by entity media uploads and report screenshots
 * so the validation rules (JPEG/PNG/WebP, no animations, ≤5 MiB) stay in one place.
 */
export async function transformImageVariants(input: Buffer, opts: TransformImageOptions = {}): Promise<ImageVariants> {
    const displaySize = opts.displaySize ?? 1600;
    const thumbnailSize = opts.thumbnailSize ?? 480;
    const maxInputBytes = opts.maxInputBytes ?? 5 * 1024 * 1024;
    const maxInputPixels = opts.maxInputPixels ?? 20_000_000;

    if (input.length === 0) throw new BadRequestException('Image file is empty');
    if (input.length > maxInputBytes) throw new BadRequestException('Image exceeds the 5 MiB limit');

    try {
        const source = sharp(input, {
            failOn: 'warning',
            limitInputPixels: maxInputPixels,
            sequentialRead: true,
        });
        const metadata = await source.metadata();
        if (!metadata.format || !ALLOWED_INPUT_FORMATS.has(metadata.format)) {
            throw new BadRequestException('Only JPEG, PNG, and WebP images are accepted');
        }
        if ((metadata.pages ?? 1) > 1) throw new BadRequestException('Animated or multi-page images are not accepted');
        if (!metadata.width || !metadata.height) throw new BadRequestException('Image dimensions could not be read');

        const rotated = source.rotate();
        const normalized = opts.aiGenerated ? rotated.withXmp(AI_GENERATED_XMP) : rotated;
        const displayResult = await normalized
            .clone()
            .resize({
                width: displaySize,
                height: displaySize,
                fit: 'inside',
                withoutEnlargement: true,
            })
            .webp({ quality: 82, effort: 4 })
            .toBuffer({ resolveWithObject: true });
        const thumbnail = await normalized
            .clone()
            .resize({
                width: thumbnailSize,
                height: thumbnailSize,
                fit: 'inside',
                withoutEnlargement: true,
            })
            .webp({ quality: 76, effort: 4 })
            .toBuffer();

        return {
            display: displayResult.data,
            thumbnail,
            width: displayResult.info.width,
            height: displayResult.info.height,
        };
    } catch (error) {
        if (error instanceof BadRequestException) throw error;
        throw new BadRequestException('The uploaded file is not a valid supported image');
    }
}
/**
 * A square window out of the middle of a picture.
 *
 * For a reference that is a *sample of material* rather than a view: a place
 * tagged `architecture`/`materials`/`landscape` is being asked for its stone, its
 * light and its shapes, and none of those is the frame somebody composed around
 * them. Handing over the whole frame hands over the composition with it.
 *
 * Not a preference — measured. A scene came back as its location reference
 * re-edited, arch for arch and staircase for staircase, with the figures
 * composited on and the giant mushrooms behind them left at their original
 * distance so that a three-metre subject read as their height. The reference was
 * 1376x768 and the output 1600x893: the same aspect ratio to four decimal places.
 * An image at the output's aspect is an image to edit, and no sentence in the
 * prompt outranks that — the contract already said «never reproduce an input's
 * framing, crop, margins or background», in the prompt that produced it.
 *
 * A square breaks the match and cannot be pasted whole into a 16:9 frame. It
 * keeps the centre, which is where a reference puts its subject.
 *
 * ponytail: a fixed centre square; a window chosen from the roles if a place
 * turns out to keep its point somewhere other than the middle.
 */
export async function centreSquare(input: Buffer): Promise<Buffer> {
    const source = sharp(input, { failOn: 'none', sequentialRead: true });
    const { width, height } = await source.metadata();
    if (!width || !height) return input;

    const side = Math.min(width, height);
    // Already square: cropping it would only cost a re-encode.
    if (width === height) return input;

    return source
        .extract({
            left: Math.round((width - side) / 2),
            top: Math.round((height - side) / 2),
            width: side,
            height: side,
        })
        .webp({ quality: 82, effort: 4 })
        .toBuffer();
}
