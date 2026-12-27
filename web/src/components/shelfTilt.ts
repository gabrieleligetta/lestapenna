import type { PointerEvent } from 'react';

/**
 * The lean of a card under the pointer, the light that moves with it, and the
 * distance from the middle of a sideways shelf.
 *
 * `CampaignJournalCarousel` and `GuildDeckShelf` had the same three functions
 * each, down to the `.toFixed(2)`, and only one of the two carried the note
 * explaining why they are written the way they are. It is below, once.
 */

export function prefersReducedMotion(): boolean {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/**
 * The lean of a card under the pointer, and the light that moves with it.
 *
 * A printed card is a physical thing: tip it and the gilt catches the light
 * somewhere else. Written straight to custom properties rather than through
 * state — this fires on every pointer move, and a render per frame would be a
 * high price for a few degrees of lean.
 *
 * **Listened for on the card's place in the shelf, never on the card.** The card
 * lifts, grows and leans under the pointer; measuring or hit-testing the very
 * thing that is moving is what made it flutter. `getBoundingClientRect` of a
 * transformed element returns the *transformed* box, so each move computed a
 * lean from a rectangle the previous lean had shifted; and once lifted, the
 * card's bottom edge slid out from under a pointer resting near it, which
 * dropped the hover, dropped the lift, and put the card straight back under the
 * pointer — a card that shivered instead of leaning. The list item stays exactly
 * where it was, so it is the one that is asked.
 *
 * `maxTiltDeg` is the only thing the two shelves disagree about: a journal card
 * leans further than a deck does.
 */
export function tiltHandler(maxTiltDeg: number) {
    return (event: PointerEvent<HTMLElement>): void => {
        if (prefersReducedMotion()) return;
        const seat = event.currentTarget;
        const rect = seat.getBoundingClientRect();
        const x = (event.clientX - rect.left) / rect.width - 0.5;
        const y = (event.clientY - rect.top) / rect.height - 0.5;
        seat.style.setProperty('--tilt-y', `${(x * maxTiltDeg * 2).toFixed(2)}deg`);
        seat.style.setProperty('--tilt-x', `${(-y * maxTiltDeg * 2).toFixed(2)}deg`);
        // Where the light sits across the face, 0% to 100%, rather than how far the
        // band has been pushed: the band no longer moves, only the light in it.
        seat.style.setProperty('--sheen-position', `${((x + 0.5) * 100).toFixed(1)}%`);
    };
}

export function releaseTilt(event: PointerEvent<HTMLElement>): void {
    const seat = event.currentTarget;
    seat.style.removeProperty('--tilt-y');
    seat.style.removeProperty('--tilt-x');
    seat.style.removeProperty('--sheen-position');
}

/**
 * How far the given card is from being centred in the shelf.
 *
 * Centre rather than leading edge: with two campaigns and a wide shelf, aligning
 * everything to the left padding left the pair hanging off the right-hand side
 * of an otherwise empty row — which is exactly what the page looked like when
 * somebody opened it.
 */
export function offsetToCentre(track: HTMLElement, item: HTMLElement): number {
    const trackRect = track.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    return (itemRect.left - trackRect.left) - (trackRect.width - itemRect.width) / 2;
}
