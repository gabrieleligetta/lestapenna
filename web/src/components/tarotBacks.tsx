/**
 * The back of a deck: what a server looks like before any card is turned over.
 *
 * A deck is known by its back long before anyone sees a face, and two servers
 * whose decks are told apart only by the name printed underneath are not two
 * decks. So each server gets one of these motifs in one of the palettes the
 * cards already use, chosen from its id: the same server always deals the same
 * deck, and the campaigns it deals show that back while they are still face
 * down.
 *
 * **Drawn here rather than fetched.** The stock illustrations this follows —
 * gilt celestial engraving on a dark ground — are licensed images: they could
 * be looked at, not shipped. Nothing on the open web offered the same thing
 * free of that (Wikimedia's playing-card backs are flat two-colour geometry,
 * and no npm package draws this), and an image would have been the wrong
 * material anyway: it cannot take the deck's colour, cannot stay sharp at both
 * the size of a thumb and the height of a page, and would be one more request
 * that can fail.
 *
 * So the ornament is generated. The rays, the spikes and the beads come out of
 * a few lines of trigonometry rather than a drawing program, which is what
 * makes them fine: nobody hand-places seventy-two hairlines, and a printed card
 * has hundreds. Everything is `currentColor` over a ground the palette paints,
 * so one drawing serves both themes, every colourway, and both sizes.
 *
 * The medallion is a **square** SVG, centred by CSS, and the frame and ground
 * are CSS: a card back is not the same shape as a deck, and stretching one
 * drawing across both would have turned every circle into an egg.
 */

import type { CSSProperties } from 'react';

import './tarotBacks.css';

export const TAROT_BACK_MOTIFS = ['sun', 'moon', 'star'] as const;

export type TarotBackMotif = (typeof TAROT_BACK_MOTIFS)[number];

/**
 * What a card is printed **on**: six grounds, and nothing else.
 *
 * The colour of the paper varies; the colour of the ink does not — see
 * `TAROT_METALS`. Six coloured inks made half the decks look like toys next to
 * the other half, and no printer ever made a deck that way.
 */
export const TAROT_GROUNDS = [
    { cover: '#352146', deep: '#1b1128' },
    { cover: '#163c48', deep: '#09242e' },
    { cover: '#58302c', deep: '#2d1717' },
    { cover: '#263f2d', deep: '#122218' },
    { cover: '#26345b', deep: '#121a35' },
    { cover: '#493543', deep: '#271824' },
] as const;

/**
 * What a card is printed **in**. A deck is gilt or it is silvered, and every
 * card it deals is struck in the same metal — including the writing on the
 * face, which is why this travels from the deck to the shelf.
 */
export const TAROT_METALS = {
    gold: { edge: '#cba45d', ink: '#f8ecd0', muted: '#d8c9aa' },
    silver: { edge: '#c2ccda', ink: '#eef3f9', muted: '#bcc6d2' },
} as const;

export type TarotMetal = keyof typeof TAROT_METALS;

const GROUNDS = TAROT_GROUNDS.length;

/** One printing, as the custom properties a card is drawn from. */
export function paletteStyle(ground: number, metal: TarotMetal = 'gold'): CSSProperties {
    // An address with no number in it must cost the colour, not the whole page.
    const paper = TAROT_GROUNDS[((ground % GROUNDS) + GROUNDS) % GROUNDS] ?? TAROT_GROUNDS[0];
    const ink = TAROT_METALS[metal];
    return {
        '--tarot-cover': paper.cover,
        '--tarot-cover-deep': paper.deep,
        '--tarot-edge': ink.edge,
        '--tarot-ink': ink.ink,
        '--tarot-muted': ink.muted,
    } as CSSProperties;
}

/**
 * The deck a seed draws: which motif is printed on it, in which palette.
 *
 * A plain FNV-1a, because the requirement is only that it be stable and spread
 * evenly: the same server must get the same deck on every visit and on every
 * machine, and two servers side by side should rarely look alike. Motif and
 * palette are taken from different parts of the hash, so servers that land on
 * the same motif still tend to differ in colour.
 */
export function deckFromSeed(seed: string): {
    motif: TarotBackMotif;
    ground: number;
    metal: TarotMetal;
} {
    let hash = 0x811c9dc5;
    for (let i = 0; i < seed.length; i += 1) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return {
        motif: TAROT_BACK_MOTIFS[hash % TAROT_BACK_MOTIFS.length],
        ground: (hash >>> 8) % GROUNDS,
        metal: (hash >>> 20) & 1 ? 'silver' : 'gold',
    };
}

