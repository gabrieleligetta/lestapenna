import { createHash } from 'crypto';
import {
    ActionRowBuilder, ActivityType, ButtonBuilder, ButtonStyle, Guild, TextChannel, VoiceChannel,
} from 'discord.js';
import { t } from '../i18n';
import type { Locale } from '../i18n';
import { config } from '../config';
import { isStudyGuild } from '../utils/guildAccess';
import { logger } from '../utils/logger';
import { recordingAnswer, recordingConsentVersion, recordingDestinations } from './recordingConsent';

const log = logger('RecordingNotice');

/**
 * Making it obvious that recording is happening.
 *
 * It is the most delicate processing in the whole project: the people being
 * recorded are the players in the voice channel, and almost none of them will
 * ever open the web app or read the terms. A checkbox ticked by whoever logs in
 * does not collect their consent — at most that of a single person.
 *
 * So the notice has to be given **where those people are**, that is on Discord, and
 * in several ways at once because nobody looks at everything:
 *
 *  1. **the bot's nickname** becomes `[REC] …`, visible in the voice channel's
 *     user list for the whole duration;
 *  2. **a message in the channel**, with what is recorded, who receives it and two buttons:
 *     nobody is captured before pressing «yes» (`recordingConsent.ts`);
 *  3. **the bot's status** says that it is recording.
 *
 * ⚠️ **If the nickname cannot be changed, there is no recording.** It is the choice made by
 * Craig, the most widely used recording bot in this niche, and it is the right one: an
 * indicator that can be silenced is not an indicator. The missing permission is
 * `Change Nickname`, and the error message says so. The same goes for the message: if it cannot
 * be delivered, nobody could answer it.
 */

const REC_PREFIX = '[REC] ';
/** Discord truncates nicknames at 32 characters: the prefix has to fit inside that. */
const MAX_NICKNAME = 32;

/**
 * Puts the bot into the «I am recording» state.
 *
 * Returns `false` when it could not: the caller must not proceed.
 */
export async function markRecording(guild: Guild): Promise<boolean> {
    const me = guild.members.me;
    if (!me) return false;

    const base = (me.nickname ?? me.user.username).replace(REC_PREFIX, '');
    const marked = (REC_PREFIX + base).slice(0, MAX_NICKNAME);

    try {
        await me.setNickname(marked, 'Sessione di registrazione avviata');
    } catch (error) {
        log.warn(
            'Impossibile marcare il soprannome: senza indicatore visibile la ' +
            `registrazione non parte. (${(error as Error).message})`,
            { guildId: guild.id },
        );
        return false;
    }

    try {
        // No channel name: the status is shown on every server the bot is in.
        guild.client.user?.setActivity('🔴 REC', { type: ActivityType.Custom });
    } catch {
        // The status is a reinforcement, not the main indicator: if it fails we
        // carry on anyway, the nickname is there.
    }
    return true;
}

/** Puts the bot back as it was. It never fails the caller. */
export async function clearRecording(guild: Guild): Promise<void> {
    openNotices.delete(guild.id);
    const me = guild.members.me;
    if (!me) return;

    try {
        const stripped = (me.nickname ?? '').replace(REC_PREFIX, '').trim();
        await me.setNickname(stripped || null, 'Sessione di registrazione terminata');
    } catch (error) {
        log.warn(`Impossibile ripulire il soprannome: ${(error as Error).message}`, { guildId: guild.id });
    }
    try {
        guild.client.user?.setActivity();
    } catch { /* nothing to do */ }
}

/** What a running session needs in order to ask the people who arrive later. */
interface OpenNotice {
    channel: Pick<TextChannel, 'send'>;
    voiceChannel: Pick<VoiceChannel, 'name' | 'members'>;
    locale: Locale;
    /** Person and version already asked, so a talkative one is not asked at every sentence. */
    asked: Set<string>;
}

const openNotices = new Map<string, OpenNotice>();

/** Long enough for a table to settle, early enough for little to be lost. */
const REMINDER_MS = 5 * 60_000;

/** Discord refuses a message over 2000 characters: whoever is left out is asked on their own. */
const MAX_MENTIONS = 25;

export const CONSENT_YES = 'recording:yes:';
export const CONSENT_NO = 'recording:no';

/** Carried by the «yes» button, so an old message cannot consent to today's providers. */
export function consentFingerprint(guildId: string): string {
    return createHash('sha256').update(recordingConsentVersion(guildId)).digest('hex').slice(0, 16);
}

/**
 * The notice, with its buttons.
 *
 * In full while somebody it addresses still has to choose, in short form otherwise: repeated
 * whole at every session it becomes noise nobody reads.
 */
