/**
 * Bard Transcription - Text correction and cleaning
 */

import { AIResponse } from './types';
import { dropRepeatedFillerSegments, filterWhisperHallucinations } from '../utils/filters/whisper';

/**
 * Funzione principale: pulizia anti-allucinazioni
 */
export async function correctTranscription(
    segments: any[],
    campaignId?: number
): Promise<AIResponse> {
    console.log(`[Bardo] 🧹 Avvio pulizia anti-allucinazioni (${segments.length} segmenti)...`);

    // The loop first, because it is judged on how often a segment repeats:
    // rewriting the texts beforehand would merge distinct segments into
    // look-alikes and change the count that decides.
    const withoutLoops = dropRepeatedFillerSegments(segments);

    const cleanedSegments = withoutLoops.map(segment => ({
        ...segment,
        text: filterWhisperHallucinations(segment.text || '')
    })).filter(segment => segment.text.length > 0);

    const removedCount = segments.length - cleanedSegments.length;
    if (removedCount > 0) {
        console.log(`[Bardo] 🗑️ Rimossi ${removedCount} segmenti vuoti/allucinazioni`);
    }
    console.log(`[Bardo] ✅ Pulizia completata: ${cleanedSegments.length} segmenti validi`);

    return {
        segments: cleanedSegments
    };
}