/**
 * What a server has said its deck should look like. Every field may be `null`,
 * which is «you choose» — and is what every deck is until somebody says.
 */
export interface DeckChoice {
    motif: TarotBackMotif | null;
    ground: number | null;
    metal: TarotMetal | null;
}

/**
 * The deck a server actually shows: what it chose, and the id for the rest.
 *
 * The two halves are kept apart on purpose. A drawn deck must never change
 * under a table that did not ask for it, so an unanswered field falls back to
 * exactly what it was drawing before the settings existed.
 */
export function resolveDeck(
    seed: string,
    choice?: DeckChoice | null,
): { motif: TarotBackMotif; ground: number; metal: TarotMetal } {
    const drawn = deckFromSeed(seed);
    return {
        motif: choice?.motif ?? drawn.motif,
        ground: choice?.ground ?? drawn.ground,
        metal: choice?.metal ?? drawn.metal,
    };
}

/** The printing of a server's deck: its ground and its metal. */
export function deckPaletteStyle(seed: string, choice?: DeckChoice | null): CSSProperties {
    const { ground, metal } = resolveDeck(seed, choice);
    return paletteStyle(ground, metal);
}

/* ------------------------------------------------------------------ *
 * The engraver's tools. Everything below is drawn from the centre of a
 * 100×100 square, in a language of angles and radii — the way the plate
 * for a card back is actually cut.
 * ------------------------------------------------------------------ */

const CENTRE = 50;
const TAU = Math.PI * 2;

function at(radius: number, angle: number): string {
    return `${(CENTRE + radius * Math.cos(angle)).toFixed(2)} ${(CENTRE + radius * Math.sin(angle)).toFixed(2)}`;
}

/** A halo of hairlines. Alternating lengths, because a ruled halo of equal
 *  spokes reads as a gear and a printed one never does. */
function rays(count: number, inner: number, outer: number, shortEvery = 2, shortBy = 0.45): string {
    let d = '';
    for (let i = 0; i < count; i += 1) {
        const angle = (i / count) * TAU;
        const length = i % shortEvery === 0 ? outer : inner + (outer - inner) * shortBy;
        d += `M${at(inner, angle)}L${at(length, angle)}`;
    }
    return d;
}

/** A ring of beads — the dotted rule that runs round an engraved border. */
function beads(count: number, radius: number, size: number): string {
    let d = '';
    for (let i = 0; i < count; i += 1) {
        const angle = (i / count) * TAU;
        const [x, y] = at(radius, angle).split(' ').map(Number);
        d += `M${x - size} ${y}a${size} ${size} 0 1 0 ${size * 2} 0a${size} ${size} 0 1 0 ${-size * 2} 0`;
    }
    return d;
}

/**
 * The rays of a sun: straight spikes, every other one shorter.
 *
 * Straight, not the wavy tongues this drew first. Flames read as heat and want
 * a curve; the sun on the back of a card is an engraved star, and its rays are
 * cut with a ruler.
 */
function spikes(count: number, inner: number, outer: number): string {
    let d = '';
    const half = TAU / count / 2;
    for (let i = 0; i < count; i += 1) {
        const angle = (i / count) * TAU;
        const tip = i % 2 === 0 ? outer : inner + (outer - inner) * 0.55;
        d += `M${at(inner, angle - half * 0.5)}L${at(tip, angle)}L${at(inner, angle + half * 0.5)}Z`;
    }
    return d;
}

/** A star of `points` points, filled: the burst at the middle of a card. */
function burst(points: number, outer: number, inner: number): string {
    let d = '';
    for (let i = 0; i < points * 2; i += 1) {
        const angle = (i / (points * 2)) * TAU - Math.PI / 2;
        d += `${i === 0 ? 'M' : 'L'}${at(i % 2 === 0 ? outer : inner, angle)}`;
    }
    return `${d}Z`;
}

function circle(cx: number, cy: number, r: number): string {
    return `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${r * 2} 0a${r} ${r} 0 1 0 ${-r * 2} 0`;
}

