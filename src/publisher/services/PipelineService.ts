/**
 * Pipeline Service — model unloading and summary generation.
 *
 * It used to carry a second copy of the orchestrator's wait loop, with nobody
 * calling it: a copy that had already drifted, missing the ERROR short-circuit
 * and the session card's lease. Two readings of «has this evening finished» is
 * one more than a pipeline can have.
 */

import { prepareCleanText, generateSummary, ToneKey } from '../../bard';
import { normalizeSummaryNames } from '../../utils/normalize';
import { unloadTranscriptionModels } from '../../workers';
import { sessionLifecycleRepository } from '../../db';

export class PipelineService {
    /**
     * Unloads transcription models to free memory
     */
    async unloadModels(): Promise<void> {
        try {
            await unloadTranscriptionModels();
        } catch (e: any) {
            console.warn(`[Monitor] ⚠️ Errore durante unload modello: ${e.message}`);
        }
    }

    /**
     * Generates summary for the session
     */
    async generateSessionSummary(sessionId: string, campaignId: number, tone: ToneKey = 'DM', options: { skipAnalysis?: boolean, forceRegeneration?: boolean, skipNormalization?: boolean } = {}): Promise<any> {
        const cleanText = prepareCleanText(sessionId);
        if (!cleanText) {
            console.warn(`[Pipeline] ⚠️ Clean text non disponibile, fallback a raw transcription gestito da generateSummary.`);
        }

        console.log(`[Pipeline] 📝 Avvio generateSummary (Tone: ${tone}, Options: ${JSON.stringify(options)})...`);
        let result = await generateSummary(sessionId, tone, cleanText, options);
        console.log(`[Pipeline] ✅ generateSummary completato${options.skipNormalization ? ' (normalizzazione saltata)' : ', avvio normalizzazione...'}`)

        // Normalize entity names if campaign exists (skip for display-only commands)
        if (campaignId && !options.skipNormalization) {
            result = await normalizeSummaryNames(campaignId, result);
            console.log(`[Pipeline] ✅ Normalizzazione completata.`);
        }

        // The finalization reads back the result kept on SUMMARY_READY rather
        // than rebuilding it; a forced regeneration has to replace that copy,
        // or a resumed finalization would publish the one it superseded.
        if (options.forceRegeneration && campaignId && !options.skipNormalization
            && sessionLifecycleRepository.isComplete(sessionId, 'SUMMARY_READY')) {
            sessionLifecycleRepository.completeStep(sessionId, 'SUMMARY_READY', { result });
        }

        return result;
    }
}
