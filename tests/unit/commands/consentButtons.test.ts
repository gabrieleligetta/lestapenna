jest.mock('../../../src/services/recorder', () => ({ hearNowIfPresent: jest.fn() }));

/**
 * «Do not record me» has to hold even when Discord turns the reply down.
 *
 * Seen on a real server (27-12-2026): the acknowledgement failed first, and the refusal
 * after it was never written.
 */
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { handleConsentButton } from '../../../src/commands/consentButtons';
import { config } from '../../../src/config';
import { wipeDatabase } from '../../../src/db/maintenance';
import { acceptRecording, recordingAnswer, refuseRecording } from '../../../src/services/recordingConsent';
import { CONSENT_NO, CONSENT_YES, consentFingerprint } from '../../../src/services/recordingNotice';

const GUILD = 'gilda-pulsanti';
const PERSON = 'persona-1';

const press = (deferReply: () => Promise<unknown>) => handleConsentButton({
    customId: CONSENT_NO, guildId: GUILD, user: { id: PERSON }, locale: 'it',
    deferReply, editReply: async () => undefined,
} as unknown as ButtonInteraction);

beforeEach(() => {
    wipeDatabase();
    acceptRecording(GUILD, PERSON);
});

afterEach(() => { config.discord.ignoreGuildIds = []; });

it('keeps the refusal when Discord rejects the reply', async () => {
    await expect(press(async () => { throw new Error('Unknown interaction'); })).rejects.toThrow('Unknown interaction');
    expect(recordingAnswer(GUILD, PERSON)).toBe('refused');
});

it('leaves a server served by another instance to that instance', async () => {
    config.discord.ignoreGuildIds = [GUILD];
    const deferReply = jest.fn(async () => undefined);
    await press(deferReply);
    expect(deferReply).not.toHaveBeenCalled();
    expect(recordingAnswer(GUILD, PERSON)).toBe('accepted');
});

it('confirms a «yes» in front of the table, by name, and only the first time', async () => {
    await refuseRecording(GUILD, PERSON);
    const reply = jest.fn(async () => undefined);
    const accept = () => handleConsentButton({
        customId: CONSENT_YES + consentFingerprint(GUILD), guildId: GUILD, locale: 'it', member: {}, reply,
        user: { id: PERSON, toString: () => `<@${PERSON}>` },
    } as unknown as ButtonInteraction);

    await accept();
    expect(recordingAnswer(GUILD, PERSON)).toBe('accepted');
    expect(reply).toHaveBeenLastCalledWith(expect.stringContaining(`<@${PERSON}> ✅`));

    await accept();
    expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
});
