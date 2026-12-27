/**
 * The campaign's sigil, inscribed rather than shown.
 *
 * It used to be `arcane-sigil.svg` in an `<img>`, which cost it two things. An
 * external image cannot take `currentColor`, so the drawing stayed the violet
 * baked into the file while the ring around it was gold — the one place in the
 * app where the two inks swapped roles. And a single image is one shape: it
 * could drift, but it could not be *drawn*.
 *
 * Inline, each ring, star and tick is its own stroke, so arriving at a campaign
 * inscribes the circle instead of pasting it: the outer ring is traced, the
 * great star after it, and the core kindles last — the
 * gold-and-glow of the session bead lighting under the pointer, which is where
 * this light already means «something is here».
 *
 * Every stroke carries `pathLength="1"`, so one keyframe inscribes all of them
 * whatever their real length, and the rings keep turning afterwards at two
 * different speeds: a magic circle is several circles, and one drift rate makes
 * it a picture of one.
 *
 * The light itself is fire, not a gradient: `SigilEmbers` burns the same embers
 * the chronicle's coal does, born on this ring instead of on a bead.
 */
import { useState } from 'react';
import { SigilEmbers } from './SigilEmbers';

/**
 * The script the band is written in: four marks, repeated round the circle.
 * Drawn at the top of the ring and rotated into place, so each one stands up
 * from the rim the way an inscription does.
 */
const RUNES = [
    'M0 -6v12M0 -6 4.5 -1.5M0 -6-4.5 -1.5',
    'M-4 -6 4 6M4 -6-4 6M-4.5 0h9',
    'M0 -6 4.6 0 0 6-4.6 0zM0 -2.6v5.2',
    'M-4 -6v12M-4 -6 4 -1M-4 1 4 6',
    'M-4 -5.5h8M0 -5.5v11M-3 5.5h6',
    'M0 -6a6 6 0 0 0 0 12M0 -6a6 6 0 0 1 0 12M-2.4 0h4.8',
];

export function CampaignSigil() {
    const [lit, setLit] = useState(false);

    return (
        <div
            className="campaign-sigil"
            aria-hidden="true"
            onPointerEnter={() => setLit(true)}
            onPointerLeave={() => setLit(false)}
        >
        <svg
            className="campaign-sigil__mark"
            viewBox="0 0 160 160"
            fill="none"
            aria-hidden="true"
            focusable="false"
        >
            <g className="campaign-sigil__wheel">
            <g className="campaign-sigil__slow">
                <circle
                    className="campaign-sigil__stroke campaign-sigil__ring"
                    cx="80"
                    cy="80"
                    r="69"
                    stroke="currentColor"
                    strokeWidth="2"
                    opacity=".55"
                    pathLength="1"
                />
                <path
                    className="campaign-sigil__stroke campaign-sigil__star"
                    d="M80 19 95 61l44 19-44 19-15 42-15-42-44-19 44-19 15-42Z"
                    stroke="currentColor"
                    strokeWidth="2"
                    pathLength="1"
                />
            </g>

            {/* The rune band, twelve marks between the two rings: what makes a
                circle of lines read as a circle somebody drew for a purpose.
                Four shapes repeating, because a real one is a script and not
                twelve inventions. */}
            <g className="campaign-sigil__runes">
                {Array.from({ length: 12 }, (_, index) => (
                    <path
                        key={index}
                        className="campaign-sigil__stroke campaign-sigil__rune"
                        style={{ '--rune': index } as React.CSSProperties}
                        transform={`rotate(${index * 30} 80 80) translate(80 19)`}
                        d={RUNES[index % RUNES.length]}
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        pathLength="1"
                    />
                ))}
            </g>

            <g className="campaign-sigil__counter">
                {/* The one stroke that is not traced: its dashes are its drawing,
                    and a dash pattern cannot also be the pen. It fades in and the
                    ring's own turn carries it. */}
                <circle
                    className="campaign-sigil__dashes"
                    cx="80"
                    cy="80"
                    r="53"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeDasharray="3 7"
                    opacity=".8"
                />
                <path
                    className="campaign-sigil__stroke campaign-sigil__star-inner"
                    d="m80 48 9 23 23 9-23 9-9 23-9-23-23-9 23-9 9-23Z"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    opacity=".8"
                    pathLength="1"
                />
            </g>

            <circle className="campaign-sigil__core" cx="80" cy="80" r="6" fill="currentColor" />
            </g>
        </svg>
        {/* Over the line work, as the coal's flame is painted over the bead. */}
        <SigilEmbers active={lit} />
        </div>
    );
}
