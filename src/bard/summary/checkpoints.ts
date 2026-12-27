import { createHash } from 'crypto';
import {
    getSessionSummaryCheckpoint,
    saveSessionSummaryCheckpoint,
} from '../../db';

export type SummaryCheckpointRole = 'analyst' | 'writer';

/**
 * Versioned digest of everything that makes one role's answer reusable.
 * Length-prefixing prevents ambiguous concatenations without allocating a
 * second copy of a multi-hundred-thousand-character transcript.
 */
export function summaryCheckpointHash(parts: Array<string | number | boolean | null | undefined>): string {
    const hash = createHash('sha256');
    hash.update('session-summary-checkpoint:v1');
    for (const part of parts) {
        const value = part === null || part === undefined ? '' : String(part);
        hash.update(`\0${Buffer.byteLength(value, 'utf8')}:`);
        hash.update(value);
    }
    return hash.digest('hex');
}

export function readSummaryCheckpoint<T>(
    enabled: boolean,
    sessionId: string,
    actNumber: number,
    role: SummaryCheckpointRole,
    inputHash: string,
): T | null {
    if (!enabled) return null;
    return getSessionSummaryCheckpoint<T>(sessionId, actNumber, role, inputHash);
}

export function writeSummaryCheckpoint(
    enabled: boolean,
    sessionId: string,
    actNumber: number,
    role: SummaryCheckpointRole,
    inputHash: string,
    result: unknown,
): void {
    if (!enabled) return;
    saveSessionSummaryCheckpoint(sessionId, actNumber, role, inputHash, result);
}