/**
 * Two circles and an even-odd rule: the oldest way to cut a crescent.
 *
 * The circle that bites has to lie **inside** the disc, touching it at one
 * point. Even-odd fills whatever is inside exactly one path, so a bite that
 * pokes out past the disc has its own outside filled in too — and the drawing
 * comes back as two moons, a small one on one side and a big one on the other,
 * which is precisely what this showed until the two circles were made tangent.
 *
 * Tangency is not left to the caller: the offset is half the thickness asked
 * for and the bite is the rest of the radius, so the horns always close at the
 * far edge and nothing can be left over there.
 */
function crescent(radius: number, thickness: number): string {
    const offset = thickness / 2;
    return circle(CENTRE, CENTRE, radius) + circle(CENTRE + offset, CENTRE, radius - offset);
}

const GILT = { fill: 'currentColor', stroke: 'none' } as const;
const HAIRLINE = { fill: 'none', stroke: 'currentColor', strokeLinecap: 'round' } as const;

const MEDALLIONS: Record<TarotBackMotif, React.ReactNode> = {
    /* The sun in its glory, and nothing else on the card: straight rays, a
       ruled halo and a plain disc. It used to carry a crescent cut out of its middle,
       which made one back out of two subjects — the moon has its own. */
    sun: (
        <>
            <path d={rays(72, 38, 47)} {...HAIRLINE} strokeWidth="0.5" opacity="0.55" />
            <path d={beads(36, 34.5, 0.5)} {...GILT} opacity="0.5" />
            <path d={spikes(16, 15.5, 34)} {...GILT} opacity="0.92" />
            <path d={circle(CENTRE, CENTRE, 16)} {...GILT} />
        </>
    ),
    /* The crescent, with the long fine halo the moon is always given, and three
       stars kept off its horns. */
    moon: (
        <>
            <path d={rays(84, 28, 47, 3, 0.55)} {...HAIRLINE} strokeWidth="0.45" opacity="0.6" />
            <path d={circle(CENTRE, CENTRE, 26)} {...HAIRLINE} strokeWidth="0.5" opacity="0.45" />
            <path d={beads(24, 23.5, 0.42)} {...GILT} opacity="0.45" />
            {/* One crescent, and one only: thick on the left, its horns
                closing to the right. Cut with a circle that poked out past the
                disc, this came back as two moons — a small one on one side and
                a big one on the other. */}
            <path
                d={crescent(20, 15)}
                {...GILT}
                fillRule="evenodd"
                opacity="0.95"
                transform="rotate(-18 50 50)"
            />
            <path d={`${burst(4, 5, 1.3)}`} {...GILT} transform="translate(20 -22) scale(0.62)" opacity="0.8" />
            <path d={`${burst(4, 5, 1.3)}`} {...GILT} transform="translate(-24 12) scale(0.5)" opacity="0.7" />
            <path d={`${burst(4, 5, 1.3)}`} {...GILT} transform="translate(14 26) scale(0.42)" opacity="0.6" />
        </>
    ),
    /* The eight-pointed star, the one the older decks put on the back when they
       wanted neither sun nor moon. */
    star: (
        <>
            <path d={rays(96, 30, 47, 2, 0.5)} {...HAIRLINE} strokeWidth="0.42" opacity="0.5" />
            <path d={circle(CENTRE, CENTRE, 27.5)} {...HAIRLINE} strokeWidth="0.5" opacity="0.45" />
            <path d={beads(16, 24, 0.55)} {...GILT} opacity="0.5" />
            <path d={burst(8, 21, 6.5)} {...GILT} opacity="0.95" />
            <path d={burst(8, 10, 3)} {...HAIRLINE} strokeWidth="0.5" opacity="0.8" transform="rotate(22.5 50 50)" />
        </>
    ),
};

/**
 * One deck's back: ground, gilt frame and celestial medallion.
 *
 * Decorative throughout — a deck already carries the server's name next to it,
 * and a card still face down says nothing a reader needs read out.
 */
export function TarotBack({
    seed,
    choice,
    className,
}: {
    seed: string;
    choice?: DeckChoice | null;
    className?: string;
}) {
    const { motif } = resolveDeck(seed, choice);
    return (
        <span className={`tarot-back${className ? ` ${className}` : ''}`} aria-hidden="true">
            <svg
                className="tarot-back__medallion"
                viewBox="0 0 100 100"
                aria-hidden="true"
                focusable="false"
            >
                {MEDALLIONS[motif]}
            </svg>
            {/* A star at each corner and a crescent at the head and the foot:
                the small ornament a printed border turns on. */}
            <span className="tarot-back__ornaments" />
        </span>
    );
}
