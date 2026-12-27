/**
 * Step two of three: **verify**. Reads only, changes nothing.
 *
 *   npm run storage:verify-legacy
 *   npm run storage:verify-legacy -- --guild 123
 *
 * It exists so that the deletion in step three is a decision somebody makes
 * after looking, rather than something that already happened by the time the
 * first command finished. Every object still on the system bucket is checked
 * against the table's own: is it there, and is it the same size.
 *
 * It also checks the database, because the object store cannot: a reference row
 * still naming a key with no guild in it is a picture the app will look for on
 * the wrong bucket, and that failure is silent — a missing picture raises
 * nothing at all.
 *
 * Exit code is non-zero when anything is unaccounted for, so it can gate the
 * purge in a script as well as in a person's head.
 */

import { config } from '../config';
import { initDatabase } from '../db/schema';
import { guildsWithStorage } from '../services/tenantStorage';
import {
    checkArrived,
    danglingReferences,
    listLegacyObjects,
    tenantStorageOrThrow,
} from '../services/legacyStorageMigration';
import { forEachGuild, formatGb, targetGuilds } from './legacyStorageCli';

async function main(): Promise<void> {
    initDatabase();

    if (!config.oci.bucketName && !config.mediaStorage.bucketName) {
        console.log('Nessun bucket legacy configurato: niente da verificare.');
        return;
    }

    const guilds = targetGuilds(guildsWithStorage());
    if (guilds.length === 0) return;

    let arrived = 0;
    let arrivedBytes = 0;
    const missing: string[] = [];
    const mismatched: string[] = [];
    const dangling: string[] = [];
    const failures: string[] = [];

    await forEachGuild(guilds, async (guildId) => {
        const storage = tenantStorageOrThrow(guildId);
        const objects = await listLegacyObjects(guildId);

        for (const object of objects) {
            const check = await checkArrived(storage, object);
            if (check.state === 'arrived') {
                arrived++;
                arrivedBytes += object.size;
            } else if (check.state === 'missing') {
                missing.push(`${object.sourceBucket}/${object.key}`);
            } else {
                mismatched.push(
                    `${object.key}: origine ${object.size} byte, destinazione ${check.found}`,
                );
            }
        }

        dangling.push(...danglingReferences(guildId).map(key => `${guildId}: ${key}`));
        console.log(`  ${objects.length} oggetti ancora sul bucket di sistema`);
    }, failures);

    console.log(`\nArrivati e integri: ${arrived} (${formatGb(arrivedBytes)}).`);
    console.log(`Non arrivati: ${missing.length}. Dimensione diversa: ${mismatched.length}.`);
    console.log(`Righe che puntano ancora a una chiave senza gilda: ${dangling.length}.`);

    for (const [label, list] of [
        ['NON ARRIVATI', missing],
        ['DIMENSIONE DIVERSA', mismatched],
        ['RIGHE DA RIPUNTARE', dangling],
        ['ERRORI', failures],
    ] as const) {
        if (list.length === 0) continue;
        console.error(`\n⚠️  ${label}:`);
        for (const entry of list.slice(0, 50)) console.error(`   ${entry}`);
        if (list.length > 50) console.error(`   … e altri ${list.length - 50}`);
    }

    if (missing.length || mismatched.length || dangling.length || failures.length) {
        console.error('\nNON procedere con storage:purge-legacy. Rilancia prima storage:migrate-legacy -- --apply.');
        process.exitCode = 1;
        return;
    }

    if (arrived === 0) {
        console.log('\nNiente da verificare: il bucket di sistema non ha più dati dei tavoli.');
        return;
    }

    console.log('\nTutto verificato. Prossimo passo: npm run storage:purge-legacy');
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
