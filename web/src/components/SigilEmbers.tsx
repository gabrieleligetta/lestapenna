import { useEffect, useRef } from 'react';
import { FLAME_PALETTES, currentFlamePalette, type FlamePalette } from './TimelineFlame';

/**
 * The fire the campaign's sigil is inscribed with.
 *
 * The circle is drawn by CSS — see `CampaignSigil` — and this is the light that
 * drawing gives off: the same embers the chronicle's coal burns with
 * (`TimelineFlame`), and the same palette, because a table has one fire. What
 * differs is the hearth. There the coal is a point and the flame climbs off it;
 * here the hearth is the ring itself, so embers are born **on the
 * circumference** and lift off it all the way round.
 *
 * Once lit it stays lit. The sequence follows the inscription — sparks trail
 * the pen while the ring is traced, the whole circle catches as the core
 * kindles — and then it settles to a low burn instead of going out: a magic
 * circle that lights and dies in a second is a page-load effect, not a circle
 * that is burning. Pointing at it fans the fire, the same gesture that lights a
 * session in the index.
 *
 * A fire nobody is looking at costs the same as one they are, so this one is
 * put out while the tab is hidden or the sigil is scrolled off, and relit when
 * it comes back.
 */

/**
 * The ring's radius in the drawing's own units — `r="69"` of a 160 viewBox.
 *
 * Measured off the rendered SVG rather than guessed as a fraction of the
 * canvas: the hearth is that circle, and a constant here would drift the first
 * time the sigil changed size.
 */
const RING_IN_VIEWBOX = 69 / 160;
/** How far off the ring an ember may be born, as a fraction of the canvas. */
const BED = 0.022;

/**
 * Every count below is in frames **at 60fps**, and the loop advances by elapsed
 * time, not by frames drawn. It used to add one per `requestAnimationFrame`, so
 * on a 120Hz or 144Hz screen the whole fire ran two to two and a half times
 * faster than designed — which is how it came to look frantic (report #71).
 */
const FRAME_MS = 1000 / 60;
/** A tab that stalled for a second must not fling every ember at once when it resumes. */
const MAX_STEP = 3;

/** Frames, at 60fps: the ring is traced in ~620ms and the core kindles at ~860ms. */
const TRACE_FRAMES = 66;
const KINDLE_FRAME = 68;
/** The flare as the circle closes, before it settles to its resting burn. */
const FLARE_FRAMES = 132;

const SPAWN_PER_FRAME = 5;
/** The low burn it settles to, once the circle has caught. */
const SPAWN_AT_REST = 1.6;
/**
 * Outward drift, so the fire licks away from the circle rather than across it.
 *
 * Barely perceptible on purpose: a circle that is casting glows, it does not
 * spray. The embers live longer instead, so the ring stays as full as before
 * while each one moves a fraction of the distance (report #71).
 */
const SPEED = 0.1;
const SPEED_VARIANCE = 0.06;
/**
 * Nothing rises here.
 *
 * A fire on a hearth climbs, and the coal's embers do; a circle that is
 * *casting* throws its light out of itself, evenly, in every direction. Lifting
 * them made the ring look like a bowl of coals seen from above.
 */
const LIFE = 130;
const LIFE_VARIANCE = 44;
/**
 * Ember size as a fraction of the canvas, not in pixels.
 *
 * The coal's numbers are for a box the size of a fingernail; this hearth is
 * five times across, and carrying them over made a ring of sparks so small they
 * read as dust. Everything that is a length scales with the canvas.
 */
const SIZE = 0.072;
const SIZE_VARIANCE = 0.022;
const END_SIZE = 0.006;
/**
 * How much of the coal's alpha one ember keeps here, per theme.
 *
 * The flame is the sum of its overlaps, and a ring spreads its embers over a
 * circumference instead of stacking them in a column — so on the night table,
 * where they add light, each one has to carry more. On paper they *multiply*,
 * and at this size the coal's own alpha laid a violet cloud round the circle
 * instead of a fire: there the gain is a reduction.
 */
