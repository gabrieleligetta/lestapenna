/**
 * The system bucket, and where its absence is allowed to bite.
 *
 * The rule it enforces: the OCI bucket is the instance's own — the reports and
 * the database backups — and no table's data belongs in it beyond whatever is
 * inside a snapshot. What is tested here is that the *check* sits where it
 * costs the right person something: at boot, where it is cheap to fix, and not
 * at config load, where it would stop every `ts-node` script that has nothing
 * to do with storage.
 */

import { assertSystemStorage, config } from '../../../src/config';

const originalDriver = config.reportsStorage.driver;
const originalBucket = config.reportsStorage.bucketName;

afterEach(() => {
    config.reportsStorage.driver = originalDriver;
    config.reportsStorage.bucketName = originalBucket;
});

describe('assertSystemStorage', () => {
    it('refuses to boot an OCI instance with no system bucket', () => {
        // Not at the first report: by then the one somebody just wrote is gone,
        // and the nightly backup has been skipping for however long.
        config.reportsStorage.driver = 'oci';
        config.reportsStorage.bucketName = null;

        expect(() => assertSystemStorage()).toThrow(/OCI_BUCKET_NAME/);
    });

    it('says what the bucket is for, and what it must not be', () => {
        config.reportsStorage.driver = 'oci';
        config.reportsStorage.bucketName = null;

        expect(() => assertSystemStorage()).toThrow(/must not be one any table uses/);
    });

    it('is satisfied once there is one', () => {
        config.reportsStorage.driver = 'oci';
        config.reportsStorage.bucketName = 'lestapenna-system';

        expect(() => assertSystemStorage()).not.toThrow();
    });

    it('says nothing when the instance keeps its reports locally', () => {
        // The test suite and an opted-in development machine. Neither has a
        // bucket, and neither should be told to get one.
        config.reportsStorage.driver = 'local';
        config.reportsStorage.bucketName = null;

        expect(() => assertSystemStorage()).not.toThrow();
    });

    it('does not fire merely by importing the config', () => {
        // The regression this replaced: the check used to throw at module load,
        // so `npm run openapi:generate` — which touches no bucket at all —
        // could not run on a machine without the variable.
        expect(config.reportsStorage).toBeDefined();
        expect(config.oci.bucketName).toBeDefined();
    });
});
