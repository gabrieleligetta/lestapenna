/**
 * Who a session belongs to.
 *
 * `$download`, `$ingest`, `$reset` and `$reprocess` all take a session id
 * straight from the user's arguments and act on it. The id then becomes a bucket
 * key and a signed link valid for 24 hours — and nothing ever checked that the
 * session was this server's. The ids are UUIDs, so they cannot be brute-forced,
 * but they appear in published recaps, in `$listsessions` and in the logs: «hard
 * to guess» is not an authorisation check.
 *
 * The second half is the character filter: the id is concatenated into
 * `recordings/<id>/…`, so a `../` would walk out of the prefix.
 */

const mockGetSessionGuildId = jest.fn<string | undefined, [string]>();
const mockBelongsToCampaign = jest.fn<boolean, [string, number]>();
const mockGetSessionCampaignId = jest.fn<number | undefined, [string]>();
const mockGetCampaignById = jest.fn();
const mockCanWriteCampaign = jest.fn();
const mockIsGuildOperator = jest.fn();
jest.mock('../../../src/db', () => ({
    sessionRepository: {
        getSessionGuildId: (id: string) => mockGetSessionGuildId(id),
        belongsToCampaign: (id: string, campaignId: number) => mockBelongsToCampaign(id, campaignId),
        getSessionCampaignId: (id: string) => mockGetSessionCampaignId(id),
    },
    getCampaignById: (...args: unknown[]) => mockGetCampaignById(...args),
}));
jest.mock('../../../src/services/campaignAccess', () => ({
    canWriteCampaign: (...args: unknown[]) => mockCanWriteCampaign(...args),
}));
jest.mock('../../../src/utils/permissions', () => ({
    isGuildOperator: (...args: unknown[]) => mockIsGuildOperator(...args),
}));

import { assertSessionInActiveCampaign, assertSessionInGuild, assertSessionWrite } from '../../../src/commands/utils/sessionScope';
import { CommandContext } from '../../../src/commands/types';

const OUR_GUILD = 'guild-of-this-table';
const SOMEONE_ELSES_GUILD = 'guild-of-another-table';
const VALID_ID = 'efaebb05-af05-4c02-a346-bebe0375eeaa';

describe('assertSessionInGuild', () => {
    let ctx: CommandContext;
    let replyMock: jest.Mock;

    beforeEach(() => {
        mockGetSessionGuildId.mockReset();
        mockBelongsToCampaign.mockReset();
        replyMock = jest.fn();
        ctx = {
            locale: 'en' as const,
            commandName: 'reset',
            message: { reply: replyMock } as never,
            args: [],
            guildId: OUR_GUILD,
            activeCampaign: null,
            client: {} as never,
        };
    });

    it('accepts a session belonging to this guild', async () => {
        mockGetSessionGuildId.mockReturnValue(OUR_GUILD);
        await expect(assertSessionInGuild(ctx, VALID_ID)).resolves.toBe(true);
        expect(replyMock).not.toHaveBeenCalled();
    });

    it('refuses a session belonging to another guild', async () => {
        mockGetSessionGuildId.mockReturnValue(SOMEONE_ELSES_GUILD);
        await expect(assertSessionInGuild(ctx, VALID_ID)).resolves.toBe(false);
        expect(replyMock).toHaveBeenCalledTimes(1);
    });

    it('refuses a session that does not exist', async () => {
        mockGetSessionGuildId.mockReturnValue(undefined);
        await expect(assertSessionInGuild(ctx, VALID_ID)).resolves.toBe(false);
    });

    it('answers identically for a foreign session and a missing one', async () => {
        // Telling them apart would let whoever tries an id learn whether that
        // session exists on some other server.
        mockGetSessionGuildId.mockReturnValue(SOMEONE_ELSES_GUILD);
        await assertSessionInGuild(ctx, VALID_ID);
        const foreign = JSON.stringify(replyMock.mock.calls[0][0]);

        replyMock.mockClear();
        mockGetSessionGuildId.mockReturnValue(undefined);
        await assertSessionInGuild(ctx, VALID_ID);
        const missing = JSON.stringify(replyMock.mock.calls[0][0]);

        expect(foreign).toBe(missing);
    });

    it.each([
        ['../../etc/passwd', 'path traversal'],
        ['abc/def', 'a slash'],
        ['a b', 'a space'],
        ['', 'empty'],
        ['x'.repeat(129), 'over the length limit'],
    ])('refuses a malformed id: %s (%s)', async (id) => {
        await expect(assertSessionInGuild(ctx, id)).resolves.toBe(false);
        // It must not even reach the database: the shape is wrong already.
        expect(mockGetSessionGuildId).not.toHaveBeenCalled();
    });

    it.each([
        [VALID_ID, 'uuid'],
        ['test-direct-1a2b3c4d', 'debug session'],
        ['recovered-9f8e7d6c', 'recovered session'],
    ])('accepts the id formats actually in use: %s (%s)', async (id) => {
        mockGetSessionGuildId.mockReturnValue(OUR_GUILD);
        await expect(assertSessionInGuild(ctx, id)).resolves.toBe(true);
    });
});

