/**
 * The channel that names a campaign, and the one that names none.
 *
 * Two tables on one server can give each their own channel, and then a command
 * typed there acts on that campaign whatever the guild's flag says. Share a
 * channel — the ordinary case, one group of friends playing two campaigns in the
 * same room — and it identifies neither, so the active campaign decides, exactly
 * as it always has.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { setGuildConfig } from '../../../src/db';
import { recapChannelFor } from '../../../src/publisher/discord';

const GUILD = 'gilda-due-tavoli';

function makeCampaign(name: string): number {
    return campaignRepository.createCampaign(GUILD, name);
}

describe('the campaign a channel speaks for', () => {
    beforeEach(() => wipeDatabase());

    it('is the one bound to it', () => {
        const trono = makeCampaign('Il Trono');
        makeCampaign('La Corona');
        campaignRepository.setCampaignChannel(trono, 'cmd', 'canale-a');

        expect(campaignRepository.getCampaignByChannel(GUILD, 'canale-a')?.id).toBe(trono);
    });

    it('is nobody when nobody claimed the channel', () => {
        makeCampaign('Il Trono');

        expect(campaignRepository.getCampaignByChannel(GUILD, 'canale-a')).toBeNull();
    });

    it('is nobody when two campaigns share it', () => {
        // Not «the first that matches»: a shared channel identifies neither, and
        // the caller has to fall back to the active campaign — which is the only
        // thing that can tell two tables apart when they sit in the same room.
        const trono = makeCampaign('Il Trono');
        const corona = makeCampaign('La Corona');
        campaignRepository.setCampaignChannel(trono, 'cmd', 'canale-comune');
        campaignRepository.setCampaignChannel(corona, 'cmd', 'canale-comune');

        expect(campaignRepository.getCampaignByChannel(GUILD, 'canale-comune')).toBeNull();
    });

    it('keeps the two kinds apart on the same channel', () => {
        // Commands and recaps in one channel is a normal thing to want.
        const trono = makeCampaign('Il Trono');
        campaignRepository.setCampaignChannel(trono, 'cmd', 'canale-unico');
        campaignRepository.setCampaignChannel(trono, 'summary', 'canale-unico');

        expect(campaignRepository.getCampaignByChannel(GUILD, 'canale-unico', 'cmd')?.id).toBe(trono);
        expect(campaignRepository.getCampaignByChannel(GUILD, 'canale-unico', 'summary')?.id).toBe(trono);
    });

    it('does not reach into another server', () => {
        const trono = makeCampaign('Il Trono');
        campaignRepository.setCampaignChannel(trono, 'cmd', 'canale-a');

        expect(campaignRepository.getCampaignByChannel('altra-gilda', 'canale-a')).toBeNull();
    });
});

describe('where a recap goes', () => {
    beforeEach(() => wipeDatabase());

    it('to the campaign\'s channel when it has one', () => {
        const trono = makeCampaign('Il Trono');
        campaignRepository.setCampaignChannel(trono, 'summary', 'cronache-del-trono');
        setGuildConfig(GUILD, 'summary_channel_id', 'cronache-del-server');

        expect(recapChannelFor(trono, GUILD)).toBe('cronache-del-trono');
    });

    it('to the server\'s when the campaign has none', () => {
        const trono = makeCampaign('Il Trono');
        setGuildConfig(GUILD, 'summary_channel_id', 'cronache-del-server');

        expect(recapChannelFor(trono, GUILD)).toBe('cronache-del-server');
    });

    it('nowhere when neither has one: the caller falls back to its own channel', () => {
        const trono = makeCampaign('Il Trono');

        expect(recapChannelFor(trono, GUILD)).toBeNull();
    });
});
