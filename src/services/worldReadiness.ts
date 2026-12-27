// Through the barrel, not the repository module: that is the surface the tests
// of `$listen` replace, and reaching past it would make this function the one
// piece of the gate they cannot stand in for.
import { campaignMemberRepository, factionRepository } from '../db';
import type { Campaign } from '../db/types';
import { characterRepository } from '../db';

/**
 * The name a party carries until somebody names it.
 *
 * Written once here and read from `createPartyFaction`'s default: a table that
 * never chose is not a table that chose this.
 */
export const UNNAMED_PARTY = 'Heros Party';

/**
 * The smallest table the Bard has anything to record: someone running it and at
 * least one person playing.
 *
 * `expected_players` counts everybody who sits down, the one running it
 * included, so 1 is a table of one — and the setup used to call it finished the
 * moment that single person had a name, with no player configured at all. The
 * form, the two endpoints that accept the number and the readiness check all
 * read it from here.
 */
export const MIN_TABLE_PEOPLE = 2;

/**
 * The name the web panel writes on the sheet of whoever says they run the table.
 *
 * A convenience, not the mark of it: tables that were set up from Discord wrote
 * whatever they liked there — `DM`, on both campaigns in production — so
 * counting this string would have told two live tables that nobody was running
 * them. What says who narrates is the seat, below.
 */
export const MASTER_CHARACTER_NAME = 'Dungeon Master';

/**
 * How many people run this table. One, and only one, is the answer.
 *
 * The MASTER seat is the whole answer. A DM is a campaign role, not a special
 * player character; transcript attribution resolves that role to the literal
 * "Dungeon Master" separately.
 *
 * None means every voice in the transcript is a player and nobody is the one
 * describing the room. Two means two people are narrating one table, which is
 * either a promotion nobody undid or two DMs who should be two campaigns.
 * `$listen` refuses in both cases and the campaign's setup calls itself unready
 * in both cases — one function, two callers, because two copies of a rule this
 * shape is how a page comes to say «done» about a table the bot then refuses.
 */
export function countNarrators(campaignId: number): number {
    return campaignMemberRepository.list(campaignId)
        .filter((member) => member.role === 'MASTER')
        .length;
}

/** The stable transcript identity of a voice in one campaign. */
export function campaignSpeakerName(campaignId: number, userId: string): string | null {
    return campaignSpeaker(campaignId, userId).name;
}

/** Who a person speaks as in a campaign: the name, and the sheet behind it when there is one. */
export function campaignSpeaker(campaignId: number, userId: string): { name: string | null; characterId: number | null } {
    if (campaignMemberRepository.getRole(campaignId, userId) === 'MASTER') {
        return { name: MASTER_CHARACTER_NAME, characterId: null };
    }
    const profile = characterRepository.getUserProfile(userId, campaignId) as { character_name: string | null; id?: number };
    return { name: profile.character_name, characterId: profile.id ?? null };
}

/**
 * Whether a campaign has the three things `$listen` waits for.
 *
 * The year, somewhere the party is, and a party name of the table's own. The
 * command has always checked them; the setup page needs the same answer, and
 * asking it twice in two places is how a page comes to say «done» about a
 * campaign the bot then refuses to record. One function, two callers.
 *
 * The party name is in here because it is the one that surprises: a campaign
 * created without one carries `Heros Party`, which is a placeholder wearing the
 * shape of an answer.
 *
 * Takes the campaign row rather than an id: both callers are holding one
 * already, and re-reading it would make this depend on the campaign being in the
 * database at the moment of the question rather than on what it says.
 */
export function isWorldConfigured(campaign: Campaign): boolean {
    if (campaign.current_year === undefined || campaign.current_year === null) return false;
    if (!campaign.current_macro_location && !campaign.current_micro_location) return false;

    const party = factionRepository.getPartyFaction(campaign.id);
    return !!party && party.name !== UNNAMED_PARTY;
}