describe('assertSessionInActiveCampaign', () => {
    const campaign = { id: 42, name: 'Current table' } as never;

    function context(): { ctx: CommandContext; reply: jest.Mock } {
        const reply = jest.fn();
        return {
            reply,
            ctx: {
                locale: 'en' as const,
                commandName: 'reset',
                message: { reply } as never,
                args: [],
                guildId: OUR_GUILD,
                activeCampaign: campaign,
                client: {} as never,
            },
        };
    }

    beforeEach(() => {
        mockGetSessionGuildId.mockReset();
        mockBelongsToCampaign.mockReset();
    });

    it('accepts only a session in the active campaign', async () => {
        const { ctx, reply } = context();
        mockGetSessionGuildId.mockReturnValue(OUR_GUILD);
        mockBelongsToCampaign.mockReturnValue(true);

        await expect(assertSessionInActiveCampaign(ctx, VALID_ID)).resolves.toBe(true);
        expect(mockBelongsToCampaign).toHaveBeenCalledWith(VALID_ID, 42);
        expect(reply).not.toHaveBeenCalled();
    });

    it('refuses another campaign without disclosing it exists', async () => {
        const { ctx, reply } = context();
        mockGetSessionGuildId.mockReturnValue(OUR_GUILD);
        mockBelongsToCampaign.mockReturnValue(false);

        await expect(assertSessionInActiveCampaign(ctx, VALID_ID)).resolves.toBe(false);
        expect(reply).toHaveBeenCalledTimes(1);
    });
});

describe('assertSessionWrite', () => {
    function context(): { ctx: CommandContext; reply: jest.Mock } {
        const reply = jest.fn();
        return {
            reply,
            ctx: {
                locale: 'en' as const,
                commandName: 'stop',
                message: {
                    author: { id: 'player-1' },
                    member: {},
                    reply,
                } as never,
                args: [],
                guildId: OUR_GUILD,
                // Deliberately another campaign: ownership must come from the
                // session, not from whichever campaign is currently selected.
                activeCampaign: { id: 99, name: 'Another table' } as never,
                client: {} as never,
            },
        };
    }

    beforeEach(() => {
        jest.clearAllMocks();
        mockGetSessionGuildId.mockReturnValue(OUR_GUILD);
        mockGetSessionCampaignId.mockReturnValue(42);
        mockGetCampaignById.mockReturnValue({ id: 42, name: 'Session table' });
        mockIsGuildOperator.mockReturnValue(false);
    });

    it('authorizes against the campaign that owns the session', async () => {
        const { ctx, reply } = context();
        mockCanWriteCampaign.mockReturnValue(true);

        await expect(assertSessionWrite(ctx, VALID_ID)).resolves.toBe(true);

        expect(mockCanWriteCampaign).toHaveBeenCalledWith(42, 'player-1', { guildCanManage: false });
        expect(reply).not.toHaveBeenCalled();
    });

    it('refuses a non-member even when another campaign is active', async () => {
        const { ctx, reply } = context();
        mockCanWriteCampaign.mockReturnValue(false);

        await expect(assertSessionWrite(ctx, VALID_ID)).resolves.toBe(false);

        expect(reply).toHaveBeenCalledTimes(1);
    });

    it('keeps the guild operator safety override', async () => {
        const { ctx } = context();
        mockIsGuildOperator.mockReturnValue(true);
        mockCanWriteCampaign.mockReturnValue(false);

        await expect(assertSessionWrite(ctx, VALID_ID)).resolves.toBe(true);
    });
});
