/**
 * Where a campaign's calendar starts, and what happened there.
 *
 * A current year is a number until somebody says «1482 years since what»: the
 * founding event is the answer, and it lives in the chronicle because that is
 * where dates are read. It is written as a world event of its own type so it can
 * be found again — the creation form asks for it, the settings edit it, and both
 * have to land on the same row rather than leaving a trail of anchors.
 *
 * Campaigns that set their year zero before this type existed keep theirs as an
 * ordinary event: rewriting somebody's chronicle to fit a new column would be a
 * worse bargain than letting the old ones be edited by hand.
 */

import { db } from '../db/client';
import { worldRepository } from '../db/repositories/WorldRepository';

/** Marks the one event every date of the campaign is measured against. */
export const ORIGIN_EVENT_TYPE = 'ORIGIN';

export interface CampaignOrigin {
    year: number;
    event: string;
}

export function readCampaignOrigin(campaignId: number): CampaignOrigin | null {
    const row = db.prepare(`
        SELECT description, year FROM world_history
        WHERE campaign_id = ? AND event_type = ?
        ORDER BY id DESC LIMIT 1
    `).get(campaignId, ORIGIN_EVENT_TYPE) as { description: string; year: number | null } | undefined;

    return row ? { year: row.year ?? 0, event: row.description } : null;
}

/**
 * Replaces the origin, rather than adding another one.
 *
 * There is one calendar per campaign, so there is one anchor: editing it has to
 * move the mark, not leave the previous one behind for the chronicle to show
 * twice. The current year is deliberately untouched — that is what tells this
 * apart from `$year0`, which is the in-play gesture of restarting the count from
 * today and does set the year to zero.
 */
export function setCampaignOrigin(campaignId: number, year: number, event: string): void {
    db.prepare('DELETE FROM world_history WHERE campaign_id = ? AND event_type = ?')
        .run(campaignId, ORIGIN_EVENT_TYPE);
    worldRepository.addWorldEvent(campaignId, null, event, ORIGIN_EVENT_TYPE, year, true);
}
