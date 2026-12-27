import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import {
    TarotBack,
    TAROT_BACK_MOTIFS,
    TAROT_GROUNDS,
    TAROT_METALS,
    deckFromSeed,
    deckPaletteStyle,
} from './tarotBacks';

describe('tarot backs', () => {
    it('gives a server the same deck every time, and spreads servers across the deck', () => {
        // The promise is stability, not secrecy: a table must find its own deck
        // where it left it, on any machine and after any deploy.
        expect(deckFromSeed('100000000000000001')).toEqual(deckFromSeed('100000000000000001'));
        expect(deckFromSeed('g1')).not.toEqual(deckFromSeed('g2'));

        const drawn = new Set(
            Array.from({ length: 400 }, (_, i) => JSON.stringify(deckFromSeed(`guild-${i}`))),
        );
        // Every motif, on every ground, in both metals.
        expect(drawn.size).toBe(TAROT_BACK_MOTIFS.length * TAROT_GROUNDS.length * 2);
    });

    /**
     * The guard for the bug this test was written after: the palettes used to
     * be CSS classes named by number, and the first one was never written down
     * because it repeated the defaults — so a variant-0 deck asked for a class
     * that matched nothing and its cards were drawn in the campaign's colour
     * instead. Nothing in the toolchain checks that a class a component names
     * exists in a stylesheet; a palette that is a value can be checked here.
     */
    it('hands over a full printing for every deck it can draw', () => {
        expect(TAROT_GROUNDS).toHaveLength(6);

        const metals = new Set<string>();
        const grounds = new Set<string>();
        for (let i = 0; i < 400; i += 1) {
            const style = deckPaletteStyle(`guild-${i}`) as Record<string, string>;
            for (const property of ['--tarot-cover', '--tarot-cover-deep', '--tarot-edge', '--tarot-ink']) {
                expect(style[property]).toMatch(/^#[0-9a-f]{6}$/);
            }
            metals.add(style['--tarot-edge']);
            grounds.add(style['--tarot-cover']);
        }
        // Gilt or silvered, and nothing else: the ornament of a card is a
        // metal, not one of six colours.
        expect([...metals].sort()).toEqual([TAROT_METALS.silver.edge, TAROT_METALS.gold.edge].sort());
        expect(grounds.size).toBe(6);
    });

    it('paints a card back in the deck colours, never in the card ones', () => {
        // The seed decides; the campaign the card belongs to does not get a
        // say in what the back of it looks like.
        expect(deckPaletteStyle('g1')).toEqual(deckPaletteStyle('g1'));
        expect(deckPaletteStyle('g1')).not.toEqual(deckPaletteStyle('guild-42'));
    });

    it('draws a decorative medallion and nothing a screen reader must read', () => {
        const { container } = render(<TarotBack seed="g1" />);

        const back = container.querySelector('.tarot-back');
        expect(back).toHaveAttribute('aria-hidden', 'true');
        expect(container.querySelector('.tarot-back__medallion')).toBeInTheDocument();
        expect(container.querySelectorAll('path').length).toBeGreaterThan(3);
    });
});
