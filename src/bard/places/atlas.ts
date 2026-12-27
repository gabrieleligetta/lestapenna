import { listAtlasEntries } from '../../db';
import type { PlaceSegment } from './detect';

/**
 * A name as it compares: just words.
 *
 * The parenthetical goes, because it is the model explaining itself rather than naming
 * somewhere — measured on this campaign, «Locanda (vicino all'Ateneo)» and «Rovine Antiche
 * (Cripte Divinità)» were written onto 312 fragments as places the atlas has never heard of.
 */
const plain = (name: string | null | undefined): string =>
    (name ?? '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();

const key = (macro: string | null | undefined, micro: string | null | undefined): string =>
    `${plain(macro)}|${plain(micro)}`;

export interface AtlasIndex {
    /** Both names together, as the atlas spells them. */
    byPair: Map<string, { macro: string; micro: string }>;
    /** The room alone, when only one place in the campaign carries that name. */
    byMicro: Map<string, { macro: string; micro: string }>;
}

export function atlasIndex(campaignId: number): AtlasIndex {
    const byPair = new Map<string, { macro: string; micro: string }>();
    const seenMicro = new Map<string, { macro: string; micro: string } | null>();

    for (const entry of listAtlasEntries(campaignId) as Array<{ macro_location: string | null; micro_location: string | null }>) {
        const place = { macro: entry.macro_location ?? '', micro: entry.micro_location ?? '' };
        byPair.set(key(place.macro, place.micro), place);

        const micro = key('', place.micro);
        // A room name that two regions share cannot stand alone.
        seenMicro.set(micro, seenMicro.has(micro) ? null : place);
    }

    const byMicro = new Map<string, { macro: string; micro: string }>();
    for (const [name, place] of seenMicro) if (place) byMicro.set(name, place);

    return { byPair, byMicro };
}

export interface CanonicalSegment extends PlaceSegment {
    /** True when the atlas has no such place: the model named somewhere new. */
    isNew: boolean;
}

/**
 * Puts the model's answer into the campaign's own words.
 *
 * A model handed a transcript invents a hierarchy: measured on a real session it promoted
 * a room to a region and made up floors under it, and those names would have been stamped
 * onto the fragments — scenes that match nothing on the places page, history rows that
 * point at no atlas entry. So a segment is snapped to the atlas where the atlas already
 * has that place, by both names or by an unambiguous room name.
 *
 * What does not match is kept and **marked**, not dropped: a session does discover places,
 * and the Analyst's `location_updates` is creating those atlas entries in the same run. The
 * mark is what lets a dry-run show a human which names are new before anything is written.
 */
export function canonicaliseSegments(campaignId: number, segments: PlaceSegment[]): CanonicalSegment[] {
    if (segments.length === 0) return [];
    const index = atlasIndex(campaignId);
    const all = [...index.byPair.values()];

    /*
     * The same place, said shorter.
     *
     * Measured on the session this was written for: the atlas calls it «Caverna del Fiume
     * Sotterraneo» and the model said «Fiume sotterraneo» — the place the table knows,
     * named the way people at the table actually say it. Containment catches that, and only
     * when exactly one atlas entry in the whole campaign can be meant: two candidates mean
     * the abbreviation is ambiguous, and an ambiguous match is a wrong place.
     *
     * **Deliberately not narrowed to the region first.** That was tried, to catch «Famine |
     * Rifugio» where the campaign also has a «Rifugio di Helena» in Pestum — and checked
     * against the transcripts it was a coin flip: right about the refuge, wrong about
     * «Famine | Rovine», which it snapped onto «Rovine Sotterranee» four sessions before
     * the party ever went underground. Both are the same shape, a known name extending a
     * spoken one; only the words of the evening tell them apart. A guess that writes into
     * `location_history` has to be better than a coin flip, so the ambiguous ones are
     * marked and left to a human.
     */
    const contained = (spoken: string): { macro: string; micro: string } | null => {
        if (spoken.length < 6) return null;
        const fits = all.filter((place) => {
            const known = plain(place.micro);
            return known.includes(spoken) || spoken.includes(known);
        });
        return fits.length === 1 ? fits[0] : null;
    };

    return segments.map((segment) => {
        const exact = index.byPair.get(key(segment.macro, segment.micro));
        if (exact) return { ...segment, macro: exact.macro, micro: exact.micro, isNew: false };

        const byRoom = index.byMicro.get(key('', segment.micro));
        if (byRoom) return { ...segment, macro: byRoom.macro, micro: byRoom.micro, isNew: false };

        const shorter = contained(plain(segment.micro));
        if (shorter) return { ...segment, macro: shorter.macro, micro: shorter.micro, isNew: false };

        /*
         * The region the model invented is a place the atlas already has.
         *
         * «Deserto Anomalo | Rovine Antiche»: the atlas knows «Terre Selvagge | Deserto
         * Anomalo e Rovine», so the model promoted the place to a region and made up a room
         * under it — 558 fragments, in this campaign, pointing nowhere. Collapsing to the
         * coarser known place is also what the Analyst is told to do with its own atlas:
         * one entry for the castle, not one per corridor.
         */
        const promoted = index.byMicro.get(key('', segment.macro)) ?? contained(plain(segment.macro));
        if (promoted) return { ...segment, macro: promoted.macro, micro: promoted.micro, isNew: false };

        return { ...segment, isNew: true };
    });
}
