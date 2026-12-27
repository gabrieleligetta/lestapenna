/**
 * How the picture should be taken, as opposed to what is in it.
 *
 * The dossier answers «what does this subject look like»; none of it answers
 * «how close, from where, in what light». Those were buried in one style
 * sentence that said *head and shoulders* whatever anyone wanted, which is why
 * every portrait came out the same bust — a lot of work to establish that a
 * character wears a long gown, and then a picture that stops above it.
 *
 * Closed sets rather than free text on purpose. They are localisable, they
 * cannot contradict each other, and each maps to one phrase a model reliably
 * understands. Anything outside them still goes in the person's own prompt,
 * which is the right place for the unusual request.
 */

import type { SubjectKind } from './entityFacts';

export const SHOT_FRAMINGS = ['face', 'bust', 'half', 'full', 'wide', 'detail', 'sheet'] as const;
export type ShotFraming = typeof SHOT_FRAMINGS[number];

export const SHOT_POSES = ['frontal', 'three_quarter', 'profile', 'back', 'action', 'seated'] as const;
export type ShotPose = typeof SHOT_POSES[number];

export const SHOT_LIGHTS = ['soft', 'dramatic', 'backlit', 'candlelight', 'daylight', 'night'] as const;
export type ShotLight = typeof SHOT_LIGHTS[number];

export const SHOT_BACKGROUNDS = ['neutral', 'location', 'dark', 'light'] as const;
export type ShotBackground = typeof SHOT_BACKGROUNDS[number];

export interface ImageShot {
    framing?: ShotFraming | null;
    pose?: ShotPose | null;
    light?: ShotLight | null;
    background?: ShotBackground | null;
}

/**
 * Which framings make sense for which subject.
 *
 * A tavern has no bust and a sword has no pose; offering the word invites a
 * picture that tries to honour it.
 */
export const FRAMINGS_BY_KIND: Record<SubjectKind, readonly ShotFraming[]> = {
    person: ['face', 'bust', 'half', 'full', 'sheet'],
    place: ['wide', 'detail', 'sheet'],
    object: ['full', 'detail', 'sheet'],
};

/** What the person sees if they change nothing — today's behaviour, made explicit. */
export const DEFAULT_SHOT: Record<SubjectKind, {
    framing: ShotFraming;
    light: ShotLight;
    background: ShotBackground;
}> = {
    person: { framing: 'bust', light: 'soft', background: 'neutral' },
    place: { framing: 'wide', light: 'daylight', background: 'location' },
    object: { framing: 'full', light: 'soft', background: 'neutral' },
};

const FRAMING_PHRASE: Record<ShotFraming, string> = {
    face: 'Framing: a close-up of the face and head only.',
    bust: 'Framing: head and shoulders.',
    half: 'Framing: from the waist up, showing what is worn on the upper body.',
    full: 'Framing: the whole figure from head to foot, nothing cropped.',
    wide: 'Framing: a wide shot that takes in the whole place.',
    detail: 'Framing: a close view of one telling detail.',
    // Never read: a sheet answers from SHEET_PHRASE, which differs by subject.
    sheet: '',
};

/**
 * The reference sheet: a picture whose job is to be *drawn from* later.
 *
 * Measured over sixteen runs of one scene. A subject whose only picture was a
 * dark, back-turned painting lost its species every time the framing brought it
 * close — a knight in plate once, a smooth black humanoid the next — while a
 * subject with a full-body portrait on a neutral ground, evenly lit, was itself
 * sixteen times out of sixteen. Drawing a three-view sheet from the bad picture
 * and using that instead held the first subject too, in close-up. Google's own
 * guidance for this model says the same: a reference should be clear and evenly
 * lit, and one front-facing image is still not enough.
 *
 * Three phrasings rather than one, for the same reason `FRAMINGS_BY_KIND` is
 * split: a ruin has no back view and a sword has no pose. A place gets *studies*
 * and not a view on purpose — a view is a composed shot, and a composed shot is
 * what `promptCast.ts#withoutBorrowedFrame` and `centreSquare` exist to keep a
 * model from copying arch for arch. A sheet of details cannot be copied as a
 * frame because it is not a frame.
 */
