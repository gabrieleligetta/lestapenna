import { clearSessionLocationHistory } from '../../db';
import { arriveAt } from '../../services/atlasEntries';
import { recordingRepository } from '../../db/repositories/RecordingRepository';
import type { CanonicalSegment } from './atlas';
import type { PlaceSegment, SceneSegment } from './detect';
import type { PlacesTurn } from './input';

/** What a stretch of the evening covers, whichever cut drew it. */
interface Span {
    /** Wall clock of the first line in it: the timestamp `location_history` was missing. */
    at: number;
    /** Fragments this stretch is written onto. */
    filenames: string[];
    turns: number;
}

export interface AppliedPlace extends Span {
    macro: string;
    micro: string;
    reason: string;
    /** True when this place is not in the campaign's atlas — a name the session invented. */
    isNew: boolean;
}

export interface AppliedScene extends Span {
    title: string;
}

/**
 * Turns boundaries into the spans that decide what the reader sees.
 *
 * A fragment is one file, and the transcript page reads its columns — so a fragment that
 * straddles a boundary has to pick a side. It takes the side of its **first** line: the
 * change is announced inside it, and the words before the announcement belong to what came
 * before. Used by both cuts, which is the point: a scene boundary and a place boundary
 * land on fragments by the same rule, without either knowing about the other.
 */
function spans(turns: PlacesTurn[], boundaries: number[]): Span[] {
    const planned: Span[] = boundaries.map((fromTurn) => ({
        at: turns[Math.min(fromTurn, turns.length - 1)]?.time ?? turns[0].time,
        filenames: [],
        turns: 0,
    }));

    const claimed = new Set<string>();
    let current = 0;

    for (const turn of turns) {
        while (current + 1 < boundaries.length && turn.index >= boundaries[current + 1]) current += 1;
        const span = planned[current];
        span.turns += 1;
        if (turn.filename && !claimed.has(turn.filename)) {
            claimed.add(turn.filename);
            span.filenames.push(turn.filename);
        }
    }

    return planned;
}

export function planPlaces(turns: PlacesTurn[], places: PlaceSegment[]): AppliedPlace[] {
    if (turns.length === 0 || places.length === 0) return [];
    const ordered = [...places].sort((a, b) => a.fromTurn - b.fromTurn);

    return spans(turns, ordered.map((place) => place.fromTurn)).map((span, index) => ({
        ...span,
        macro: ordered[index].macro,
        micro: ordered[index].micro,
        reason: ordered[index].reason,
        isNew: (ordered[index] as CanonicalSegment).isNew === true,
    }));
}

export function planScenes(turns: PlacesTurn[], scenes: SceneSegment[]): AppliedScene[] {
    if (turns.length === 0 || scenes.length === 0) return [];
    const ordered = [...scenes].sort((a, b) => a.fromTurn - b.fromTurn);

    return spans(turns, ordered.map((scene) => scene.fromTurn))
        .map((span, index) => ({ ...span, title: ordered[index].title }));
}

export interface ApplyResult {
    places: AppliedPlace[];
    scenes: AppliedScene[];
    /** Fragments whose place was rewritten. */
    fragments: number;
    /** Fragments whose heading was rewritten. */
    sceneFragments: number;
}

const empty = (): ApplyResult => ({ places: [], scenes: [], fragments: 0, sceneFragments: 0 });

export interface ApplyOptions {
    dryRun?: boolean;
    /** Leaves the other cut alone. Rewriting the headings must not move anybody. */
    only?: 'places' | 'scenes';
}

/**
 * Writes the two cuts onto the session, each on its own.
 *
 * Both are rewritten rather than merged. The fragments' frozen place is whatever the
 * campaign's current location happened to be while the recorder was running — nobody
 * declares it with `/luogo`, so there is no table truth to protect — and the history rows
 * this replaces all carried the session's start time, which is not a moment.
 *
 * `only` is what makes them independent in practice: re-cutting an evening into better
 * scenes costs one model call and touches one column, leaving places and
 * `location_history` exactly as they were.
 */
export function applySessionPlaces(
    sessionId: string,
    campaignId: number,
    turns: PlacesTurn[],
    segments: { places: PlaceSegment[]; scenes: SceneSegment[] },
    options: ApplyOptions = {},
): ApplyResult {
    const wantPlaces = options.only !== 'scenes';
    const wantScenes = options.only !== 'places';

    const places = wantPlaces ? planPlaces(turns, segments.places) : [];
    const scenes = wantScenes ? planScenes(turns, segments.scenes) : [];
    const result: ApplyResult = {
        places,
        scenes,
        fragments: places.reduce((total, place) => total + place.filenames.length, 0),
        sceneFragments: scenes.reduce((total, scene) => total + scene.filenames.length, 0),
    };
    if (options.dryRun) return result;

    for (const scene of scenes) {
        recordingRepository.setRecordingScene(scene.filenames, scene.title || null);
    }

    if (places.length === 0) return result;

    for (const place of places) {
        recordingRepository.setRecordingPlaces(place.filenames, place.macro || null, place.micro || null);
    }

    clearSessionLocationHistory(sessionId);
    for (const place of places) {
        arriveAt(campaignId, place.macro || null, place.micro || null, {
            sessionId,
            reason: place.reason || undefined,
            timestamp: place.at,
        });
    }

    return result;
}

export { empty as emptyApplyResult };
