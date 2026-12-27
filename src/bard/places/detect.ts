import { getMetadataClient } from '../config';
import { generateJson } from '../llm/generate';
import { PLACES_SEGMENTS_PROMPT, PLACES_SEGMENTS_SYSTEM } from '../prompts';
import { listAtlasEntries } from '../../db';
import { chunkTurns, renderTurn, type PlacesTurn } from './input';

/** The campaign's own names for its places, most recently touched first. */
function knownPlaces(campaignId: number): string[] {
    return listAtlasEntries(campaignId)
        .map((entry: any) => `${entry.macro_location ?? ''} | ${entry.micro_location ?? ''}`.trim())
        .filter((line: string) => line.length > 3);
}

/**
 * Where the party was, from the turn it arrived there.
 *
 * `fromTurn` is an index into the session's own turns — the anchor the Analyst's
 * `travel_sequence` never had, and the reason every row of `location_history` for a
 * session carries the same timestamp today.
 */
export interface PlaceSegment {
    fromTurn: number;
    macro: string;
    micro: string;
    /** Why they moved, in the table's own language. Kept for `location_history`. */
    reason: string;
}

/**
 * A named stretch of the evening, from the turn it opens.
 *
 * Deliberately not a field of `PlaceSegment`: a scene and a place are two different cuts
 * of the same hours. A chase crosses three rooms and stays one scene; a room holds four
 * scenes and nobody moves. The first version of this pass conflated them, and the
 * campaign's archive showed what that costs — nine sessions out of twenty never left one
 * place, so they came back with a single heading over three hours of play.
 */
export interface SceneSegment {
    fromTurn: number;
    title: string;
}

/** The two cuts of one session, each with its own boundaries. */
export interface DetectedSegments {
    places: PlaceSegment[];
    scenes: SceneSegment[];
}

interface ModelAnswer {
    places?: Array<{ fromTurn?: unknown; macro?: unknown; micro?: unknown; reason?: unknown }>;
    scenes?: Array<{ fromTurn?: unknown; title?: unknown }>;
}

const clean = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** An index the chunk actually contains, or NaN. */
const turnIn = (value: unknown, from: number, to: number): number => {
    const index = typeof value === 'number' ? Math.round(value) : NaN;
    return Number.isFinite(index) && index >= from && index < to ? index : NaN;
};

/**
 * Reads the model's answer without trusting it.
 *
 * Indices outside the chunk, unordered entries and empty names are all things a model
 * returns sooner or later, and every one of them would move fragments to a place nobody
 * ever was. An entry that fails any of these is dropped, not repaired.
 */
function readPlaces(parsed: ModelAnswer | null, from: number, to: number): PlaceSegment[] {
    if (!parsed || !Array.isArray(parsed.places)) return [];

    const places: PlaceSegment[] = [];
    for (const raw of parsed.places) {
        const fromTurn = turnIn(raw?.fromTurn, from, to);
        const macro = clean(raw?.macro);
        const micro = clean(raw?.micro);
        if (!Number.isFinite(fromTurn) || (!macro && !micro)) continue;
        places.push({ fromTurn, macro, micro, reason: clean(raw?.reason) });
    }
    return places.sort((a, b) => a.fromTurn - b.fromTurn);
}

function readScenes(parsed: ModelAnswer | null, from: number, to: number): SceneSegment[] {
    if (!parsed || !Array.isArray(parsed.scenes)) return [];

    const scenes: SceneSegment[] = [];
    for (const raw of parsed.scenes) {
        const fromTurn = turnIn(raw?.fromTurn, from, to);
        const title = clean(raw?.title);
        if (!Number.isFinite(fromTurn) || !title) continue;
        scenes.push({ fromTurn, title });
    }
    return scenes.sort((a, b) => a.fromTurn - b.fromTurn);
}

const samePlace = (a: PlaceSegment, b: PlaceSegment) => a.macro === b.macro && a.micro === b.micro;

/**
 * How much evening a scene has to cover before it earns its own heading.
 *
 * This is the table of contents of an evening, not a beat sheet: without a floor a model
 * asked to cut by subject returns a heading every few lines, which reads worse than the
 * single heading it replaces.
 */
export const MIN_SCENE_TURNS = 25;

/**
 * One ordered list of arrivals out of the per-chunk answers.
 *
 * Chunks overlap, so the same arrival is usually reported twice: the first report wins,
 * and anything that repeats the place already in force is not a move at all. Two chunks
 * disagreeing about the same turn is settled the same way — earlier answer, later
 * silence — because a later chunk saw less of what led there.
 */
