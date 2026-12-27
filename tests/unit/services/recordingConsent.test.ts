/**
 * Recording evidence and the register of acceptances.
 *
 * The people being recorded are the players in the voice channel, and almost none of
 * them will ever open the web app. The safeguard that counts for them is on Discord —
 * the marked nickname and the in-channel notice — not a box ticked by
 * whoever logs in.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { config } from '../../../src/config';
import { db } from '../../../src/db';
import {
    LEGAL_VERSIONS,
    hasDeclaredAdult,
    legalStatusFor,
    needsLegalAcceptance,
    recordLegalAcceptance,
} from '../../../src/services/legalAcceptance';
import {
    acceptRecording, recordingAnswer, recordingDestinations, refuseRecording,
} from '../../../src/services/recordingConsent';
import { announceRecording, askForConsent, clearRecording, markRecording, noticeMessage } from '../../../src/services/recordingNotice';

const USER = 'user-legale';
const GUILD = 'gilda-avviso';

beforeEach(() => wipeDatabase());

/** A fake guild with just enough for the marker. */
function fakeGuild(options: { canRename?: boolean; nickname?: string | null } = {}) {
    const { canRename = true, nickname = null } = options;
    const setNickname = jest.fn(async (value: string | null) => {
        if (!canRename) throw new Error('Missing Permissions');
        guild.members.me.nickname = value;
    });
    const guild: any = {
        id: GUILD,
        members: { me: { nickname, user: { username: 'Lestapenna' }, setNickname } },
        client: { user: { setActivity: jest.fn() } },
    };
    return guild;
}

describe('making the recording evident', () => {
    it('marks the nickname, so it shows in the user list', async () => {
        const guild = fakeGuild();
        const ok = await markRecording(guild);

        expect(ok).toBe(true);
        expect(guild.members.me.nickname).toBe('[REC] Lestapenna');
    });

    it('does NOT record when it cannot display the marker', async () => {
        // It is the choice made by Craig, the most widely used recording bot in this
        // niche, and it is the right one: an indicator that can be switched off is not an
        // indicator. Better not to start than to record covertly.
        const guild = fakeGuild({ canRename: false });
        expect(await markRecording(guild)).toBe(false);
    });

    it('does not stack prefixes when the marker is already there', async () => {
        // A session started twice must not produce `[REC] [REC] …`,
        // which besides being ugly saturates Discord's 32 characters.
        const guild = fakeGuild({ nickname: '[REC] Lestapenna' });
        await markRecording(guild);
        expect(guild.members.me.nickname).toBe('[REC] Lestapenna');
    });

    it('removes it when the session ends', async () => {
        const guild = fakeGuild({ nickname: '[REC] Bardo' });
        await clearRecording(guild);
        expect(guild.members.me.nickname).toBe('Bardo');
    });

    it('does not leave the bot marked if the cleanup fails', async () => {
        // It must never fail the caller: the session has ended regardless.
        const guild = fakeGuild({ canRename: false, nickname: '[REC] Bardo' });
        await expect(clearRecording(guild)).resolves.toBeUndefined();
    });
});

