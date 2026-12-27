import { processPendingCredentialChanges } from './credentialChanges';
import { processStorageMigrations } from './storageMigration';
import { resourcePolicy } from './resourcePolicy';
import { logger } from '../utils/logger';
import { OBJECT_STORAGE_RESOURCE, resourceProtection } from './resourceProtection';
import {
    ensureStorageInventoryBootstrap,
    processStorageInventoryScans,
    recoverInterruptedStorageInventoryScans,
} from './storageInventory';

const log = logger('ResourceChangeWorker');
let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;

export function startResourceChangeWorker(): void {
    if (timer) return;
    recoverInterruptedStorageInventoryScans();
    const tick = () => {
        if (running) return;
        running = (async () => {
            ensureStorageInventoryBootstrap();
            for (const change of resourceProtection.expiredVerifications(Date.now() - resourcePolicy.verificationTimeoutMs)) {
                if (change.resource === OBJECT_STORAGE_RESOURCE) continue;
                // Never repeat an interrupted paid probe automatically.
                resourceProtection.updateChange(change.id, { state: 'failed', error: 'changeVerificationTimedOut' });
            }
            processPendingCredentialChanges();
            await processStorageMigrations();
            await processStorageInventoryScans();
        })().catch(error => log.error('Resource change processing failed', error as Error))
            .finally(() => { running = null; });
    };
    timer = setInterval(tick, resourcePolicy.checkIntervalMs);
    timer.unref();
    tick();
}

export async function stopResourceChangeWorker(): Promise<void> {
    if (timer) clearInterval(timer);
    timer = null;
    await running;
}
