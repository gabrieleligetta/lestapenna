/**
 * The four steps of the setup, answered in one place.
 *
 * The welcome message lists four, the setup page shows four, and the gate that
 * keeps a server's pages shut used to count two of them. So a table that had
 * pasted a key and connected a bucket found the whole site open while its own
 * setup page still said «da fare» twice — the app disagreeing with itself about
 * whether it was ready.
 *
 * They are not decorations. Each one is something `$listen` or the bot needs:
 * the channels are where commands are taken and recaps published, the key and
 * the bucket are what does the work and where it lands, a campaign has to be
 * one the Bard would record into, and a voice with no name is not recorded at
 * all — so a table with no characters records nobody.
 */

import { checkAiReadiness } from '../bard/ai/readiness';
import { campaignRepository } from '../db/repositories/CampaignRepository';
import { characterRepository } from '../db/repositories/CharacterRepository';
import { configRepository } from '../db/repositories/ConfigRepository';
import { countNarrators, isWorldConfigured, MIN_TABLE_PEOPLE } from './worldReadiness';
import type { Campaign } from '../db/types';
import { tenantAiSettingsRepository } from '../db/repositories/TenantAiSettingsRepository';
import type { TenantAiSettings } from '../bard/ai/resolver';
import { embeddingProfile } from '../bard/ai/embeddingCatalog';
import { OBJECT_STORAGE_RESOURCE, providerFromResource, resourceProtection } from './resourceProtection';

export interface SetupProgress {
    /** Command and recap channels, set in Discord and nowhere else. */
    channels: boolean;
    /**
     * A key for every phase this table uses, something that turns speech into
     * text, and the model the campaign's memory is written with.
     *
     * The last one is on this step because it is chosen there, next to the other
     * two models — and it belongs here rather than nowhere because it is fixed at
     * the first indexing: a table that never chooses has it chosen for it by the
     * first session, and changing it afterwards means rewriting the whole
     * archive.
     */
    keys: boolean;
    /** An explicit server default, kept separate so a key incident cannot mask its absence. */
    embedding: boolean;
    /** A bucket of the table's own, with its secret half. */
    storage: boolean;
    /** A campaign the Bard would actually record into: year, place, party name. */
    campaign: boolean;
    /** Everyone expected at the table has a name: a voice with no name is not recorded. */
    characters: boolean;
    /** How many are expected, and how many are there — so a page can say «two of five». */
    charactersExpected: number | null;
    charactersPresent: number;
    /** Whether the server has any campaign at all. Without one there is nothing to open. */
    hasCampaign: boolean;
}

/**
 * Whether this campaign is ready to be played, on its own terms.
 *
 * The last two steps of the setup are a campaign's, not a server's: the world
 * the Bard refuses to record without, the size of the table, everyone who sits
 * at it having a name, and the model its memory is written with. A server can be
 * perfectly configured and still hold a campaign that is not — which is the
 * normal state of a campaign made five minutes ago.
 *
 * Read by the setup page and by the card of the campaign in the deck, so the
 * mark on the card and the steps on the page cannot say different things.
 */
export function isCampaignReady(campaign: Campaign): boolean {
    if (!isWorldConfigured(campaign)) return false;
    if (!campaign.embedding_model || !campaign.embedding_confirmed_at) return false;

    const expected = campaign.expected_players ?? 0;
    if (expected < MIN_TABLE_PEOPLE) return false;

    // Somebody has to be running it, and only one somebody: `$listen` refuses a
    // table with no narrator and a table with two, so this must not call either
    // of them ready.
    if (countNarrators(campaign.id) !== 1) return false;

    const named = characterRepository.getCampaignCharacters(campaign.id)
        .filter((character) => (character.character_name ?? '').trim() !== '').length;
    return named + countNarrators(campaign.id) >= expected;
}

export function setupProgress(guildId: string): SetupProgress {
    const readiness = checkAiReadiness({ guildId });
    const embeddingChoice = tenantAiSettingsRepository
        .get<TenantAiSettings>('guild', guildId)?.settings?.embedding;
    const embeddingModel = embeddingChoice ? embeddingProfile(embeddingChoice.model) : null;
    const embeddingConfigured = embeddingModel !== null
        && embeddingModel.provider === embeddingChoice?.provider;
    const campaigns = campaignRepository.getCampaigns(guildId);
    // The active one when there is one, else the first: the same campaign the
    // setup page reports on, and the one a recording would go into.
    const campaign = campaigns.find((entry) => entry.is_active === 1) ?? campaigns[0];

    const named = campaign === undefined ? 0 : characterRepository.getCampaignCharacters(campaign.id)
        .filter((character) => (character.character_name ?? '').trim() !== '').length;
    const present = campaign === undefined ? 0 : named + countNarrators(campaign.id);
    const expected = campaign?.expected_players ?? null;

    return {
        channels: configRepository.getGuildConfig(guildId, 'cmd_channel_id') !== null
            && configRepository.getGuildConfig(guildId, 'summary_channel_id') !== null,
        keys: readiness.missing.length === 0 && readiness.canTranscribe && embeddingConfigured,
        embedding: embeddingConfigured,
        storage: readiness.canStore,
        // What `$listen` needs, plus the size of the table. The bot does not care
        // how many people there are — it records whoever it can name — but the
        // step below counts against that number, so a campaign that never
        // declared one leaves it with nothing to count against.
        campaign: campaign !== undefined && isWorldConfigured(campaign)
            && campaign.expected_players !== undefined && campaign.expected_players !== null,
        // Against the declared size of the table when there is one — that is what
        // the number is for. A campaign made before it was asked for has none, and
        // one name is all that can be required of it.
        characters: campaign !== undefined
            && countNarrators(campaign.id) === 1
            && present >= Math.max(expected ?? MIN_TABLE_PEOPLE, MIN_TABLE_PEOPLE),
        charactersExpected: expected,
        charactersPresent: present,
        hasCampaign: campaign !== undefined,
    };
}

/**
 * Whether the server itself is still shut.
 *
 * Only the two steps that are the server's: without channels, a key and a
 * bucket there is nothing here for anybody. The other two belong to a campaign,
 * and a server has more than one — an unfinished campaign is marked on its own
 * card and opens its own setup, rather than locking out the table that is
 * playing another one.
 *
 * Having **no campaign at all** is not a reason to shut the server either. The
 * deck is where a campaign is made, so sending somebody who has none to a page
 * of green ticks would be sending them away from the button they need — and,
 * since the deck itself is behind this gate, straight back to it in a loop.
 */
export function setupIncomplete(progress: SetupProgress, guildId?: string): boolean {
    if (!guildId) return !progress.channels || !progress.keys || !progress.embedding || !progress.storage;
    // An established table that later loses a credential is degraded, not new.
    // Its archive must stay reachable while an administrator repairs the fault.
    const dependencies = [
        ...resourceProtection.openIncidents(guildId),
        ...resourceProtection.activeChanges(guildId),
    ];
    const keysEstablished = progress.keys || dependencies.some(i => providerFromResource(i.resource) !== null);
    const storageEstablished = progress.storage || dependencies.some(i => i.resource === OBJECT_STORAGE_RESOURCE);
    return !progress.channels || !progress.embedding || !keysEstablished || !storageEstablished;
}
