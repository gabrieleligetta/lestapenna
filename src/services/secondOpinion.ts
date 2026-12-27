import fs from 'fs';
import { recordingRepository } from '../db/repositories/RecordingRepository';
import type { AudioProbe } from '../db/types';
import type { Locale } from '../i18n';
import { whisperLanguage } from '../i18n';
import type { ResolvedRemoteTranscription } from '../bard/ai/transcription';
import { transcribeWithRemoteWhisper } from '../bard/remoteWhisperTranscribe';
import { SHORT_FRAGMENT, VOICE_NET_SURE, WORDS_DISPUTED } from './audioConvert';
import { logger } from '../utils/logger';

const log = logger('SecondOpinion');

/**
 * The table's own Whisper listens again to the lines raised for listening, and lowers the ones it agrees with (30-11-2026).
 *
 * Only lines the voice network is sure carry a voice (`vadMax` ≥ `VOICE_NET_SURE`): there the open
 * question is no longer «did anybody speak?» but «are these the words?», and two engines that wrote
 * the same words rarely misheard the same way. Measured in ml-study on 1,301 judged fragments and
 * then on a blind session (28, 0dbefddf): with the `no_voice_heard` rule, the review drops to about
 * half of the flagged lines and still holds 97% of the errors; what slips through are lines Whisper
 * misheard like Gemini did («ci sono le tisane» / «Ci sono, ci sono»).
 *
 * The lines it disagrees with become `words_disputed`: to listen to and correct, not to delete.
 * Never touches the random sample (it measures what the rules miss) nor anything outside the grey
 * zone. Fails open: no companion, a machine that will not wake, an error on one file — the doubt
 * stays, so a failure costs listening time, never a missed invention.
 */
const ASKED_ABOUT = new Set<string>([SHORT_FRAGMENT, 'uncertain_density']);

const minSimilarity = (): number => {
    const parsed = parseFloat(process.env.TRANSCRIBE_SECOND_OPINION_MIN_SIMILARITY || '');
    return Number.isFinite(parsed) ? parsed : 0.5;
};

/** Lowercase words without punctuation, as ml-study's `features.words`. */
const words = (text: string): string[] =>
    text.toLowerCase().replace(/[^\p{L}\p{N}_\s]/gu, ' ').split(/\s+/).filter(Boolean);

/**
 * Share of words two transcripts have in common, in order: 2·LCS / (|a| + |b|).
 *
 * The same decisions as Python's `difflib.SequenceMatcher.ratio` on all 1,301 judged fragments
 * at the 0.5 threshold (the numbers differ by up to 0.125, the side of 0.5 never does).
 */
export function wordSimilarity(a: string, b: string): number {
    const x = words(a);
    const y = words(b);
    if (x.length === 0 && y.length === 0) return 1;
    if (x.length === 0 || y.length === 0) return 0;
    let previous = new Array<number>(y.length + 1).fill(0);
    for (const word of x) {
        const current = [0];
        for (let j = 0; j < y.length; j++) {
            current.push(word === y[j] ? previous[j] + 1 : Math.max(previous[j + 1], current[j]));
        }
        previous = current;
    }
    return (2 * previous[y.length]) / (x.length + y.length);
}

/** The engine's own words, before any filter: what Whisper is compared with. */
function engineText(raw: string | null | undefined, fallback: string | null | undefined): string {
    try {
        const segments = JSON.parse(raw || fallback || '[]');
        return Array.isArray(segments) ? segments.map((s: { text?: string }) => (s.text ?? '').trim()).join(' ') : '';
    } catch {
        return '';
    }
}

export async function askForSecondOpinion(
    sessionId: string,
    remote: ResolvedRemoteTranscription | null,
    locale: Locale,
    guildId: string,
): Promise<void> {
    if (!remote || process.env.TRANSCRIBE_SECOND_OPINION === 'false') return;
    const threshold = minSimilarity();
    let lowered = 0;
    let kept = 0;

    for (const recording of recordingRepository.getSessionRecordings(sessionId)) {
        if (!ASKED_ABOUT.has(recording.hallucination_reason ?? '')) continue;
        const probe = recordingRepository.getAudioProbe(recording.filename);
        if (!probe || (probe.vadMax ?? 0) < VOICE_NET_SURE || probe.secondOpinion) continue;
        if (!fs.existsSync(recording.filepath)) continue;

        let heard: string;
        try {
            const result = await transcribeWithRemoteWhisper(
                remote, recording.filepath, sessionId, recording.filename, whisperLanguage(locale), locale, guildId,
            );
            heard = result.segments.map(s => s.text).join(' ').trim();
        } catch (error) {
            const message = (error as Error).message;
            // Whisper heard nothing where Gemini wrote words: as far from agreeing as it gets.
            if (message.startsWith('REMOTE_WHISPER_EMPTY')) {
                heard = '';
            } else {
                // A machine that is off stays off for the next file too: stop asking.
                log.warn(`Second opinion stopped at ${recording.filename}: ${message}`, { sessionId });
                break;
            }
        }

        const similarity = wordSimilarity(engineText(recording.raw_transcription_text, recording.transcription_text), heard);
        const opinion: AudioProbe = { ...probe, secondOpinion: { text: heard, similarity: Math.round(similarity * 1000) / 1000 } };
        recordingRepository.saveAudioProbe(recording.filename, opinion);
        if (similarity >= threshold) {
            recordingRepository.markHallucinationSuspect(recording.filename, null);
            lowered++;
        } else {
            // Still to listen to, now saying why: correct the words rather than delete the line.
            recordingRepository.markHallucinationSuspect(recording.filename, WORDS_DISPUTED);
            kept++;
        }
    }

    if (lowered + kept > 0) {
        log.info(`Second opinion: ${lowered} lines lowered (Whisper agrees), ${kept} still to listen to`, { sessionId });
    }
}