const SHEET_PHRASE: Record<SubjectKind, string> = {
    person: 'Framing: a character reference sheet. Draw the same subject three'
        + ' times across one frame, on a single plain, flat, light neutral ground,'
        + ' evenly lit with soft even studio light and no cast shadows: full body'
        + ' facing the viewer, full body in three-quarter view, and full body from'
        + ' behind. Every view whole, sharp and clearly readable, nothing cropped.',
    object: 'Framing: a reference sheet. Draw the same object three times across'
        + ' one frame, on a single plain, flat, light neutral ground, evenly lit'
        + ' with no cast shadows: the whole object from the front, the whole object'
        + ' from behind, and one close study of its making and its wear. Every view'
        + ' whole, sharp and clearly readable, nothing cropped.',
    place: 'Framing: a reference sheet of studies rather than a view. Lay several'
        + ' separate close studies of this place across one frame on a plain, flat,'
        + ' light neutral ground: its materials up close, one piece of its'
        + ' structure, and the shape and colour of its light. This is not one scene'
        + ' — no horizon, no composed shot, no single camera.',
};

const POSE_PHRASE: Record<ShotPose, string> = {
    frontal: 'Pose: facing the viewer squarely.',
    three_quarter: 'Pose: turned three-quarters towards the viewer.',
    profile: 'Pose: seen in profile, from the side.',
    back: 'Pose: seen from behind, looking away.',
    action: 'Pose: caught mid-movement, weight off centre.',
    seated: 'Pose: seated.',
};

const LIGHT_PHRASE: Record<ShotLight, string> = {
    soft: 'Lighting: soft and diffuse, gentle shadows.',
    dramatic: 'Lighting: hard and directional, deep shadows.',
    backlit: 'Lighting: from behind, the subject rimmed with light.',
    candlelight: 'Lighting: warm candlelight from below.',
    daylight: 'Lighting: open daylight.',
    night: 'Lighting: night, little light and cold colour.',
};

const BACKGROUND_PHRASE: Record<ShotBackground, string> = {
    neutral: 'Background: plain and neutral, nothing competing with the subject.',
    location: 'Background: the place this belongs to, suggested rather than detailed.',
    dark: 'Background: a plain dark ground.',
    light: 'Background: a plain pale ground.',
};

/**
 * The shot as instructions, in a fixed order.
 *
 * Emitted even when nothing was chosen: the defaults are the behaviour the
 * product already had, and stating them beats leaving a model to guess a
 * framing it will then guess differently next time.
 */
export function shotLines(
    kind: SubjectKind,
    shot: ImageShot | null | undefined,
    options: {
        /**
         * A scene already carries a place and, when it happened, the recorded
         * light of that moment. An empty selector must therefore mean "say
         * nothing", not silently inject the location-card defaults.
         */
        onlyExplicitLightAndBackground?: boolean;
        /** An empty scene selector lets its recorded composition speak. */
        onlyExplicitFraming?: boolean;
        /** Recorded scene facts outrank a photographic control. */
        suppressLight?: boolean;
        /** A recorded setting outranks a generic background control. */
        suppressBackground?: boolean;
    } = {},
): string[] {
    const defaults = DEFAULT_SHOT[kind];
    const chosenFraming = pick(shot?.framing, FRAMINGS_BY_KIND[kind]);
    // A sheet already says its light, its ground and every view it holds. Letting
    // the other three controls speak alongside it would allow a reference sheet
    // by candlelight, which is a reference nothing can be drawn from.
    if (chosenFraming === 'sheet') return [SHEET_PHRASE[kind]];
    const framing = chosenFraming ?? (options.onlyExplicitFraming ? null : defaults.framing);
    const chosenLight = options.suppressLight ? null : pick(shot?.light, SHOT_LIGHTS);
    const chosenBackground = options.suppressBackground
        ? null
        : pick(shot?.background, SHOT_BACKGROUNDS);
    const light = chosenLight ?? (options.onlyExplicitLightAndBackground ? null : defaults.light);
    const background = chosenBackground
        ?? (options.onlyExplicitLightAndBackground ? null : defaults.background);
    // A pose only exists for somebody who can hold one.
    const pose = kind === 'person' ? pick(shot?.pose, SHOT_POSES) : null;

    return [
        ...(framing ? [FRAMING_PHRASE[framing]] : []),
        ...(pose ? [POSE_PHRASE[pose]] : []),
        ...(light ? [LIGHT_PHRASE[light]] : []),
        ...(background ? [BACKGROUND_PHRASE[background]] : []),
    ];
}

function pick<T extends string>(value: unknown, allowed: readonly T[]): T | null {
    return typeof value === 'string' && (allowed as readonly string[]).includes(value)
        ? value as T
        : null;
}
