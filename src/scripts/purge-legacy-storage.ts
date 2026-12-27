/**
 * Step three of three: **delete the originals from the system bucket.**
 *
 *   npm run storage:purge-legacy                # dry run: says what it would remove
 *   npm run storage:purge-legacy -- --apply     # removes it
 *
 * The one command here that destroys something, which is why it is its own
 * command and why it is a dry run by default.
 *
 * **It re-checks every object itself.** Not because step two is untrusted, but
 * because time passes between the two and a check that happened earlier is not
 * the same as a check that happens now: an object is removed only after this
 * process has confirmed, in this run, that the table's own bucket holds it at
 * the same size. Run out of order, or run alone, it is still safe — it simply
 * refuses everything it cannot account for.
 */

import { config } from '../config';
import { initDatabase } from '../db/schema';
import { guildsWithStorage } from '../services/tenantStorage';
import {
    checkArrived,
    deleteSource,
    listLegacyObjects,
    tenantStorageOrThrow,
} from '../services/legacyStorageMigration';
import { forEachGuild, formatGb, targetGuilds } from './legacyStorageCli';

const APPLY = process.argv.includes('--apply');

async function main(): Promise<void> {
    initDatabase();

    if (!config.oci.bucketName && !config.mediaStorage.bucketName) {
        console.log('Nessun bucket legacy configurato: niente da rimuovere.');
        return;
    }

    const guilds = targetGuilds(guildsWithStorage());
    if (guilds.length === 0) return;

    console.log(APPLY
        ? '⚠️  RIMOZIONE DAL BUCKET DI SISTEMA. Solo ciò che risulta arrivato e integro.'
        : 'Prova a vuoto. Niente viene rimosso. Aggiungi --apply per rimuovere davvero.');

    let removed = 0;
    let bytes = 0;
    const refused: string[] = [];
    const failures: string[] = [];

    await forEachGuild(guilds, async (guildId) => {
        const storage = tenantStorageOrThrow(guildId);
        const objects = await listLegacyObjects(guildId);

        for (const object of objects) {
            const check = await checkArrived(storage, object);
            if (check.state !== 'arrived') {
                // Kept. An object nobody can account for is the one thing that
                // must survive a command whose job is to delete.
                refused.push(`${object.key}: ${check.state}`);
                continue;
            }

            if (!APPLY) {
                removed++;
                bytes += object.size;
                continue;
            }

            try {
                await deleteSource(object);
                removed++;
                bytes += object.size;
            } catch (error) {
                failures.push(`${object.key}: ${(error as Error).message}`);
            }
        }
    }, failures);

    console.log(`\n${APPLY ? 'Rimossi' : 'Da rimuovere'}: ${removed} oggetti, ${formatGb(bytes)}.`);

    if (refused.length > 0) {
        console.error(`\n⚠️  ${refused.length} NON rimossi perché non risultano arrivati:`);
        for (const entry of refused.slice(0, 50)) console.error(`   ${entry}`);
        if (refused.length > 50) console.error(`   … e altri ${refused.length - 50}`);
        console.error('\nRilancia storage:migrate-legacy -- --apply e poi storage:verify-legacy.');
        process.exitCode = 1;
    }

    if (failures.length > 0) {
        console.error(`\n⚠️  ${failures.length} errori durante la rimozione:`);
        for (const failure of failures.slice(0, 50)) console.error(`   ${failure}`);
        process.exitCode = 1;
    }

    if (APPLY && refused.length === 0 && failures.length === 0) {
        console.log(
            '\nFatto. Quando storage:verify-legacy non trova più niente, togli '
            + 'OCI_BUCKET_NAME e OCI_MEDIA_BUCKET_NAME dal .env.',
        );
    }
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
