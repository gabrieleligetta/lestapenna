import { applySessionPlaces, type ApplyOptions, type ApplyResult } from './apply';
import { canonicaliseSegments } from './atlas';
import { detectSessionSegments, stitchScenes, type PlaceSegment, type SceneSegment } from './detect';
import { buildPlacesTurns, type PlacesTurn } from './input';

export { buildPlacesTurns, chunkTurns, renderTurn, type PlacesTurn } from './input';
export {
    detectSessionSegments, stitchPlaces, stitchScenes, MIN_SCENE_TURNS,
    type PlaceSegment, type SceneSegment, type DetectedSegments,
} from './detect';
export {
    applySessionPlaces, planPlaces, planScenes,
    type AppliedPlace, type AppliedScene, type ApplyResult, type ApplyOptions,
} from './apply';
export { atlasIndex, canonicaliseSegments, type CanonicalSegment } from './atlas';

/** One move as the Analyst reports it, once `atMinute` exists. */
export interface TravelEntry {
    macro: string;
    micro: string;
    reason?: string;
    /** What the Analyst called this stretch, before `scenes` existed. @deprecated */
    title?: string;
    /** Minutes into the session, from the markers in the transcript it read. */
    atMinute?: number;
}

/** One named stretch of the evening as the Analyst reports it. */
export interface SceneEntry {
    title: string;
    atMinute?: number;
}

/** The first turn spoken at or after that minute — the anchor the marker stands for. */
export function turnAtMinute(turns: PlacesTurn[], minute: number): number {
    if (turns.length === 0) return 0;
    const found = turns.find((turn) => turn.minute >= minute);
    return found ? found.index : turns[turns.length - 1].index;
}

const anchored = (entry: { atMinute?: number }): boolean =>
    typeof entry.atMinute === 'number' && Number.isFinite(entry.atMinute);

/** Travel entries that carry a marker, in order, as places. */
export function segmentsFromTravel(turns: PlacesTurn[], travel: TravelEntry[]): PlaceSegment[] {
    return travel
        .filter(anchored)
        .map((entry) => ({
            fromTurn: turnAtMinute(turns, Math.max(0, Math.round(entry.atMinute!))),
            macro: entry.macro,
            micro: entry.micro,
            reason: entry.reason ?? '',
        }))
        .sort((a, b) => a.fromTurn - b.fromTurn);
}

/**
 * The Analyst's scenes, in order.
 *
 * `travel` is the fallback and only that: an answer cached before `scenes` existed hung
 * the heading off the move, so its titles are scene boundaries that happen to coincide
 * with arrivals. Reading them keeps every session already processed looking the way it
 * looks today, instead of losing its headings to a schema change.
 */
export function segmentsFromScenes(
    turns: PlacesTurn[],
    scenes: SceneEntry[] | undefined,
    travel: TravelEntry[] = [],
): SceneSegment[] {
    const source: SceneEntry[] = scenes && scenes.length > 0
        ? scenes
        : travel.filter((entry) => (entry.title ?? '').trim().length > 0)
            .map((entry) => ({ title: entry.title!.trim(), atMinute: entry.atMinute }));

    const placed = source
        .filter(anchored)
        .filter((entry) => entry.title.trim().length > 0)
        .map((entry) => ({
            fromTurn: turnAtMinute(turns, Math.max(0, Math.round(entry.atMinute!))),
            title: entry.title.trim(),
        }))
        .sort((a, b) => a.fromTurn - b.fromTurn);

    // The same floor the detection pass applies: whoever names the scenes, a heading every
    // few lines is a beat sheet.
    return stitchScenes([placed]);
}

export interface ResolveOptions {
    sessionId: string;
    campaignId: number;
    /** What the Analyst reported, already reconciled against the atlas by the caller. */
    travel?: TravelEntry[];
    /** How the Analyst cut the evening into scenes. */
    scenes?: SceneEntry[];
    locale?: string;
    dryRun?: boolean;
    /** Skips the fallback pass: the archive script decides for itself when to pay for one. */
    detectWhenUnanchored?: boolean;
    /** Rewrites one cut and leaves the other exactly as it is. */
    only?: ApplyOptions['only'];
}

