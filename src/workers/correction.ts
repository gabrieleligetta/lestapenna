/**
 * Correction Worker Logic
 */

import { Job } from 'bullmq';
import { updateRecordingStatus } from '../db';
import { correctTranscription } from '../bard';
import { monitor } from '../monitor';
import { sessionPhaseManager } from '../services/SessionPhaseManager';
import { hasTranscriptSegments, markSkippedSample, resolveRecordingContext } from './shared';
import { recordingRepository } from '../db/repositories/RecordingRepository';
import { isFinalAttempt } from './retryState';
import { logger } from '../utils/logger';
import { runWithSessionScope } from '../bard/ai/scope';

const log = logger('Correttore');

const runCorrectionJob = async (job: Job) => {
    const { sessionId, fileName, segments, campaignId, userId } = job.data;
    const startJob = Date.now();
    const waitTime = startJob - job.timestamp;

    const current = recordingRepository.getRecording(fileName);
    if (!current || current.is_manual === 1 || current.status === 'PROCESSED') {
        return { status: 'already_done' };
    }

    // Set session phase to CORRECTING (skipped when already in that phase: avoids a DB
    // write and a progress banner for EVERY corrected file)
    const currentPhase = sessionPhaseManager.getPhase(sessionId);
    if (currentPhase?.phase !== 'CORRECTING') {
        sessionPhaseManager.setPhase(sessionId, 'CORRECTING');
    }

    try {
        const aiResult = await correctTranscription(segments, campaignId);
        const correctedSegments = aiResult.segments;

        if (recordingRepository.getRecording(fileName)?.is_manual === 1) {
            return { status: 'already_done' };
        }

        if (!Array.isArray(correctedSegments)
            || (correctedSegments.length > 0 && !hasTranscriptSegments(correctedSegments))) {
            throw new Error('CORRECTION_OUTPUT_INVALID: segmenti non validi');
        }
        if (correctedSegments.length === 0) {
            updateRecordingStatus(fileName, 'SKIPPED', null, 'Nessun parlato dopo la correzione');
            markSkippedSample(fileName);
            return { status: 'skipped' };
        }

        const jsonStr = JSON.stringify(correctedSegments);

        const { finalMacro, finalMicro, frozenCharName, frozenCharacterId } = resolveRecordingContext(campaignId, userId);

        updateRecordingStatus(fileName, 'PROCESSED', jsonStr, null, finalMacro, finalMicro, [], frozenCharName, frozenCharacterId);

        log.info(`Correzione completata per ${fileName}`, { sessionId });

        monitor.logJobProcessed(waitTime, job.attemptsMade);
        return { status: 'ok', segments: correctedSegments };

    } catch (e: any) {
        log.error(`Errore correzione ${fileName}: ${e.message}`, { sessionId });
        const configuredAttempts = typeof job.opts.attempts === 'number' ? job.opts.attempts : 1;
        if (isFinalAttempt(job.attemptsMade, configuredAttempts)) {
            updateRecordingStatus(fileName, 'ERROR', null, `Correction Failed: ${e.message}`);
            monitor.logJobFailed();
        } else {
            // TRANSCRIBED keeps the paid words available if Redis loses this
            // retry. The session gate can recreate the correction job from them.
            updateRecordingStatus(
                fileName,
                'TRANSCRIBED',
                null,
                `Tentativo ${job.attemptsMade + 1}/${configuredAttempts} fallito: ${e.message}`,
            );
            log.warn(
                `Correzione ${fileName} ritentabile (${job.attemptsMade + 1}/${configuredAttempts})`,
                { sessionId },
            );
        }
        throw e;
    }
};

/** As with the Scriba: on the far side of Redis the scope has to be rebuilt. */
export const correctionProcessor = (job: Job) =>
    runWithSessionScope(job.data.sessionId, () => runCorrectionJob(job));
