import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';
import { resourcePolicy } from './resourcePolicy';

export class LocalSpoolCapacityError extends Error {
    readonly code = 'LOCAL_SPOOL_LOW';
    constructor() {
        super('Not enough local space to record safely. Free space or restore the archive.');
        this.name = 'LocalSpoolCapacityError';
    }
}

export function assertLocalSpoolCapacity(): void {
    if (!localSpoolCapacity().safe) throw new LocalSpoolCapacityError();
}

/** Safety floor for retaining an active recording while object storage is down. */
export function localSpoolCapacity(): { freeBytes: number; minimumBytes: number; safe: boolean } {
    const minimumBytes = resourcePolicy.spoolMinimumBytes;
    try {
        let directory = path.resolve(config.paths.recordingsDir);
        while (!fs.existsSync(directory) && path.dirname(directory) !== directory) {
            directory = path.dirname(directory);
        }
        const stats = fs.statfsSync(directory);
        const freeBytes = Number(stats.bavail) * Number(stats.bsize);
        return { freeBytes, minimumBytes, safe: freeBytes >= minimumBytes };
    } catch {
        // During an archive outage, unknown capacity cannot promise durable audio.
        return { freeBytes: 0, minimumBytes, safe: false };
    }
}
