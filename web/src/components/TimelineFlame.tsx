import { useEffect, useRef } from 'react';

/**
 * A magical coal on the chronicle's thread, burning while the row is pointed at.
 *
 * Two earlier attempts are worth naming because they were both wrong in the
 * same way. The first drew blurred CSS gradients and flickered them; the second
 * drew flat filled circles on a canvas. Both produced smoke, and for one
 * reason: **a flame is not shapes that move, it is soft light that accumulates.**
 *
 * The model here is Mike Ferron's canvas particle emitter (MIT, codepen.io
 * /ferronsays/pen/DpeRdy), whose "Fire" preset is three decisions:
 *
 *  1. every particle is a **radial gradient** — a solid inner core fading to
 *     transparent — filled into a square, never a hard-edged circle;
 *  2. particles are born large and **shrink** across their life, so the column
 *     narrows to a tip on its own without anything steering it inward;
 *  3. a compositing mode under which each particle contributes very little.
 *     The heart of the flame is nowhere in the code: it is where many faint
 *     gradients happen to overlap.
 *
 * The departures are two, and both are about colour — see `PALETTES`. The
 * preset runs dark blue to orange-red, which makes a campfire; the dark theme
 * runs to gold with a minority of arcane blue, so it belongs to a page whose
 * accent is `--gold`. And the light theme cannot add light to near-white paper
 * at all, so there it deposits violet instead of emitting it.
 *
 * **It runs only while the row is pointed at.** A page of twenty chapters would
 * otherwise be twenty `requestAnimationFrame` loops, and the question the
 * effect answers — «which one am I about to open» — is only ever asked by one.
 */

/**
 * Canvas box in CSS pixels, and where the coal sits inside it.
 *
 * The box is centred **on** the bead, not stacked above it: embers are born at
 * the coal and have to lick round its sides. `sessions.css` positions the canvas
 * from these numbers — change one and change the `calc()` there with it.
 */
const WIDTH = 40;
const HEIGHT = 76;
const CENTRE_X = WIDTH / 2;
const CENTRE_Y = 44;

/**
 * Emission, in the shape the reference preset uses.
 *
 * Sizes are the preset's divided by about four: it emits into a full window,
 * this into a box the size of a fingernail. `ANGLE_SPREAD` stays narrow — at the
 * preset's 3 degrees the column holds together, and widening it was the single
 * fastest way to turn this back into smoke.
 */
const SPAWN_PER_FRAME = 4;
const ANGLE_SPREAD = 0.12;
/**
 * Where an ember is born: anywhere on the coal's disc.
 *
 * **This is what wraps the coal, and it is not the angle.** Widening the jet
 * only splays it and turns the flame back into smoke; what makes fire cling to
 * something is that it is already burning all over it.
 *
 * A disc and not a box, which is the difference between a base that follows the
 * bead and one that overhangs it at the corners. `Math.sqrt` on the radius is
 * what spreads embers evenly over the area — without it they bunch at the
 * centre, because a disc has more room the further out you go.
 *
 * `RISE_OFFSET` sinks that disc below the bead's middle. Every ember spends its
 * whole life climbing, so the lit mass sits above wherever they are born, not
 * on it; spawning on the centre put the bright part above the coal. This is
 * that drift, paid back in advance.
 */
const COAL_RADIUS = 8.8;
const RISE_OFFSET = 8;
const SPEED = 0.64;
const SPEED_VARIANCE = 0.3;
const LIFE = 60;
const LIFE_VARIANCE = 22;
const SIZE = 13;
const SIZE_VARIANCE = 3;
const END_SIZE = 1.6;
/**
 * How much longer and faster an arcane ember runs than a gold one.
 *
 * This is what makes the colours *visible*. Additive blending sums overlapping
 * light, so gold and blue occupying the same pixels resolve to white however
 * carefully they are chosen — the colours have to be separated in space, not in
 * the palette. Letting the blues outlive the golds puts them where the golds
 * have already died: the body stays gold and the tip goes blue.
 */
const ARCANE_LIFE = 1.45;
const ARCANE_SPEED = 1.2;

/**
 * How long the coal takes to catch, in frames — about a third of a second.
 *
 * A flame that arrives whole reads as a picture being switched on. This one is
 * born: for the first frames the embers are few, short-lived and slow, so what
 * you see is a flicker sitting on the coal that climbs into a flame. It is the
 * same numbers the steady state uses, scaled by one ramp.
 */
const IGNITION_FRAMES = 22;
/** What that ramp starts from, as a fraction of the steady values. */
const IGNITION_FLOOR_LIFE = 0.28;
const IGNITION_FLOOR_SPEED = 0.55;
/** Where the gradient's solid core ends, as a fraction of the radius. */
const CORE = 0.34;

