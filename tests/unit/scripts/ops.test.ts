/**
 * The guard that stands between an operator and an irreversible run.
 *
 * These verbs used to be Discord commands with a confirmation button. A script
 * has no button: what remains is having to type `--apply`, so that is the thing
 * worth pinning.
 */

jest.mock('../../../src/services/dataErasure', () => ({
    eraseGuildData: jest.fn().mockResolvedValue({ ok: true }),
    eraseCampaignData: jest.fn().mockResolvedValue({ ok: true }),
}));

import { VERBS, parseArgs } from '../../../src/scripts/ops';
import { eraseCampaignData, eraseGuildData } from '../../../src/services/dataErasure';
import { db } from '../../../src/db';

describe('operator verbs', () => {
    beforeEach(() => jest.clearAllMocks());

    it('does not erase a server without --apply', async () => {
        await VERBS['erase-server'](parseArgs(['erase-server', '--guild', 'guild-1']));
        expect(eraseGuildData).not.toHaveBeenCalled();
    });

    it('erases the server when it is asked for on purpose', async () => {
        await VERBS['erase-server'](parseArgs(['erase-server', '--guild', 'guild-1', '--apply']));
        expect(eraseGuildData).toHaveBeenCalledWith('guild-1');
    });

    it('refuses to work on a campaign that does not exist, apply or not', async () => {
        await expect(VERBS['delete-campaign'](parseArgs(['delete-campaign', '--campaign', '999', '--apply'])))
            .rejects.toThrow('999');
        expect(eraseCampaignData).not.toHaveBeenCalled();
    });

    it('deletes the campaign it was given, once told to', async () => {
        db.prepare("INSERT INTO campaigns (id, guild_id, name) VALUES (77, 'guild-1', 'Ashes')").run();
        await VERBS['delete-campaign'](parseArgs(['delete-campaign', '--campaign', '77', '--apply']));
        expect(eraseCampaignData).toHaveBeenCalledWith(77);
    });

    it('needs to be told which server to erase', async () => {
        await expect(VERBS['erase-server'](parseArgs(['erase-server']))).rejects.toThrow('--guild');
    });
});