export interface ResolveResult extends ApplyResult {
    /** Where the places came from, and where the scenes came from — not the same question. */
    source: 'analyst' | 'detected' | 'none';
    sceneSource: 'analyst' | 'detected' | 'none';
    turns: number;
}

const nothing = (source: ResolveResult['source'] = 'none'): ResolveResult =>
    ({ source, sceneSource: 'none', turns: 0, places: [], scenes: [], fragments: 0, sceneFragments: 0 });

/**
 * Where the party was, and what the evening is made of, written onto the session.
 *
 * Two cuts, two sources, and the cheap road is the default for both. The Analyst already
 * reads the whole transcript, so once that transcript carries a marker every twenty turns
 * it can say *when* a move happened and *when* a scene opened for the price of one number
 * each — against the thirty-odd thousand tokens a second reading costs. The dedicated pass
 * stays as the net: a session whose answer came back without anchors (an older model, a
 * truncated answer, an archive session written before the markers existed) still gets both,
 * it just pays for them.
 *
 * The cuts never fall back for each other. Anchored travel with no scenes leaves the
 * headings alone rather than inventing them from the moves.
 */
export async function resolveSessionPlaces(options: ResolveOptions): Promise<ResolveResult> {
    const wantPlaces = options.only !== 'scenes';
    const wantScenes = options.only !== 'places';
    const travel = options.travel ?? [];

    // Nothing to anchor and nothing allowed to look: leave without reading the transcript
    // at all. This is the path every re-ingestion of an old session takes.
    const hasAnchors = (wantPlaces && travel.some(anchored))
        || (wantScenes && ((options.scenes ?? []).some(anchored) || travel.some(entry => anchored(entry) && entry.title)));
    if (!hasAnchors && options.detectWhenUnanchored === false) return nothing();

    const turns = buildPlacesTurns(options.sessionId);
    if (turns.length === 0) return nothing();

    let places = wantPlaces ? segmentsFromTravel(turns, travel) : [];
    let scenes = wantScenes ? segmentsFromScenes(turns, options.scenes, travel) : [];
    let source: ResolveResult['source'] = places.length > 0 ? 'analyst' : 'none';
    let sceneSource: ResolveResult['sceneSource'] = scenes.length > 0 ? 'analyst' : 'none';

    const missing = (wantPlaces && places.length === 0) || (wantScenes && scenes.length === 0);
    if (missing && options.detectWhenUnanchored !== false) {
        // The place frozen on the first fragment is a poor answer for the evening and a
        // fair one for its first minute: it is where the recorder thought they were when
        // the first word was said, and the pass only uses it until the first real move.
        const first = turns[0];
        const opening = first.macro || first.micro
            ? { macro: first.macro ?? '', micro: first.micro ?? '' }
            : null;
        const detected = await detectSessionSegments(turns, {
            campaignId: options.campaignId,
            locale: options.locale,
            openingPlace: opening,
        });

        // One reading, two answers, and each is used only where the Analyst had nothing:
        // a cut the Analyst anchored is never overwritten by the fallback.
        if (wantPlaces && places.length === 0 && detected.places.length > 0) {
            places = detected.places;
            source = 'detected';
        }
        if (wantScenes && scenes.length === 0 && detected.scenes.length > 0) {
            scenes = detected.scenes;
            sceneSource = 'detected';
        }
    }

    if (places.length === 0 && scenes.length === 0) {
        return { ...nothing(source), sceneSource, turns: turns.length };
    }

    // In the campaign's own words: a name the atlas does not know is kept but marked,
    // never quietly stamped onto the fragments as if it were a place the table knows.
    if (places.length > 0) places = canonicaliseSegments(options.campaignId, places);

    const applied = applySessionPlaces(
        options.sessionId,
        options.campaignId,
        turns,
        { places, scenes },
        { dryRun: options.dryRun, only: options.only },
    );
    return { ...applied, source, sceneSource, turns: turns.length };
}