export function noticeMessage(
    guildId: string,
    voiceChannelName: string,
    locale: Locale,
    pending: string[],
    isReminder = false,
) {
    const { ai, storage } = recordingDestinations(guildId);
    const isFull = pending.length > 0 && !isReminder;
    const text = t(locale, isFull ? 'recording.noticeFull' : 'recording.noticeShort', {
        channel: voiceChannelName,
        ai: ai.length > 0 ? ai.join(', ') : t(locale, 'recording.ownComputer'),
        storage,
        use: t(locale, isStudyGuild(guildId) ? 'recording.useStudy' : 'recording.useNone'),
        // The instance's own policy, not the maintainer's: this message
        // collects the consent of the people in the voice channel, and
        // sending them to a document describing somebody else's processing
        // is exactly how you collect it badly.
        //
        // The angle brackets live here and not in the translations: they
        // suppress Discord's link preview (a big card in the middle of a
        // legal notice makes it look like an ad), and that is a rendering
        // choice, not something every language must remember to write.
        url: `<${config.discordOAuth.publicBaseUrl}/privacy>`,
    });
    const people = pending.map(id => `<@${id}>`).join(' ');
    return {
        content: people
            ? `${text}\n\n${t(locale, isReminder ? 'recording.reminder' : 'recording.stillToChoose', { people })}`
            : text,
        allowedMentions: { users: pending },
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
                .setCustomId(CONSENT_YES + consentFingerprint(guildId))
                .setLabel(t(locale, 'recording.buttonYes'))
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(CONSENT_NO)
                .setLabel(t(locale, 'recording.buttonNo'))
                .setStyle(ButtonStyle.Secondary),
        )],
    };
}

/**
 * Publishes the notice where the people being recorded are: the voice channel's own chat, or
 * the command channel when that one is closed to the bot.
 *
 * Returns `false` when neither took it: the caller must not record.
 */
export async function announceRecording(
    guild: Guild,
    commandChannel: TextChannel,
    voiceChannel: VoiceChannel,
    locale: Locale,
): Promise<boolean> {
    const pending = [...voiceChannel.members.values()]
        .filter(member => !member.user.bot && recordingAnswer(guild.id, member.id) === null)
        .map(member => member.id)
        .slice(0, MAX_MENTIONS);
    const message = noticeMessage(guild.id, voiceChannel.name, locale, pending);
    const version = recordingConsentVersion(guild.id);

    for (const channel of [voiceChannel, commandChannel]) {
        try {
            await channel.send(message);
        } catch (error) {
            log.warn(`Impossibile pubblicare l'avviso di registrazione: ${(error as Error).message}`, { guildId: guild.id });
            continue;
        }
        const notice: OpenNotice = {
            channel,
            voiceChannel,
            locale,
            asked: new Set(pending.map(id => `${id}|${version}`)),
        };
        openNotices.set(guild.id, notice);
        remindLater(guild.id, notice, pending);
        return true;
    }
    return false;
}

/**
 * One reminder to who was asked, is still in the channel and has not answered.
 *
 * Their voice is missing from the session meanwhile, and nothing else would tell them. One
 * only: silence is an answer too, and insisting is not how consent is collected.
 */
function remindLater(guildId: string, notice: OpenNotice, asked: string[]): void {
    if (asked.length === 0) return;
    setTimeout(() => {
        // The session has ended, or another one has begun.
        if (openNotices.get(guildId) !== notice) return;
        const silent = asked.filter(id =>
            notice.voiceChannel.members.has(id) && recordingAnswer(guildId, id) === null);
        if (silent.length === 0) return;
        notice.channel.send(noticeMessage(guildId, notice.voiceChannel.name, notice.locale, silent, true))
            .catch(error => log.warn(`Promemoria non inviato: ${(error as Error).message}`, { guildId }));
    }, REMINDER_MS).unref();
}

/**
 * Asks somebody the opening notice did not reach: a late arrival, or everybody when the table
 * changes provider halfway through. Once per person, and never to who has already refused.
 */
export async function askForConsent(guildId: string, userId: string): Promise<void> {
    const notice = openNotices.get(guildId);
    if (!notice || recordingAnswer(guildId, userId) !== null) return;

    const key = `${userId}|${recordingConsentVersion(guildId)}`;
    if (notice.asked.has(key)) return;
    notice.asked.add(key);
    try {
        await notice.channel.send(noticeMessage(guildId, notice.voiceChannel.name, notice.locale, [userId]));
        remindLater(guildId, notice, [userId]);
    } catch (error) {
        log.warn(`Consenso non chiesto a ${userId}, che non viene registrato: ${(error as Error).message}`, { guildId });
    }
}