const ALPHA_GAIN = { lighter: 1.45, multiply: 0.85 } as const;
const ARCANE_LIFE = 1.45;
const ARCANE_SPEED = 1.15;
/** Where the gradient's solid core ends, as a fraction of the radius. */
const CORE = 0.34;

interface Ember {
    x: number;
    y: number;
    vx: number;
    vy: number;
    age: number;
    life: number;
    size: number;
    shrink: number;
    tintIndex: number;
    phase: number;
}

export function SigilEmbers({ active }: { active: boolean }) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const activeRef = useRef(active);
    activeRef.current = active;
    const wake = useRef<() => void>(() => {});
    /** Whether the fire is being watched at all: visible tab, sigil on screen. */
    const watchedRef = useRef(true);
    const onScreen = useRef(true);

    // The palette follows <html data-theme> through a ref, so a theme change
    // recolours the embers in flight instead of rebuilding the loop.
    const paletteRef = useRef<FlamePalette>(FLAME_PALETTES.dark);
    useEffect(() => {
        const read = () => { paletteRef.current = currentFlamePalette(); };
        read();
        const observer = new MutationObserver(read);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const context = canvas.getContext('2d');
        if (!context) return;
        // The circle and its light are CSS and stay; the fire is the ornament,
        // and ornament is what the setting asks to be spared.
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

        const box = canvas.getBoundingClientRect();
        const width = Math.round(box.width) || 180;
        const height = Math.round(box.height) || 180;
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = width * ratio;
        canvas.height = height * ratio;
        context.setTransform(ratio, 0, 0, ratio, 0, 0);

        // The circle as it is actually drawn, in this canvas's coordinates.
        const mark = canvas.parentElement?.querySelector('.campaign-sigil__mark');
        const markBox = mark?.getBoundingClientRect();
        const centreX = markBox ? markBox.x + markBox.width / 2 - box.x : width / 2;
        const centreY = markBox ? markBox.y + markBox.height / 2 - box.y : height / 2;
        const ringRadius = (markBox?.width ?? width * 0.5) * RING_IN_VIEWBOX;
        const bed = BED * width;

        const embers: Ember[] = [];
        let frame = 0;
        let handle = 0;
        /** The previous tick's timestamp; 0 means the next tick starts a fresh run. */
        let last = 0;
        /** Fractional embers carried between ticks, so a rate below one per frame still burns. */
        let owed = 0;
        /** Frames since this burn started; the emission follows it. */
        let burn = 0;

        /**
         * How much of the circle is alight at this frame, and where.
         *
         * While the ring is being traced the fire is only at the pen: one arc,
         * growing. Once the core kindles the whole circle is alight and then
         * dies back. Pointing at the sigil holds it at full.
         */
        const emission = () => {
            if (activeRef.current) return { count: SPAWN_PER_FRAME, arc: Math.PI * 2, from: 0 };
            if (burn <= TRACE_FRAMES) {
                // While the circle is still in pieces the sparks are too: the
                // rings are spinning past each other, and a pen tip drawn on a
                // canvas that does not spin with them would trail the wrong arc.
                return { count: 3, arc: Math.PI * 2, from: 0 };
            }
            if (burn <= FLARE_FRAMES) {
                // Down from the flare to the resting burn, never to nothing.
                const fade = 1 - (burn - KINDLE_FRAME) / (FLARE_FRAMES - KINDLE_FRAME);
                const count = SPAWN_AT_REST + (SPAWN_PER_FRAME - SPAWN_AT_REST) * Math.max(fade, 0);
                return { count, arc: Math.PI * 2, from: 0 };
            }
            return { count: SPAWN_AT_REST, arc: Math.PI * 2, from: 0 };
        };

        const step = (now: number) => {
            // How many 60fps frames this tick stands for.
            const dt = last ? Math.min((now - last) / FRAME_MS, MAX_STEP) : 1;
            last = now;
            const palette = paletteRef.current;
            const gain = ALPHA_GAIN[palette.composite as keyof typeof ALPHA_GAIN] ?? 1;
            context.clearRect(0, 0, width, height);
            context.globalCompositeOperation = palette.composite;

            const { count, arc, from } = emission();
            owed += count * dt;
            const born = Math.floor(owed);
            owed -= born;
            for (let i = 0; i < born; i += 1) {
                const angle = from + (Math.random() - 0.5) * arc;
                const tintIndex = Math.floor(Math.random() * palette.tints.length);
                const arcane = tintIndex >= 3;
                const speed = (SPEED + (Math.random() - 0.5) * SPEED_VARIANCE) * (arcane ? ARCANE_SPEED : 1);
                const life = (LIFE + (Math.random() - 0.5) * LIFE_VARIANCE) * (arcane ? ARCANE_LIFE : 1);
                const size = (SIZE + (Math.random() - 0.5) * SIZE_VARIANCE) * width;
                const radius = ringRadius + (Math.random() - 0.5) * bed * 2;
                embers.push({
                    x: centreX + Math.cos(angle) * radius,
                    y: centreY + Math.sin(angle) * radius,
                    // Off the ring, and up: the drift outward is what makes the
                    // circle read as the thing that is burning.
                    vx: Math.cos(angle) * speed,
                    vy: Math.sin(angle) * speed,
                    age: 0,
                    life,
                    size,
                    shrink: (END_SIZE * width - size) / life,
                    tintIndex,
                    phase: Math.random() * Math.PI * 2,
                });
            }

            for (let index = embers.length - 1; index >= 0; index -= 1) {
                const ember = embers[index];
                ember.age += dt;
                if (ember.age >= ember.life || ember.size <= 0.4) {
                    embers.splice(index, 1);
                    continue;
                }
                const t = ember.age / ember.life;
                ember.x += ember.vx * dt;
                ember.y += ember.vy * dt;
                ember.size += ember.shrink * dt;

                // Warm white at the spark, its own tint by a fifth of its life —
                // the flame's own curve, so the two fires read as one.
                const k = Math.min(t / 0.22, 1);
                const tint = palette.tints[ember.tintIndex];
                const [sr, sg, sb] = palette.spark;
                const red = Math.round(sr + (tint[0] - sr) * k);
                const green = Math.round(sg + (tint[1] - sg) * k);
                const blue = Math.round(sb + (tint[2] - sb) * k);
                const twinkle = 0.78 + 0.22 * Math.sin(frame * 0.12 + ember.phase);
                const alpha = Math.min(t * 10, 1) * (1 - t) * palette.alpha * gain * twinkle;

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

            frame += dt;
            burn = activeRef.current ? Math.min(burn, KINDLE_FRAME) : burn + dt;

            // Out only when nobody is watching: hidden tab, or scrolled away.
            if (!watchedRef.current && embers.length === 0) {
                context.clearRect(0, 0, width, height);
                handle = 0;
                return;
            }
            handle = requestAnimationFrame(step);
        };

        wake.current = () => {
            // It comes back already burning: re-inscribing the circle every time
            // the tab is looked at again would be a page load on every glance.
            if (!handle && watchedRef.current) {
                burn = Math.max(burn, FLARE_FRAMES);
                last = 0;
                handle = requestAnimationFrame(step);
            }
        };

        const watch = () => {
            watchedRef.current = !document.hidden && onScreen.current;
            if (watchedRef.current) wake.current();
        };

        const observer = new IntersectionObserver(([entry]) => {
            onScreen.current = entry.isIntersecting;
            watch();
        });
        observer.observe(canvas);
        document.addEventListener('visibilitychange', watch);

        handle = requestAnimationFrame(step);

        return () => {
            observer.disconnect();
            document.removeEventListener('visibilitychange', watch);
            if (handle) cancelAnimationFrame(handle);
            handle = 0;
        };
    }, []);

    // Pointing at the sigil relights it, and the loop is woken rather than rebuilt.
    useEffect(() => {
        if (active) wake.current();
    }, [active]);

    return <canvas ref={canvasRef} className="campaign-sigil__embers" aria-hidden="true" />;
}