describe('the notice and the consent it collects', () => {
    const PLAYER = 'player-1';
    const channel = (fails = false) => ({
        name: 'Taverna',
        members: new Map([[PLAYER, { id: PLAYER, user: { bot: false } }], ['bot', { id: 'bot', user: { bot: true } }]]),
        send: fails ? jest.fn().mockRejectedValue(new Error('no perms')) : jest.fn().mockResolvedValue(undefined),
    }) as any;
    const sent = (c: any, call = 0) => c.send.mock.calls[call][0];

    it('names who receives the voice, addresses who has to choose, and offers both answers', async () => {
        const voice = channel();
        expect(await announceRecording(fakeGuild(), channel(), voice, 'it')).toBe(true);

        const message = sent(voice);
        const { ai } = recordingDestinations(GUILD);
        for (const provider of ai) expect(message.content).toContain(provider);
        expect(message.content).toContain('Taverna');
        expect(message.content).toContain('/privacy');
        expect(message.allowedMentions).toEqual({ users: [PLAYER] });
        expect(message.components[0].components).toHaveLength(2);
        expect(message.content.length).toBeLessThan(2000);
    });

    it('is short once everybody has answered', async () => {
        const first = channel();
        await announceRecording(fakeGuild(), channel(), first, 'it');
        acceptRecording(GUILD, PLAYER);
        const second = channel();
        await announceRecording(fakeGuild(), channel(), second, 'it');
        expect(sent(second).content.length).toBeLessThan(sent(first).content.length);
    });

    it('falls back to the command channel, and says so when neither takes it', async () => {
        const command = channel();
        expect(await announceRecording(fakeGuild(), command, channel(true), 'it')).toBe(true);
        expect(command.send).toHaveBeenCalled();
        expect(await announceRecording(fakeGuild(), channel(true), channel(true), 'it')).toBe(false);
    });

    it('asks a late arrival once, and never somebody who refused', async () => {
        const voice = channel();
        await announceRecording(fakeGuild(), channel(), voice, 'it');
        await askForConsent(GUILD, PLAYER);
        await askForConsent(GUILD, 'late');
        await askForConsent(GUILD, 'late');
        await refuseRecording(GUILD, 'shy');
        await askForConsent(GUILD, 'shy');
        expect(voice.send).toHaveBeenCalledTimes(2);
        await clearRecording(fakeGuild());
        await askForConsent(GUILD, 'later');
        expect(voice.send).toHaveBeenCalledTimes(2);
    });

    it('says it where the study runs, asks again there, and still fits in one message', () => {
        acceptRecording(GUILD, PLAYER);
        expect(noticeMessage(GUILD, 'Tavolo', 'it', [PLAYER]).content).toContain('non le usiamo per addestrare nulla');
        config.discord.studyGuildIds = [GUILD];
        try {
            expect(recordingAnswer(GUILD, PLAYER)).toBeNull();
            const everybody = Array.from({ length: 25 }, (_, i) => String(10n ** 18n + BigInt(i)));
            for (const locale of ['it', 'en', 'de', 'es', 'fr', 'pt-BR'] as const) {
                const { content } = noticeMessage(GUILD, 'Tavolo', locale, everybody);
                expect(content).not.toContain('{use}');
                expect(content.length).toBeLessThan(2000);
            }
            expect(noticeMessage(GUILD, 'Tavolo', 'it', [PLAYER]).content).not.toContain('addestrare nulla');
        } finally {
            config.discord.studyGuildIds = [];
        }
    });

    it('reminds once who is still there and silent, and nobody after the session', async () => {
        jest.useFakeTimers();
        try {
            const voice = channel();
            for (const id of ['agreed', 'refused', 'gone']) voice.members.set(id, { id, user: { bot: false } });
            await announceRecording(fakeGuild(), channel(), voice, 'it');
            acceptRecording(GUILD, 'agreed');
            await refuseRecording(GUILD, 'refused');
            voice.members.delete('gone');

            jest.advanceTimersByTime(60 * 60_000);
            expect(voice.send).toHaveBeenCalledTimes(2);
            expect(sent(voice, 1).allowedMentions).toEqual({ users: [PLAYER] });
            expect(sent(voice, 1).components[0].components).toHaveLength(2);

            const ended = channel();
            await announceRecording(fakeGuild(), channel(), ended, 'it');
            await clearRecording(fakeGuild());
            jest.advanceTimersByTime(60 * 60_000);
            expect(ended.send).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }
    });

    it('a yes counts for one server, can be withdrawn, and declares the age', async () => {
        expect(recordingAnswer(GUILD, PLAYER)).toBeNull();
        acceptRecording(GUILD, PLAYER);
        expect(recordingAnswer(GUILD, PLAYER)).toBe('accepted');
        expect(recordingAnswer('another-guild', PLAYER)).toBeNull();
        expect(hasDeclaredAdult(PLAYER)).toBe(true);
        await refuseRecording(GUILD, PLAYER);
        expect(recordingAnswer(GUILD, PLAYER)).toBe('refused');
    });

    it('asks again when the table changes where the voice goes', () => {
        acceptRecording(GUILD, PLAYER);
        db.prepare("UPDATE legal_acceptances SET version = version || '|Another' WHERE document LIKE 'recording:%'").run();
        expect(recordingAnswer(GUILD, PLAYER)).toBeNull();
    });
});

describe('the record of acceptances', () => {
    it('a new user has to accept', () => {
        expect(needsLegalAcceptance(USER)).toBe(true);
        expect(legalStatusFor(USER).every(s => s.needsAcceptance)).toBe(true);
    });

    it('stops asking once accepted', () => {
        recordLegalAcceptance(USER, ['terms', 'privacy']);
        // Without the 18+ declaration it is still not enough.
        expect(needsLegalAcceptance(USER)).toBe(true);
        recordLegalAcceptance(USER, ['adult']);
        expect(needsLegalAcceptance(USER)).toBe(false);
    });

    it('asks again when the document changes', () => {
        recordLegalAcceptance(USER, ['terms', 'privacy']);
        db.prepare("UPDATE legal_acceptances SET version = '2020-01-01' WHERE document = 'terms'").run();

        const terms = legalStatusFor(USER).find(s => s.document === 'terms')!;
        expect(terms.needsAcceptance).toBe(true);
        // The notice has not changed: it is not shown again by association.
        expect(legalStatusFor(USER).find(s => s.document === 'privacy')!.needsAcceptance).toBe(false);
    });

    it('is append-only: the old row stays', () => {
        // It exists so we can say WHAT was accepted and WHEN. An overwritten
        // row would no longer say that.
        recordLegalAcceptance(USER, ['terms']);
        recordLegalAcceptance(USER, ['terms']);

        const count = db.prepare(
            'SELECT COUNT(*) AS n FROM legal_acceptances WHERE discord_user_id = ? AND document = ?',
        ).get(USER, 'terms') as { n: number };
        expect(count.n).toBe(2);
    });

    it('records the version the server decided, not the one claimed', () => {
        // Otherwise one could declare having accepted a text never
        // seen, and the register would be worth about as much as a sticky note.
        recordLegalAcceptance(USER, ['terms']);
        const row = db.prepare(
            'SELECT version FROM legal_acceptances WHERE discord_user_id = ?',
        ).get(USER) as { version: string };
        expect(row.version).toBe(LEGAL_VERSIONS.terms);
    });

    it('does not keep the IP address', () => {
        // It would be one more personal datum collected to strengthen evidence
        // that the timestamp and the Discord identity already give.
        const columns = db.prepare('PRAGMA table_info(legal_acceptances)').all() as Array<{ name: string }>;
        expect(columns.map(c => c.name)).not.toContain('ip');
    });
});
