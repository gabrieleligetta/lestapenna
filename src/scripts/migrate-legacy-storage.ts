/**
 * Step one of three: **copy**. Nothing is deleted here, ever.
 *
 *   npm run storage:migrate-legacy                 # dry run: says what it would copy
 *   npm run storage:migrate-legacy -- --guild 123  # one table only
 *   npm run storage:migrate-legacy -- --apply      # copy, and verify each copy
 *
 * Then `storage:verify-legacy` to look at the result, and only then
 * `storage:purge-legacy` to remove the originals. Three commands rather than
 * one because the one that deletes somebody's recordings should be a command
 * you type on purpose, after you have gone and looked.
 *
 * Resumable: an object already at the destination with a matching size is left
 * alone, so an interrupted run costs the time to walk the keys again.
 */

import { config } from '../config';
import { initDatabase } from '../db/schema';
import { guildsWithStorage } from '../services/tenantStorage';
import {
    checkArrived,
    copyObject,
    isRenamed,
    listLegacyObjects,
    tenantStorageOrThrow,
} from '../services/legacyStorageMigration';
import { forEachGuild, formatGb, targetGuilds } from './legacyStorageCli';

const APPLY = process.argv.includes('--apply');

async function main(): Promise<void> {
    initDatabase();

    if (!config.oci.bucketName && !config.mediaStorage.bucketName) {
        console.log('Nessun bucket legacy configurato: niente da migrare.');
        return;
    }

    const guilds = targetGuilds(guildsWithStorage());
    if (guilds.length === 0) return;

    console.log(APPLY
        ? '⚠️  COPIA IN CORSO. Niente viene cancellato: per quello c\'è storage:purge-legacy.'
        : 'Prova a vuoto. Niente viene copiato. Aggiungi --apply per copiare davvero.');

    let copied = 0;
    let already = 0;
    let renamed = 0;
    let bytes = 0;
    const failures: string[] = [];

    await forEachGuild(guilds, async (guildId) => {
        const storage = tenantStorageOrThrow(guildId);
        const objects = await listLegacyObjects(guildId);
        if (objects.length === 0) {
            console.log('  niente da spostare');
            return;
        }
        console.log(`  ${objects.length} oggetti da spostare su ${storage.bucket}`);

        for (const object of objects) {
            const check = await checkArrived(storage, object);
            if (check.state === 'arrived') {
                already++;
                continue;
            }

            if (!APPLY) {
                copied++;
                bytes += object.size;
                if (isRenamed(object.key, guildId)) renamed++;
                continue;
            }

            try {
                await copyObject(storage, object, guildId);
                copied++;
                bytes += object.size;
                if (isRenamed(object.key, guildId)) renamed++;
            } catch (error) {
                // Left where it is. A failure here costs a retry; the original
                // is still on the system bucket, which is where it should be
                // until somebody has looked at a verification report.
                failures.push(`${object.key}: ${(error as Error).message}`);
            }
        }
    }, failures);

    console.log(`\n${APPLY ? 'Copiati' : 'Da copiare'}: ${copied} oggetti, ${formatGb(bytes)}.`);
    console.log(`Già a destinazione: ${already}.`);
    if (renamed > 0) {
        console.log(
            `Riferimenti che cambiano chiave: ${renamed} `
            + '(le righe di reference_image / image_reference_scratch li seguono).',
        );
    }

    if (failures.length > 0) {
        console.error(`\n⚠️  ${failures.length} non copiati:`);
        for (const failure of failures.slice(0, 50)) console.error(`   ${failure}`);
        if (failures.length > 50) console.error(`   … e altri ${failures.length - 50}`);
        process.exitCode = 1;
        return;
    }

    if (APPLY) {
        console.log('\nProssimo passo: npm run storage:verify-legacy');
    }
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
