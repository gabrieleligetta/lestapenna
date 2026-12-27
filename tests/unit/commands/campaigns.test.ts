import { selectCampaignCommand } from '../../../src/commands/campaigns/select';
import type { CommandContext } from '../../../src/commands/types';
import { getCampaigns, setActiveCampaign } from '../../../src/db';
import { startInteractiveCampaignSelect } from '../../../src/commands/campaigns/interactiveUpdate';

jest.mock('../../../src/db', () => ({
    getCampaigns: jest.fn(),
    setActiveCampaign: jest.fn(),
}));
jest.mock('../../../src/commands/campaigns/interactiveUpdate', () => ({
    startInteractiveCampaignSelect: jest.fn(),
}));

describe('selectcampaign', () => {
    const reply = jest.fn();
    const context = (args: string[]): CommandContext => ({
        locale: 'it',
        commandName: 'selectcampaign',
        message: { reply } as never,
        args,
        guildId: 'guild-1',
        activeCampaign: null,
        client: {} as never,
    });

    beforeEach(() => jest.clearAllMocks());

    it('selects a campaign by name or id', async () => {
        (getCampaigns as jest.Mock).mockReturnValue([{ id: 1, name: 'Test' }]);

        await selectCampaignCommand.execute(context(['Test']));

        expect(setActiveCampaign).toHaveBeenCalledWith('guild-1', 1);
        expect(reply).toHaveBeenCalledWith(expect.stringContaining('Test'));
    });

    it('keeps the interactive selector when no argument is supplied', async () => {
        const ctx = context([]);

        await selectCampaignCommand.execute(ctx);

        expect(startInteractiveCampaignSelect).toHaveBeenCalledWith(ctx);
    });
});
