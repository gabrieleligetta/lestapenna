import { useState } from 'react';
import { useT } from '../i18n';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';

/**
 * A picture, and the ability to actually look at it.
 *
 * Every picture in this application is displayed far smaller than it was
 * uploaded — a reference is a thumbnail in a list, a gallery entry is 48px — so
 * clicking one to see it full screen is not a feature of a particular panel, it
 * is what a picture does. It kept being written per panel instead, which is why
 * a faction's reference pictures could be uploaded, tagged and sent to an image
 * model, but never looked at.
 *
 * The one place this must **not** be used is a picture that is already the
 * surface of another control — the reference cards in the generator, where the
 * click means "send this one with the request". A button inside a button is
 * invalid markup, and a click whose obvious meaning is selection must keep it.
 */
export function ZoomableImage({
    src,
    alt,
    /** The larger variant, when the displayed one is a thumbnail. */
    full,
    className,
    loading,
    /** The whole set, when this picture belongs to one and the rest are worth reaching. */
    images,
}: {
    src: string;
    alt: string;
    full?: string;
    className?: string;
    loading?: 'lazy' | 'eager';
    images?: LightboxImage[];
}) {
    const t = useT();
    const [zoomed, setZoomed] = useState(false);

    return (
        <>
            <button
                type="button"
                className={className ? `zoomable-image ${className}` : 'zoomable-image'}
                onClick={() => setZoomed(true)}
                aria-label={t.media.enlarge}
            >
                <img src={src} alt={alt} loading={loading} />
            </button>
            <ImageLightbox
                src={full ?? src}
                alt={alt}
                images={images}
                open={zoomed}
                onClose={() => setZoomed(false)}
            />
        </>
    );
}
