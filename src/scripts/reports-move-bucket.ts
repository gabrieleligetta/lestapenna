/**
 * Copies reports from one bucket into another, renumbered from the end of the
 * destination, screenshots included.
 *
 * Written the day the two queues were merged: dev used to fall back to its own
 * bucket, so both sides had a `reports/000001.json` and an id identified
 * nothing. The three filed on the dev side were moved into the shared queue as
 * 62, 63 and 64, each with a line in `statusHistory` saying where it came from.
 *
 * It COPIES: the source objects are left exactly where they are, so a move that
 * turns out wrong is undone by running it the other way round rather than by
 * hoping there was a backup.
 *
 * Reads the OCI credentials from the environment and takes both bucket names as
 * arguments, because a script that resolves its own destination from the config
 * can only ever copy in the direction that config happens to point.
 *
 *   npx ts-node -r dotenv/config src/scripts/reports-move-bucket.ts <from> <to>
 */
import { S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';

const from = process.argv[2];
const to = process.argv[3];

const s3 = new S3Client({
    region: process.env.OCI_REGION,
    endpoint: process.env.OCI_ENDPOINT,
    forcePathStyle: true,
    credentials: {
        accessKeyId: process.env.OCI_ACCESS_KEY_ID!,
        secretAccessKey: process.env.OCI_SECRET_ACCESS_KEY!,
    },
});

async function listReportIds(bucket: string): Promise<string[]> {
    const ids: string[] = [];
    let token: string | undefined;
    do {
        const page = await s3.send(new ListObjectsV2Command({
            Bucket: bucket, Prefix: 'reports/', ContinuationToken: token,
        }));
        for (const object of page.Contents ?? []) {
            const match = object.Key?.match(/^reports\/(\d{6})\.json$/);
            if (match) ids.push(match[1]);
        }
        token = page.NextContinuationToken;
    } while (token);
    return ids.sort();
}

async function body(bucket: string, key: string): Promise<Buffer> {
    const answer = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return Buffer.from(await answer.Body!.transformToByteArray());
}

async function main(): Promise<void> {
    const sourceIds = await listReportIds(from);
    const targetIds = await listReportIds(to);
    let next = targetIds.reduce((max, id) => Math.max(max, Number.parseInt(id, 10)), 0);

    for (const sourceId of sourceIds) {
        next += 1;
        const id = String(next).padStart(6, '0');
        const report = JSON.parse((await body(from, `reports/${sourceId}.json`)).toString('utf8'));

        // The screenshot travels first: a report pointing at an object that is
        // not there yet is worse than one that arrives a second late.
        if (report.screenshot) {
            for (const field of ['objectKey', 'thumbnailKey'] as const) {
                const key: string | undefined = report.screenshot[field];
                if (!key) continue;
                const moved = key.replace(`reports/${sourceId}/`, `reports/${id}/`);
                await s3.send(new PutObjectCommand({
                    Bucket: to, Key: moved, Body: await body(from, key), ContentType: 'image/webp',
                }));
                report.screenshot[field] = moved;
            }
        }

        report.number = next;
        report.id = id;
        report.updatedAt = Date.now();
        report.statusHistory = [...(report.statusHistory ?? []), {
            status: report.status,
            at: Date.now(),
            by: 'agent',
            note: `Moved from the dev bucket ${from} (was #${sourceId}) into the shared queue.`,
        }];

        await s3.send(new PutObjectCommand({
            Bucket: to,
            Key: `reports/${id}.json`,
            Body: Buffer.from(JSON.stringify(report, null, 2), 'utf8'),
            ContentType: 'application/json; charset=utf-8',
            CacheControl: 'no-store',
        }));
        console.log(`#${sourceId} → #${id} (${report.status})`);
    }
}

main().then(() => process.exit(0), (error) => {
    console.error('Migration failed:', error);
    process.exit(1);
});
