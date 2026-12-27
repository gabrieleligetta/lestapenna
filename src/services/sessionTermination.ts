import { disconnect } from './recorder';
import { enqueueSessionProcessing } from './sessionProcessing';
import { getActiveSession, releaseRecordingSession } from '../state/sessionState';
import { sessionPhaseManager } from './SessionPhaseManager';
import { logger } from '../utils/logger';

const log = logger('SessionTermination');
interface InFlightTermination {
    sessionId: string;
    promise: Promise<SessionTerminationResult>;
}

const inFlight = new Map<string, InFlightTermination>();

export type SessionTerminationSource = 'command' | 'auto_leave' | 'hard_cap' | 'safety';

export interface SessionTerminationRequest {
    guildId: string;
    sessionId: string;
    channelId?: string;
    source: SessionTerminationSource;
}

export interface SessionTerminationResult {
    sessionId: string;
    disconnected: boolean;
    enqueued: boolean;
}

/**
 * The single close boundary for every ordinary end-of-session path.
 * Concurrent callers share the same promise: none may observe "disconnect is
 * already running" as if the recorder were already flushed.
 */
export function terminateRecordingSession(request: SessionTerminationRequest): Promise<SessionTerminationResult> {
    const running = inFlight.get(request.guildId);
    if (running) {
        if (running.sessionId !== request.sessionId) {
            return Promise.reject(new Error(
                `Termination ownership changed for guild ${request.guildId}: ` +
                `expected ${request.sessionId}, found ${running.sessionId}`,
            ));
        }
        return running.promise;
    }

    const operation = runTermination(request).finally(() => {
        if (inFlight.get(request.guildId)?.promise === operation) inFlight.delete(request.guildId);
    });
    inFlight.set(request.guildId, { sessionId: request.sessionId, promise: operation });
    return operation;
}

async function runTermination(request: SessionTerminationRequest): Promise<SessionTerminationResult> {
    const { guildId, sessionId, channelId, source } = request;
    const active = await getActiveSession(guildId);
    if (active && active !== sessionId) {
        throw new Error(`Session ownership changed for guild ${guildId}: expected ${sessionId}, found ${active}`);
    }

    let disconnected = false;
    let enqueued = false;
    let closeError: unknown;
    try {
        disconnected = await disconnect(guildId, { processSession: false });
    } catch (error) {
        closeError = error;
        log.error(`Flush failed (${source}); handing the session off durably anyway`, { guildId, sessionId }, error as Error);
    }

    try {
        await enqueueSessionProcessing(sessionId, guildId, channelId);
        enqueued = true;
    } catch (error) {
        sessionPhaseManager.markFailed(sessionId, `Queue hand-off: ${(error as Error).message}`);
        throw error;
    } finally {
        await releaseRecordingSession(guildId, sessionId);
    }

    if (closeError) {
        // The worker owns recovery now, so the caller may report a degraded
        // close without losing the session or leaving the guild reserved.
        log.warn(`Session ${sessionId} enqueued after a degraded flush: ${(closeError as Error).message}`, { guildId, sessionId });
    }
    return { sessionId, disconnected, enqueued };
}
