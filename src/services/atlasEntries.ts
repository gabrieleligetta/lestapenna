/**
 * Recording what was said about a place named at a boundary.
 *
 * A session, a command or the world setup speaks of a place by its pair of names; the atlas
 * works by id. This is the one step between the two for writes: the place those names designate,
 * described, or created when the atlas has none — in one transaction, so two writers naming the
 * same new place cannot both create it.
 */
import { db } from '../db/client';
import { campaignRepository } from '../db/repositories/CampaignRepository';
import { locationRepository, type AtlasFields, type PartyMove } from '../db/repositories/LocationRepository';
import type { AtlasEntryFull } from '../db/types';

export function describePlace(campaignId: number, macro: string, micro: string, fields: AtlasFields): AtlasEntryFull {
    return db.transaction(() => {
        const existing = locationRepository.findAtlasEntryByName(campaignId, macro, micro);
        if (!existing) return locationRepository.createAtlasEntry(campaignId, macro, micro, fields);
        locationRepository.updateAtlasDescription(existing.id, fields);
        return locationRepository.getAtlasEntry(existing.id)!;
    }).immediate();
}

/**
 * The party is where somebody said it is: a command, the web form, the Analyst's journey. The one
 * step from a pair of names to a move, which then goes by id: a place the atlas has never heard of
 * gets its entry here, so the travel log only ever names places that exist. Without a spot there
 * is no place, and the position stays half a name with no journey.
 */
export function arriveAt(campaignId: number, macro: string | null, micro: string | null, move: PartyMove = {}): void {
    db.transaction(() => {
        const region = macro ?? campaignRepository.getCampaignLocationById(campaignId)?.macro ?? null;
        if (!region || !micro) {
            locationRepository.setPartialPartyPosition(campaignId, region, micro);
            return;
        }
        const place = locationRepository.findAtlasEntryByName(campaignId, region, micro)
            ?? locationRepository.createAtlasEntry(campaignId, region, micro, { description: '' });
        locationRepository.movePartyTo(place.id, move);
    }).immediate();
}