/**
 * How the flame meets the page, which is not the same question in both themes.
 *
 * On the dark theme an ember *adds* light: `lighter`, many faint sparks summing
 * into a bright heart. That is what fire does, and it is why the effect works
 * there without any trickery.
 *
 * On the light theme it cannot. `--bg` is `#f7f2e8` — already at 97% brightness
 * — and there is nothing left to add: any colour, violet included, sums to
 * white. So the light theme inverts the operation instead of the palette:
 * embers *multiply*, depositing violet rather than emitting light, and the
 * overlaps thicken exactly where the additive version brightens. Same
 * accumulation, mirrored.
 *
 * These numbers are the tuning knobs. They were chosen to match the tokens
 * (`--gold` is the dark theme's ember; `--glow` is the light theme's) and then
 * to look right, which is not something the tokens can decide.
 */
export interface FlamePalette {
    composite: GlobalCompositeOperation;
    /** What every ember is at the spark, before it cools into its tint. */
    spark: readonly [number, number, number];
    /**
     * What an ember cools *into*, three of the flame's colour to two of the
     * accent. At parity the accent takes over and it reads as a gas ring.
     */
    tints: ReadonlyArray<readonly [number, number, number]>;
    /** Peak opacity of one ember. The flame is the sum, never the single spark. */
    alpha: number;
}

export const FLAME_PALETTES: Record<'dark' | 'light', FlamePalette> = {
    /*
     * Gold is `--gold` #d8ba72 exactly. Violet was tried here and read as
     * heather rather than fire; the reference preset's orange-red went the
     * other way and made a campfire. The minority blues are arcane, not cold.
     */
    dark: {
        composite: 'lighter',
        spark: [255, 242, 205],
        tints: [
            [216, 186, 114],
            [216, 186, 114],
            [216, 186, 114],
            [122, 156, 255],
            [142, 194, 255],
        ],
        alpha: 0.2,
    },
    /*
     * Violet is `--glow` rgb(118 88 216). The minority is a paler violet, so
     * the tip — where the longer-lived embers end up — dissolves into the paper
     * instead of stopping at an edge. Alpha is lower than the dark theme's
     * because multiply compounds faster than addition: the same 0.2 turned the
     * plume into a bruise.
     */
    light: {
        composite: 'multiply',
        spark: [246, 241, 255],
        tints: [
            [110, 74, 204],
            [110, 74, 204],
            [110, 74, 204],
            [140, 98, 230],
            [156, 124, 236],
        ],
        alpha: 0.165,
    },
};

/**
 * Which fire this table is lit by. Shared with the campaign sigil: two hearths,
 * one flame — a second palette would drift from this one the first time either
 * was tuned.
 */
export function currentFlamePalette(): FlamePalette {
    return document.documentElement.getAttribute('data-theme') === 'dark'
        ? FLAME_PALETTES.dark
        : FLAME_PALETTES.light;
}

interface Ember {
    x: number;
    y: number;
    vx: number;
    vy: number;
    age: number;
    life: number;
    size: number;
    shrink: number;
    /**
     * Its place in the palette, not a colour. Storing the colour would leave
     * the embers already in flight painted in the theme that has just been
     * turned off — gold ones multiplying onto white paper, which is a bruise.
     */
    tintIndex: number;
    /** Its own place in the twinkle, so neighbours do not brighten together. */
    phase: number;
}

