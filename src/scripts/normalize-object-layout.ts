/**
 * Brings a table's older object keys to the shape everything writes today.
 *
 * Two layouts hold objects on the buckets: `recordings/<sessionId>/…`, which is
 * what this software wrote before prefixes named a guild, and
 * `recordings/<guildId>/<sessionId>/…`, which is what it writes now. Readers try
 * both, so nothing is broken by the older one — but whose an object is can then
 * only be answered by asking the database, and a place that forgets to ask gets
 * an answer that is quietly, enormously wrong: on the table this was written
 * for, the storage page reported 9 MB of 109 objects for a bucket holding 2 GB
 * of 204, because every raw session recording is in the older shape.
 *
 * Three steps, in this order, per object, and never out of it:
 *
 *   1. copy the bytes under the new key, hashing them as they go;
 *   2. read the new object back and refuse unless its SHA-256 matches;
 *   3. only then delete the old key.
 *
 * So an interruption always leaves the archive readable: at worst an object
 * exists under both keys, which is what the reader already expects. Running it
 * twice is a no-op — a key already in the new shape is left alone.
 *
 *   npm run storage:normalize -- <guildId>            # says what it would do
 *   npm run storage:normalize -- <guildId> --apply    # does it
 */
import { withArchiveOperation } from '../services/archiveOperations';
import { copyAndVerifyObject, objectDigest } from '../services/objectStoreTransfer';
import {
    guildSessionIds,
    normalizedObjectKey,
    resolveTenantStorage,
} from '../services/tenantStorage';
import type { ObjectStore } from '../services/objectStore';

interface Plan {
    key: string;
    destination: string;
    size: number;
}

async function planFor(store: ObjectStore, guildId: string): Promise<Plan[]> {
    const sessions = guildSessionIds(guildId);
    const plans: Plan[] = [];
    // One listing per session prefix rather than the whole bucket: a shared
    // bucket may hold another table's objects, and those are not ours to move.
    for (const sessionId of sessions) {
        for (const prefix of [`recordings/${sessionId}/`, `transcripts/${sessionId}/`]) {
            let token: string | undefined;
            do {
                const page = await store.list(prefix, token);
                for (const object of page.objects) {
                    const destination = normalizedObjectKey(object.key, guildId, sessions);
                    if (destination !== object.key) {
                        plans.push({ key: object.key, destination, size: object.size });
                    }
                }
                token = page.continuationToken;
            } while (token);
        }
    }
    return plans;
}

async function normalize(guildId: string, apply: boolean): Promise<void> {
    const storage = resolveTenantStorage(guildId);
    const store = storage.objectStore;
    const plans = await planFor(store, guildId);
    const total = plans.reduce((sum, plan) => sum + plan.size, 0);

    console.log(`Archivio: ${storage.provider.label} / ${storage.bucket}`);
    console.log(`Da normalizzare: ${plans.length} oggetti, ${(total / 1024 ** 2).toFixed(1)} MB`);
    if (plans.length === 0) return;
    if (!apply) {
        for (const plan of plans.slice(0, 5)) console.log(`  ${plan.key}\n    → ${plan.destination}`);
        if (plans.length > 5) console.log(`  … e altri ${plans.length - 5}`);
        console.log('\nProva a vuoto: non è stato spostato né cancellato niente. Aggiungi --apply.');
        return;
    }

    let moved = 0;
    let reused = 0;
    let failed = 0;
    for (const plan of plans) {
        try {
            // An object already at the destination from an interrupted run is
            // accepted only if it is byte for byte the same one.
            const existing = await store.head(plan.destination);
            if (existing) {
                const [source, destination] = await Promise.all([
                    objectDigest(store, plan.key),
                    objectDigest(store, plan.destination),
                ]);
                if (source !== destination) {
                    console.error(`  ✗ ${plan.destination} esiste già ed è diverso: lascio stare entrambi`);
                    failed++;
                    continue;
                }
                reused++;
            } else {
                await copyAndVerifyObject(store, store, plan.key, plan.destination);
                moved++;
            }
            await store.remove(plan.key);
        } catch (error) {
            // The old key is still there, and the reader still finds it.
            console.error(`  ✗ ${plan.key}: ${(error as Error).message}`);
            failed++;
        }
    }
    console.log(`Copiati e verificati: ${moved} · già presenti e identici: ${reused} · non toccati: ${failed}`);
}

async function main(): Promise<void> {
    const [guildId, ...flags] = process.argv.slice(2);
    if (!guildId) {
        console.error('Uso: npm run storage:normalize -- <guildId> [--apply]');
        process.exit(1);
    }
    const apply = flags.includes('--apply');
    // The archive lease is what a migration checks before its cutover: renaming
    // under a copy that is verifying keys would make both of them wrong.
    await withArchiveOperation(guildId, () => normalize(guildId, apply));
}

main()
    .then(() => process.exit(0))
    .catch(error => {
        console.error(error);
        process.exit(1);
    });
