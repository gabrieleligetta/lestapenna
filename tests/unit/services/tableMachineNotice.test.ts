/**
 * What the table is told when its own computer is the thing that stopped the
 * session, and how long the session waits for it.
 *
 * Measured on a real run before this existed: the guild got «Error generating
 * the summary: No context measurement for "qwen3.6-moe:q4_K_XL" on
 * http://127.0.0.1:11434 … Run the ladder: npm run ai:probe-context» — an
 * operator's instruction, in English, naming a node that was not theirs.
 */

const send = jest.fn().mockResolvedValue(undefined);
const resolveGuildNotificationChannel = jest.fn();
jest.mock('../../../src/services/notificationChannel', () => ({
    resolveGuildNotificationChannel: (...args: unknown[]) => resolveGuildNotificationChannel(...args),
}));

const openIncidents = jest.fn().mockReturnValue([]);
const markDiscordNotified = jest.fn();
jest.mock('../../../src/services/resourceProtection', () => {
    const actual = jest.requireActual('../../../src/services/resourceProtection');
    return {
        ...actual,
        resourceProtection: {
            ...actual.resourceProtection,
            openIncidents: (...args: unknown[]) => openIncidents(...args),
            markDiscordNotified: (...args: unknown[]) => markDiscordNotified(...args),
            onIncident: jest.fn().mockReturnValue(() => undefined),
            onChangeSettled: jest.fn().mockReturnValue(() => undefined),
            dueDiscordReminders: jest.fn().mockReturnValue([]),
        },
    };
});

const getGuildConfig = jest.fn().mockReturnValue(undefined);
const getActiveCampaign = jest.fn().mockReturnValue(undefined);
jest.mock('../../../src/db', () => ({
    getGuildConfig: (...args: unknown[]) => getGuildConfig(...args),
    getActiveCampaign: (...args: unknown[]) => getActiveCampaign(...args),
    getCampaignById: jest.fn().mockReturnValue(undefined),
}));

import { notifyIncident } from '../../../src/services/resourceIncidentNotifier';

const incident = (reason: string) => ({
    id: 7, guildId: 'guild-1', resource: 'ai:ollama' as const, reason,
    detail: 'http://table.local:3001', status: 'open' as const,
    openedBy: null, lastDiscordAt: null,
} as never);

const client = {
    guilds: { cache: new Map([['guild-1', { fetchOwner: () => Promise.reject(new Error('no owner')) }]]) },
    users: { fetch: jest.fn().mockRejectedValue(new Error('no dm')) },
} as never;

beforeEach(() => {
    jest.clearAllMocks();
    getGuildConfig.mockReturnValue(undefined);
    getActiveCampaign.mockReturnValue(undefined);
    resolveGuildNotificationChannel.mockResolvedValue({ send });
});

describe('what a table is told when its computer is off', () => {
    it('asks somebody to switch it on, instead of asking an administrator for help', async () => {
        await notifyIncident(client, incident('MACHINE_OFFLINE_NO_WOL'), 'opened');

        const said = send.mock.calls[0][0].content as string;
        expect(said).toMatch(/computer is not answering/i);
        expect(said).toMatch(/Turn it on/i);
        // The two things the old message did wrong: an administrator's errand,
        // and a shell command handed to a group of players.
        expect(said).not.toMatch(/administrator/i);
        expect(said).not.toMatch(/npm run/);
    });

    it('says it tried, when the wake-up is configured but did not work', async () => {
        await notifyIncident(client, incident('MACHINE_WAKE_FAILED'), 'opened');

        expect(send.mock.calls[0][0].content).toMatch(/I tried to switch the table's computer on/i);
    });

    /**
     * The machine was the only failure with words of its own; everything else
     * shared one sentence about «a degraded system requiring an administrator».
     * Credit that ran out is not a key that was refused — one is a payment, the
     * other a settings page — and a table told the generic line had to guess
     * which.
     */
    it('names the credit, not a generic degradation, when the account is empty', async () => {
        await notifyIncident(client, incident('QUOTA_EXHAUSTED'), 'opened');

        const said = send.mock.calls[0][0].content as string;
        expect(said).toMatch(/credit/i);
        expect(said).toMatch(/ollama/i);
        expect(said).not.toMatch(/refused the key/i);
    });

    it('names the key, not the credit, when the provider rejects it', async () => {
        await notifyIncident(client, incident('AUTH_FAILED'), 'opened');

        const said = send.mock.calls[0][0].content as string;
        expect(said).toMatch(/refused the key/i);
        expect(said).not.toMatch(/credit/i);
    });

    it('falls back to the general wording for a reason it has no words for', async () => {
        await notifyIncident(client, incident('UNREACHABLE_REPEATED'), 'opened');

        expect(send.mock.calls[0][0].content).toMatch(/needs someone to look at it/i);
    });

    it('speaks in the campaign\'s own channel, not only in the command one', async () => {
        // Measured on a real run: without the campaign the resolver skipped the
        // recap channel the table was watching and left the warning in a room
        // nobody had open.
        getActiveCampaign.mockReturnValue({ id: 42 });

        await notifyIncident(client, incident('MACHINE_OFFLINE_NO_WOL'), 'opened');

        expect(resolveGuildNotificationChannel).toHaveBeenCalledWith(client, { guildId: 'guild-1', campaignId: 42 });
    });
});