export function stitchPlaces(perChunk: PlaceSegment[][]): PlaceSegment[] {
    const stitched: PlaceSegment[] = [];

    for (const places of perChunk) {
        for (const place of places) {
            const last = stitched[stitched.length - 1];
            if (last && place.fromTurn <= last.fromTurn) continue;
            if (last && samePlace(last, place)) continue;
            stitched.push(place);
        }
    }

    return stitched;
}

/**
 * One ordered list of scenes, on its own boundaries.
 *
 * Same overlap rule as the places, plus the floor: a heading repeated from the chunk
 * before is the overlap talking, and one that opens a handful of lines after the last is
 * the model narrating beats instead of naming stretches.
 */
export function stitchScenes(perChunk: SceneSegment[][]): SceneSegment[] {
    const stitched: SceneSegment[] = [];

    for (const scenes of perChunk) {
        for (const scene of scenes) {
            const last = stitched[stitched.length - 1];
            if (last && scene.fromTurn <= last.fromTurn) continue;
            if (last && scene.title === last.title) continue;
            if (last && scene.fromTurn - last.fromTurn < MIN_SCENE_TURNS) continue;
            stitched.push(scene);
        }
    }

    return stitched;
}

export interface DetectOptions {
    /** The campaign whose atlas names the model should reuse. */
    campaignId?: number;
    /** Where the session opens, when the model's first arrival starts later than turn 0. */
    openingPlace?: { macro: string; micro: string } | null;
    /** Language the reasons and titles are written in, as the campaign writes them. */
    locale?: string;
}

/**
 * Asks a model where the party was and what each stretch of the evening is called.
 *
 * One reading, two answers. The transcript is the expensive part of this call — the two
 * cuts are a few dozen output tokens each — so they are asked together and *used*
 * separately: the caller writes either, both, or neither.
 *
 * The metadata phase on purpose: this is placement, not prose — the cheap model of the
 * table's own configuration, through the one dispatcher, so the call is billed and
 * routed like every other.
 */
export async function detectSessionSegments(
    turns: PlacesTurn[],
    options: DetectOptions = {},
): Promise<DetectedSegments> {
    if (turns.length === 0) return { places: [], scenes: [] };

    const route = await getMetadataClient();
    const known = options.campaignId ? knownPlaces(options.campaignId) : [];
    const placesPerChunk: PlaceSegment[][] = [];
    const scenesPerChunk: SceneSegment[][] = [];
    let carried = options.openingPlace ? { ...options.openingPlace, title: undefined as string | undefined } : null;

    for (const { from, to } of chunkTurns(turns)) {
        const body = turns.slice(from, to).map(renderTurn).join('\n');
        const ai = await generateJson<ModelAnswer>({
            route,
            label: 'places',
            system: PLACES_SEGMENTS_SYSTEM,
            prompt: PLACES_SEGMENTS_PROMPT(body, carried, options.locale, known),
            temperature: 0.1,
        });

        const places = readPlaces(ai.parsed ?? null, from, to);
        const scenes = readScenes(ai.parsed ?? null, from, to);
        placesPerChunk.push(places);
        scenesPerChunk.push(scenes);

        // What the next chunk opens in: the last thing said about either cut.
        const lastPlace = places[places.length - 1];
        const lastScene = scenes[scenes.length - 1];
        carried = {
            macro: lastPlace?.macro ?? carried?.macro ?? '',
            micro: lastPlace?.micro ?? carried?.micro ?? '',
            title: lastScene?.title ?? carried?.title,
        };
    }

    const places = stitchPlaces(placesPerChunk);
    const scenes = stitchScenes(scenesPerChunk);

    // The evening has to start somewhere: without an opening arrival the fragments before
    // the first move would keep the place frozen at recording time, which is the very
    // value this pass exists to replace.
    const opening = options.openingPlace;
    if (opening && (places.length === 0 || places[0].fromTurn > 0)) {
        const first = places[0];
        if (!first || !samePlace(first, { ...opening, fromTurn: 0, reason: '' })) {
            places.unshift({ fromTurn: 0, macro: opening.macro, micro: opening.micro, reason: '' });
        } else {
            places[0] = { ...first, fromTurn: 0 };
        }
    }

    // A scene that opens after the first word leaves the lines before it unnamed. There
    // is no frozen value to fall back on here, so the first scene simply starts earlier.
    if (scenes.length > 0 && scenes[0].fromTurn > 0) scenes[0] = { ...scenes[0], fromTurn: 0 };

    return { places, scenes };
}
