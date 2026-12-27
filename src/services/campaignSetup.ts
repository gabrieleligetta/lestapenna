/**
 * The birth of a campaign, once for both interfaces.
 *
 * It used to live only in `$createcampaign`, and the web app had no way of
 * creating one. Campaign creation deliberately stops at infrastructure:
 * joining the table and nominating its DM are explicit setup steps.
 */

import { campaignRepository } from '../db/repositories/CampaignRepository';
import { factionRepository } from '../db/repositories/FactionRepository';
import { arriveAt } from './atlasEntries';
import { setCampaignOrigin } from './campaignOrigin';
import type { Campaign } from '../db/types';

export interface CreateCampaignInput {
    guildId: string;
    name: string;
    /** The table's spoken language. On the bot it is asked for later, so it is optional. */
    language?: string | null;
    currentYear?: number | null;
    partyName?: string;
    /**
     * Where the party is, asked here rather than left for later.
     *
     * `$listen` refuses to record until the year, the place and a party name of
     * the table's own are all set — and two of the three were already on this
     * form. Leaving the third to a command meant a table finished creating its
     * campaign, pressed record, and was sent back to configure a world it
     * thought it had just configured.
     */
    macroLocation?: string | null;
    microLocation?: string | null;
    /**
     * Where the campaign's calendar starts, and what happened there.
     *
     * Asked at creation because the current year is meaningless without it: 1993
     * is a number until somebody says 1993 years since what. The pair goes into
     * the timeline as the event the count is measured from, and it does NOT move
     * the current year — that is the difference from `$year0`, which is the
     * in-play gesture of restarting the count from today.
     */
    originYear?: number | null;
    originEvent?: string | null;
    /** People at this table, the one running it included. */
    expectedPlayers?: number | null;
}

/** Name already used in the same guild, compared tolerantly of spaces and case. */
export function findCampaignByName(guildId: string, name: string): Campaign | undefined {
    const wanted = name.trim().toLowerCase();
    return campaignRepository.getCampaigns(guildId).find(c => c.name.trim().toLowerCase() === wanted);
}

export function createCampaignWithParty(input: CreateCampaignInput): Campaign {
    const name = input.name.trim();
    const campaignId = campaignRepository.createCampaign(input.guildId, name);

    factionRepository.createPartyFaction(campaignId, input.partyName?.trim() || undefined);

    if (input.language !== undefined) campaignRepository.setCampaignLanguage(campaignId, input.language);
    if (input.currentYear !== undefined && input.currentYear !== null) {
        campaignRepository.setCampaignYear(campaignId, input.currentYear);
    }

    const macro = input.macroLocation?.trim() || null;
    const micro = input.microLocation?.trim() || null;
    // `skipHistory`, because a campaign that has not been played yet has no
    // history to write to: this is where the party starts, not somewhere it
    // travelled to.
    if (macro || micro) arriveAt(campaignId, macro, micro, { isManual: true, skipHistory: true });

    // The event carries the year, never the other way round: an anchor year with
    // nothing to explain it is a calendar nobody can read, so a year given alone
    // is dropped rather than written as a nameless mark in the chronicle.
    const originEvent = input.originEvent?.trim();
    if (originEvent) setCampaignOrigin(campaignId, input.originYear ?? 0, originEvent);

    if (input.expectedPlayers !== undefined && input.expectedPlayers !== null) {
        campaignRepository.setExpectedPlayers(campaignId, input.expectedPlayers);
    }

    /**
     * The first campaign of a server becomes the one it is playing.
     *
     * A server with exactly one campaign and none of them active is a state
     * nobody chose and nothing explains: `$listen` refuses, saying there is no
     * active campaign, about the only campaign there is. Whoever just created it
     * has said everything they had to say.
     *
     * Only the first, though. A table that already has an active campaign and
     * creates a second one is not necessarily switching tonight's recording to
     * it, and doing that silently would send a session into the wrong campaign —
     * `/selectcampaign`, or the button on the campaign page, is how that is said
     * out loud.
     */
    if (!campaignRepository.getActiveCampaign(input.guildId)) {
        campaignRepository.setActiveCampaign(input.guildId, campaignId);
    }

    return campaignRepository.getCampaignById(campaignId)!;
}
