/**
 * Says which bucket the reports scripts are actually talking to, and which
 * report ids are in it.
 *
 * The question is not idle. The reports bucket is `OCI_REPORTS_BUCKET_NAME`
 * falling back to `OCI_BUCKET_NAME`, so a checkout's own `.env` sends reports to
 * that machine's system bucket unless somebody set the first variable — which
 * production does and a local `.env` does not. The two sequences are therefore
 * separate and BOTH START AT 000001: `reports/000001.json` is a real user's
 * report in production and a throwaway from this morning's local test here.
 * Reading one while believing it is the other is a full afternoon.
 *
 * Read-only: it lists keys and prints them. Talks to nothing but the bucket.
 *
 *   npm run reports:bucket
 *   DOTENV_CONFIG_PATH=.env.prod.clean npx ts-node -r dotenv/config src/scripts/reports-bucket.ts
 */
import { ReportsStorage } from '../services/reportsStorage';
import { config } from '../config';

async function main(): Promise<void> {
    const keys = await new ReportsStorage().list('reports/');
    const ids = keys
        .map((key) => key.match(/^reports\/(\d{6})\.json$/)?.[1])
        .filter((id): id is string => id !== undefined)
        .sort();

    console.log(`driver: ${config.reportsStorage.driver}`);
    console.log(`bucket: ${config.reportsStorage.bucketName ?? config.reportsStorage.localDirectory}`);
    console.log(`origin written on new reports: ${config.reportsStorage.origin}`);
    console.log(ids.length === 0
        ? 'reports: none'
        : `reports: ${ids.length}, from ${ids[0]} to ${ids[ids.length - 1]}`);
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error('Failed to inspect the reports bucket:', error);
        process.exit(1);
    });
