import { getAiContext } from '../bard/ai/resolver';
import { configuredTranscription } from '../bard/ai/transcription';
import { ALL_AI_PHASES } from '../bard/ai/types';
import type { AIProvider } from '../config';
import { db } from '../db/client';
import { appendAcceptance, hasDeclaredAdult, latestAcceptance, recordLegalAcceptance } from './legalAcceptance';
import { isStudyGuild } from '../utils/guildAccess';
import { storageProvider } from './storageProviders';
import { storageSettingsFor } from './tenantStorage';

/**
 * Consent to be recorded, person by person.
 *
 * Per server, because each table picks its own AI provider and its own storage: saying yes to
 * one says nothing about another. The version written down is what the person was told — the
 * notice, where the voice goes and whether it joins the study — so a change there asks again. Append-only
 * like the rest of the register: a withdrawal is a new row, and the last row is the answer.
 */
const NOTICE_VERSION = '2026-12-27';
const REFUSED = 'refused';

const AI_NAMES: Record<Exclude<AIProvider, 'ollama'>, string> = {
    openai: 'OpenAI',
    gemini: 'Google Gemini',
    anthropic: 'Anthropic',
};

const documentFor = (guildId: string) => `recording:${guildId}`;

export interface RecordingDestinations {
    /** Third parties that receive the voice or its transcript. Empty: the table's own computer. */
    ai: string[];
    storage: string;
}

/** Where a voice recorded on this server goes, as configured right now. */
export function recordingDestinations(guildId: string): RecordingDestinations {
    const ctx = getAiContext({ guildId });
    const providers = new Set<AIProvider>(ALL_AI_PHASES
        .filter(phase => phase !== 'transcription')
        .map(phase => ctx.phaseConfig(phase).provider));
    // `null` is the table's own computer, like Ollama: nobody else to name.
    const transcriber = configuredTranscription({ guildId }).provider;
    if (transcriber) providers.add(transcriber);
    providers.delete('ollama');

    const provider = storageSettingsFor(guildId)?.provider;
    return {
        ai: [...providers].map(id => AI_NAMES[id as Exclude<AIProvider, 'ollama'>]).sort(),
        storage: storageProvider(provider)?.label ?? provider ?? '—',
    };
}

export function recordingConsentVersion(guildId: string): string {
    const { ai, storage } = recordingDestinations(guildId);
    return [NOTICE_VERSION, ...ai, storage, ...(isStudyGuild(guildId) ? ['study'] : [])].join('|');
}

/** `null` when this person was never asked, or was asked about something that has changed since. */
export function recordingAnswer(guildId: string, userId: string): 'accepted' | 'refused' | null {
    const version = latestAcceptance(userId, documentFor(guildId))?.version;
    if (version === REFUSED) return 'refused';
    return version === recordingConsentVersion(guildId) && hasDeclaredAdult(userId) ? 'accepted' : null;
}

export function acceptRecording(guildId: string, userId: string): void {
    db.transaction(() => {
        if (!hasDeclaredAdult(userId)) recordLegalAcceptance(userId, ['adult']);
        appendAcceptance(userId, documentFor(guildId), recordingConsentVersion(guildId));
    })();
}

/** A refusal, or a consent withdrawn. Resolves once nothing of theirs is being captured. */
export async function refuseRecording(guildId: string, userId: string): Promise<void> {
    if (recordingAnswer(guildId, userId) !== 'refused') {
        appendAcceptance(userId, documentFor(guildId), REFUSED);
    }
    await stopCapture(guildId, userId);
}

/** For an erasure: writes nothing about somebody the register does not already know. */
export async function withdrawRecordingConsent(guildId: string, userId: string): Promise<void> {
    if (latestAcceptance(userId, documentFor(guildId))) await refuseRecording(guildId, userId);
}

/**
 * How a capture in progress is stopped. The recorder hands it in rather than being imported:
 * it depends on this file for the question, and the answer must not need the voice stack.
 */
let stopCapture: (guildId: string, userId: string) => Promise<void> = async () => undefined;

export function onRecordingRefused(stop: typeof stopCapture): void {
    stopCapture = stop;
}