export function TimelineFlame({ active }: { active: boolean }) {
    const canvasRef = useRef<HTMLCanvasElement>(null);

    /*
     * The loop reads whether it is wanted from a ref, not from the effect's
     * dependencies.
     *
     * With `[active]` the effect tore the loop down the instant the pointer
     * left and the flame vanished, which is as wrong as arriving whole. It has
     * to outlive the hover by exactly as long as its last embers do: stop
     * spawning at once, end itself when the last one dies.
     */
    const activeRef = useRef(active);
    activeRef.current = active;
    const wake = useRef<() => void>(() => {});

    /*
     * The palette follows <html data-theme> through a ref, for the same reason
     * `active` does: the loop must not be torn down and rebuilt to change
     * colour. `theme.ts` stamps the resolved theme on the element even for
     * 'system', so one attribute is the whole answer — no media query here.
     */
    const paletteRef = useRef<FlamePalette>(FLAME_PALETTES.dark);
    useEffect(() => {
        const read = () => { paletteRef.current = currentFlamePalette(); };
        read();
        const observer = new MutationObserver(read);
        observer.observe(document.documentElement, {
            attributes: true, attributeFilter: ['data-theme'],
        });
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const context = canvas.getContext('2d');
        if (!context) return;
        // The affordance is the lit bead, which is CSS and stays. This is the
        // ornament on top, and ornament is what the setting asks to be spared.
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

        // Capped at 2: beyond it the extra pixels are invisible at this size and
        // the fill rate is not.
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = WIDTH * ratio;
        canvas.height = HEIGHT * ratio;
        context.setTransform(ratio, 0, 0, ratio, 0, 0);

        const embers: Ember[] = [];
        let frame = 0;
        let handle = 0;
        /** Frames the coal has been alight. Reset every time it goes out. */
        let lit = 0;

        const step = () => {
            const palette = paletteRef.current;
            context.clearRect(0, 0, WIDTH, HEIGHT);
            context.globalCompositeOperation = palette.composite;

            const ignition = Math.min(lit / IGNITION_FRAMES, 1);
            // Nothing new once the pointer has gone: what is already burning
            // finishes, and that is the flame going out.
            const spawning = activeRef.current
                ? Math.max(1, Math.round(SPAWN_PER_FRAME * ignition))
                : 0;

            for (let i = 0; i < spawning; i += 1) {
                // Straight up, barely spread. `-Math.PI / 2` is the preset's -90.
                const angle = -Math.PI / 2 + (Math.random() - 0.5) * ANGLE_SPREAD;
                // Somewhere on the coal's disc — see COAL_RADIUS.
                const birth = Math.random() * Math.PI * 2;
                const bed = COAL_RADIUS * Math.sqrt(Math.random());
                // Index 3 and up are the blues: see ARCANE_LIFE.
                const tintIndex = Math.floor(Math.random() * paletteRef.current.tints.length);
                const arcane = tintIndex >= 3;
                const speed = (SPEED + (Math.random() - 0.5) * SPEED_VARIANCE)
                    * (arcane ? ARCANE_SPEED : 1)
                    * (IGNITION_FLOOR_SPEED + (1 - IGNITION_FLOOR_SPEED) * ignition);
                const life = (LIFE + (Math.random() - 0.5) * LIFE_VARIANCE)
                    * (arcane ? ARCANE_LIFE : 1)
                    * (IGNITION_FLOOR_LIFE + (1 - IGNITION_FLOOR_LIFE) * ignition);
                const size = SIZE + (Math.random() - 0.5) * SIZE_VARIANCE;
                embers.push({
                    x: CENTRE_X + Math.cos(birth) * bed,
                    y: CENTRE_Y + RISE_OFFSET + Math.sin(birth) * bed,
                    vx: Math.cos(angle) * speed,
                    vy: Math.sin(angle) * speed,
                    age: 0,
                    life,
                    size,
                    // Per frame, so the taper does not depend on the frame rate.
                    shrink: (END_SIZE - size) / life,
                    tintIndex,
                    phase: Math.random() * Math.PI * 2,
                });
            }

            for (let index = embers.length - 1; index >= 0; index -= 1) {
                const ember = embers[index];
                ember.age += 1;
                if (ember.age >= ember.life || ember.size <= 0.4) {
                    embers.splice(index, 1);
                    continue;
                }
                const t = ember.age / ember.life;
                ember.x += ember.vx;
                ember.y += ember.vy;
                ember.size += ember.shrink;

                /*
                 * Warm white at the spark, its own tint by a fifth of its life.
                 * Every ember starts the same and diverges, so the base stays
                 * one bright core while the body above it shimmers.
                 *
                 * Reaching the tint late (0.45 of life, and a whiter white) made
                 * the flame read as plain white: under additive blending the
                 * overlaps saturate long before the colour has arrived, so the
                 * gold and the blue never got to be seen. Tint early, and keep
                 * each ember faint enough that overlapping does not clip.
                 */
                const k = Math.min(t / 0.22, 1);
                const tint = palette.tints[ember.tintIndex];
                const [sr, sg, sb] = palette.spark;
                const red = Math.round(sr + (tint[0] - sr) * k);
                const green = Math.round(sg + (tint[1] - sg) * k);
                const blue = Math.round(sb + (tint[2] - sb) * k);
                /*
                 * Each ember contributes almost nothing — the flame is the sum.
                 * A twinkle on its own phase keeps the field from reading as a
                 * smooth wash, and the fade-in over the first tenth of life
                 * stops new embers popping into existence at full strength.
                 */
                const twinkle = 0.78 + 0.22 * Math.sin(frame * 0.3 + ember.phase);
                const alpha = Math.min(t * 10, 1) * (1 - t) * palette.alpha * twinkle;

                const radius = ember.size / 2;
                const gradient = context.createRadialGradient(
                    ember.x, ember.y, radius * CORE,
                    ember.x, ember.y, radius,
                );
                gradient.addColorStop(0, `rgba(${red}, ${green}, ${blue}, ${alpha})`);
                gradient.addColorStop(1, `rgba(${red}, ${green}, ${blue}, 0)`);
                context.fillStyle = gradient;
                context.fillRect(ember.x - radius, ember.y - radius, ember.size, ember.size);
            }

            frame += 1;
            lit = activeRef.current ? lit + 1 : 0;

            if (!activeRef.current && embers.length === 0) {
                context.clearRect(0, 0, WIDTH, HEIGHT);
                handle = 0;
                return;
            }
            handle = requestAnimationFrame(step);
        };

        wake.current = () => {
            if (!handle) handle = requestAnimationFrame(step);
        };
        if (activeRef.current) wake.current();

        return () => {
            if (handle) cancelAnimationFrame(handle);
            handle = 0;
        };
    }, []);

    // Relighting wakes the loop; it never rebuilds it.
    useEffect(() => {
        if (active) wake.current();
    }, [active]);

    return (
        <canvas
            ref={canvasRef}
            className="session-index__flame"
            style={{ width: WIDTH, height: HEIGHT }}
            aria-hidden="true"
        />
    );
}
