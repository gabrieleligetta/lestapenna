import { localNodeAxios as localNode } from './ai/localTransport';
import type { Locale } from '../i18n';
import { speechContextPrompt } from '../i18n';
import type { ResolvedRemoteTranscription } from './ai/transcription';
import { presignedTtlSeconds, rememberRemoteAsrCapacity } from './ai/transcription';
import { gpuLeaseHeaders } from './ai/gpuLease';
import type { GeminiTranscriptionResult } from './geminiNativeTranscribe';
import { withTemporaryAudioLink } from '../services/backup';
import { logger } from '../utils/logger';
import { ensureTableMachineAwake } from '../services/wake/machine';

const log = logger('RemoteWhisperFallback');

/**
 * Last-resort transcription for a batch entry that Gemini could not return.
 *
 * It wakes the table's computer rather than requiring it to be up already.
 * This used to probe and give up, on the argument that a cloud batch may land
 * hours after play and nobody's PC should switch itself on for it. What that
 * argument missed is that the same pipeline already switches that machine
 * *off* (`power.shutdownEnabled`), and that waking only ever reaches a table
 * that handed us a MAC address for exactly this — one that did not is told so
 * by `ensureTableMachineAwake`, which never sends anything and opens an
 * incident the table can read. A failed wake now costs the fragment it was
 * called for, not the session, so the cautious branch buys nothing.
 */
export async function transcribeWithRemoteWhisper(
    remote: ResolvedRemoteTranscription,
    localPath: string,
    sessionId: string,
    fileName: string,
    language: string,
    locale: Locale,
    guildId: string,
): Promise<GeminiTranscriptionResult> {
    const awake = await ensureTableMachineAwake(remote, guildId);
    if (!awake.awake) {
        throw new Error(`REMOTE_WHISPER_OFFLINE: ${awake.reason}: ${awake.detail}`);
    }
    if (awake.health) rememberRemoteAsrCapacity(guildId, remote.url, awake.health);

    // Upload, sign and clean up are `withTemporaryAudioLink`'s, shared with the
    // Scriba worker: this used to be a second copy of that flow, with its own
    // key convention and its own `finally`, which is how one of two copies ends
    // up writing somewhere the other one does not.
    // Derived from this request's own deadline, like the Scriba's: the machine
    // may hold the request in line behind another table's session, and a link
    // that expires while queueing fails for a reason that is not the audio's.
    return withTemporaryAudioLink(localPath, sessionId, presignedTtlSeconds(remote.timeoutMs), async (fileUrl) => {
        const response = await localNode.post(
            `${remote.url}/transcribe`,
            {
                fileUrl,
                language,
                initialPrompt: speechContextPrompt(locale),
                ...(remote.model ? { model: remote.model } : {}),
            },
            {
                timeout: remote.timeoutMs,
                // The session's lease, same as the Scriba: without it this call
                // takes an implicit one and queues behind the session that is
                // making it.
                headers: { 'Content-Type': 'application/json', ...remote.authHeaders, ...gpuLeaseHeaders() },
            },
        );
        if (response.data?.error) throw new Error(String(response.data.error));
        const segments = Array.isArray(response.data?.segments)
            ? response.data.segments
                .map((segment: any) => ({
                    start: Number(segment.start),
                    end: Number(segment.end),
                    text: typeof segment.text === 'string' ? segment.text.trim() : '',
                    // Kept with the words for the hallucination dataset (17-10-2026):
                    // the engine's own doubt about each phrase, when the companion sends it.
                    engine: 'whisper',
                    ...(Number.isFinite(segment.avgLogprob) ? { avgLogprob: segment.avgLogprob } : {}),
                    ...(Number.isFinite(segment.noSpeechProb) ? { noSpeechProb: segment.noSpeechProb } : {}),
                    ...(Number.isFinite(segment.compressionRatio) ? { compressionRatio: segment.compressionRatio } : {}),
                }))
                .filter((segment: any) => Number.isFinite(segment.start)
                    && Number.isFinite(segment.end)
                    && segment.text)
            : [];
        if (segments.length === 0) {
            throw new Error('REMOTE_WHISPER_EMPTY: nessun segmento restituito');
        }
        log.info(`Fallback remoto completato per ${fileName}: ${segments.length} segmenti`, { sessionId });
        return { segments, usage: { input: 0, output: 0 } };
    });
}
