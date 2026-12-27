import { classifyStorageFailure, nextStorageRetryAt } from '../../../src/services/storageFailure';

describe('provider-specific storage failure policy', () => {
    it('treats a Backblaze daily cap as retryable, not as a bad key', () => {
        const error = Object.assign(new Error('daily cap_exceeded'), {
            code: 'cap_exceeded', statusCode: 403,
        });
        const failure = classifyStorageFailure({ errorPolicy: 'backblaze' }, error);

        expect(failure).toMatchObject({ kind: 'daily_cap', retryable: true, actionableByUser: false });
    });

    it('keeps a genuine Backblaze permission error blocked for user action', () => {
        const error = Object.assign(new Error('AccessDenied'), { code: 'AccessDenied', statusCode: 403 });
        expect(classifyStorageFailure({ errorPolicy: 'backblaze' }, error)).toMatchObject({
            kind: 'permission', retryable: false, actionableByUser: true,
        });
    });

    it('reads AWS SDK status metadata and honours Retry-After', () => {
        const error = Object.assign(new Error('SlowDown'), {
            name: 'SlowDown',
            $metadata: { httpStatusCode: 503 },
            $response: { headers: { 'retry-after': '12' } },
        });
        const failure = classifyStorageFailure({ errorPolicy: 'aws' }, error, 1_000);
        expect(failure).toMatchObject({ kind: 'throttled', retryable: true, retryAfterMs: 12_000 });
        expect(nextStorageRetryAt(failure, 1, { baseMs: 30_000, maxMs: 900_000, jitter: 0 }, 1_000))
            .toBe(13_000);
    });

    it('honours Backblaze Retry-After on 429 even with a capitalized header', () => {
        const failure = classifyStorageFailure({ errorPolicy: 'backblaze' }, Object.assign(
            new Error('Too Many Requests'), {
                $metadata: { httpStatusCode: 429 },
                $response: { headers: { 'Retry-After': '45' } },
            },
        ), 1_000);
        expect(failure).toMatchObject({ kind: 'throttled', retryable: true, retryAfterMs: 45_000 });
        expect(nextStorageRetryAt(failure, 1, {
            baseMs: 30_000, maxMs: 900_000, jitter: 0, errorPolicy: 'backblaze',
        }, 1_000)).toBe(46_000);
    });

    it('separates a provider being busy from a provider refusing, across the registry', () => {
        // One row per provider, because the wire protocol is shared and the
        // semantics are not: the same 403 is a daily cap on B2 and a revoked key
        // everywhere else, and only one of the two is worth retrying.
        const cases: Array<[Parameters<typeof classifyStorageFailure>[0]['errorPolicy'], unknown, string, boolean]> = [
            ['r2', Object.assign(new Error('10058: too many requests'), { code: '10058' }), 'throttled', true],
            ['r2', Object.assign(new Error('InternalError'), { name: 'InternalError' }), 'temporary', true],
            ['scaleway', Object.assign(new Error('Too Many Requests'), { statusCode: 429 }), 'throttled', true],
            ['oracle', Object.assign(new Error('QuotaExceeded'), { code: 'QuotaExceeded' }), 'capacity', false],
            ['oracle', Object.assign(new Error('TooManyRequests'), { statusCode: 429 }), 'throttled', true],
            ['aws', Object.assign(new Error('ServiceUnavailable'), { $metadata: { httpStatusCode: 503 } }), 'temporary', true],
            ['generic-s3', Object.assign(new Error('NoSuchBucket'), { Code: 'NoSuchBucket' }), 'bucket_missing', false],
            ['generic-s3', Object.assign(new Error('InvalidAccessKeyId'), { Code: 'InvalidAccessKeyId' }), 'authentication', false],
            ['generic-s3', Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }), 'temporary', true],
            ['generic-s3', Object.assign(new Error('EntityTooLarge'), { statusCode: 413 }), 'invalid_request', false],
        ];

        for (const [errorPolicy, error, kind, retryable] of cases) {
            expect([errorPolicy, classifyStorageFailure({ errorPolicy }, error)])
                .toEqual([errorPolicy, expect.objectContaining({ kind, retryable })]);
        }
    });

    it('never answers «permanent» to something it does not recognise', () => {
        // An unknown failure keeps the file and keeps trying. The opposite
        // default would throw away audio over a provider's new error string.
        expect(classifyStorageFailure({ errorPolicy: 'generic-s3' }, new Error('wat')))
            .toMatchObject({ kind: 'temporary', retryable: true });
    });

    it('backs off exponentially and stops at the configured ceiling', () => {
        const failure = classifyStorageFailure(
            { errorPolicy: 'generic-s3' },
            Object.assign(new Error('SlowDown'), { Code: 'SlowDown' }),
        );
        const policy = { baseMs: 30_000, maxMs: 900_000, jitter: 0 };

        expect(nextStorageRetryAt(failure, 1, policy, 0, () => 0)).toBe(30_000);
        expect(nextStorageRetryAt(failure, 4, policy, 0, () => 0)).toBe(240_000);
        expect(nextStorageRetryAt(failure, 40, policy, 0, () => 0)).toBe(900_000);
    });

    // Backblaze documents a daily reset at 00:00 GMT. The previous Pacific
    // clock delayed recoverable uploads by seven or eight unnecessary hours.
    it('schedules Backblaze cap recovery after the next GMT reset', () => {
        const now = Date.parse('2026-09-08T18:00:00.000Z');
        const failure = classifyStorageFailure(
            { errorPolicy: 'backblaze' },
            Object.assign(new Error('transaction_cap_exceeded'), { status: 403 }),
            now,
        );
        expect(nextStorageRetryAt(
            failure, 7,
            { baseMs: 30_000, maxMs: 900_000, jitter: 0.25, errorPolicy: 'backblaze' },
            now, () => 0,
        )).toBe(Date.parse('2026-09-09T00:00:00.000Z'));
    });

    it('waits beyond midnight when a daily cap explicitly asks for longer', () => {
        const now = Date.parse('2026-09-08T23:50:00.000Z');
        const failure = classifyStorageFailure({ errorPolicy: 'backblaze' }, Object.assign(
            new Error('transaction_cap_exceeded'), {
                status: 403, $response: { headers: { 'Retry-After': '1200' } },
            },
        ), now);
        expect(nextStorageRetryAt(failure, 1, {
            baseMs: 30_000, maxMs: 900_000, jitter: 0, errorPolicy: 'backblaze',
        }, now, () => 0)).toBe(Date.parse('2026-09-09T00:10:00.000Z'));
    });

    // The zone belongs to the provider that declared the cap, not to the module.
    // It was one constant, correct only because Backblaze was the only policy
    // that ever returned `daily_cap` — so the next provider to declare one would
    // have waited for somebody else's midnight, in a branch nobody would look at.
    it('waits out its own UTC day for a provider with no reset of its own', () => {
        const now = Date.parse('2026-09-08T18:00:00.000Z');
        const failure = classifyStorageFailure(
            { errorPolicy: 'backblaze' },
            Object.assign(new Error('transaction_cap_exceeded'), { status: 403 }),
            now,
        );
        expect(nextStorageRetryAt(
            failure, 7,
            { baseMs: 30_000, maxMs: 900_000, jitter: 0.25, errorPolicy: 'generic-s3' },
            now, () => 0,
        )).toBe(Date.parse('2026-09-09T00:00:00.000Z'));
    });

    /**
     * An allowance refusal from a store with no policy of its own — MinIO,
     * Garage, anything self-hosted — used to fall through to `permission`, which
     * is not retryable and flags the credential. That is the regression the
     * Backblaze policy was written to end, fixed until now only for Backblaze.
     *
     * `throttled` rather than `daily_cap` on purpose: whether the allowance
     * resets tonight or on the first of the month is knowledge about the
     * provider, and `daily_cap` would commit the retry to an hour we guessed.
     */
    it.each([
        'Transaction cap exceeded',
        'Monthly limit exceeded',
    ])('reads «%s» as something to wait out, not a revoked key', (message) => {
        const error = Object.assign(new Error(message), { statusCode: 403 });
        expect(classifyStorageFailure({ errorPolicy: 'generic-s3' }, error))
            .toMatchObject({ kind: 'throttled', retryable: true, actionableByUser: false });
    });

    // «Quota» already means something else here, and deliberately so: the S3
    // code `QuotaExceeded` is a full bucket, which is `capacity` — not
    // retryable, and somebody has to delete something or raise the limit.
    it('keeps a full bucket apart from an allowance that reopens', () => {
        const error = Object.assign(new Error('QuotaExceeded'), { statusCode: 403 });
        expect(classifyStorageFailure({ errorPolicy: 'generic-s3' }, error))
            .toMatchObject({ kind: 'capacity', retryable: false, actionableByUser: true });
    });

    it('still reads a plain refusal as a permission problem', () => {
        const error = Object.assign(new Error('AccessDenied'), { statusCode: 403 });
        expect(classifyStorageFailure({ errorPolicy: 'generic-s3' }, error))
            .toMatchObject({ kind: 'permission', retryable: false });
    });

    // The message spelling the S3-compatible endpoint actually returns. The
    // pattern that only knew the underscore read this as `permission`, which is
    // not retryable — the cap looked like a revoked key until somebody looked.
    it('recognises the spaced spelling the S3-compatible endpoint returns', () => {
        const error = Object.assign(new Error('Transaction cap exceeded'), { statusCode: 403 });
        expect(classifyStorageFailure({ errorPolicy: 'backblaze' }, error))
            .toMatchObject({ kind: 'daily_cap', retryable: true, actionableByUser: false });
    });

    // A storage cap is a full bucket: it does not clear at midnight, and telling
    // the table to wait for a reset that never comes is worse than saying so.
    it('keeps a storage cap out of the daily-cap path', () => {
        const error = Object.assign(new Error('Storage cap exceeded'), { statusCode: 403 });
        expect(classifyStorageFailure({ errorPolicy: 'backblaze' }, error))
            .toMatchObject({ kind: 'capacity', retryable: false, actionableByUser: true });
    });
});

/**
 * Self-hosted stores have no vendor policy and are what a table running its own
 * hardware actually points at. Every reading below comes from the projects' own
 * error tables — MinIO's `cmd/api-errors.go`, Garage's `src/api` errors — not
 * from a guess about what an S3 clone probably says.
 */
describe('a store with no policy of its own', () => {
    const generic = (error: unknown) => classifyStorageFailure({ errorPolicy: 'generic-s3' }, error);

    it.each([
        // MinIO answers a rate problem with these rather than a plain SlowDown.
        ['SlowDownRead', 503, 'throttled'],
        ['SlowDownWrite', 503, 'throttled'],
        // Garage says this when the cluster cannot reach quorum: a node is down,
        // not a bucket gone.
        ['ServiceUnavailable', 503, 'temporary'],
        ['InternalError', 500, 'temporary'],
        ['RequestTimeout', 503, 'temporary'],
        // An expired session credential. Matched by nothing before, so it fell
        // to `permission` — which does not retry and blames the key.
        ['InvalidTokenId', 403, 'authentication'],
        // The client's clock. The one 403 that regenerating a key cannot fix.
        ['RequestTimeTooSkewed', 403, 'invalid_request'],
        // MinIO's full bucket: somebody has to delete something.
        ['XMinioAdminBucketQuotaExceeded', 400, 'capacity'],
        ['AccessDenied', 403, 'permission'],
        ['NoSuchBucket', 404, 'bucket_missing'],
    ])('reads %s as %s', (code, status, kind) => {
        expect(generic(Object.assign(new Error(code), { Code: code, statusCode: status })))
            .toMatchObject({ kind });
    });

    it('never leaves a retryable refusal flagging the credential', () => {
        // The property that matters downstream: `flagTenantStorageFailure` marks
        // the key only for authentication and permission, so anything retryable
        // reaching those kinds would take a working bucket offline.
        for (const code of ['SlowDownRead', 'ServiceUnavailable', 'RequestTimeout', 'Transaction cap exceeded']) {
            const failure = generic(Object.assign(new Error(code), { Code: code, statusCode: 503 }));
            expect(failure.retryable).toBe(true);
            expect(['authentication', 'permission']).not.toContain(failure.kind);
        }
    });
});

describe('what a kind means downstream', () => {
    // These two booleans used to be written by hand at every branch, which is
    // how the same kind came out retryable in one place and not in another.
    it.each([
        ['throttled', true, false],
        ['temporary', true, false],
        ['daily_cap', true, false],
        ['capacity', false, true],
        ['authentication', false, true],
        ['permission', false, true],
        ['bucket_missing', false, true],
    ])('%s is retryable=%s actionable=%s wherever it is produced', (kind, retryable, actionable) => {
        const samples: Record<string, unknown> = {
            throttled: Object.assign(new Error('SlowDown'), { statusCode: 503 }),
            temporary: Object.assign(new Error('InternalError'), { statusCode: 500 }),
            daily_cap: Object.assign(new Error('transaction_cap_exceeded'), { statusCode: 403 }),
            capacity: Object.assign(new Error('storage_cap_exceeded'), { statusCode: 403 }),
            authentication: Object.assign(new Error('InvalidAccessKeyId'), { statusCode: 403 }),
            permission: Object.assign(new Error('AccessDenied'), { statusCode: 403 }),
            bucket_missing: Object.assign(new Error('NoSuchBucket'), { statusCode: 404 }),
        };
        const failure = classifyStorageFailure({ errorPolicy: 'backblaze' }, samples[kind]);
        expect(failure.kind).toBe(kind);
        expect(failure.retryable).toBe(retryable);
        expect(failure.actionableByUser).toBe(actionable);
    });
});

/**
 * The last branch of the classifier answers «temporary», which means retry
 * forever. It is the safest guess and the quietest one: a provider that starts
 * refusing in a new way would be retried around the clock with nothing in the
 * log naming it, and the first anyone would know is a table asking where its
 * session went.
 */
describe('a refusal nobody has a reading for', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    afterEach(() => warn.mockClear());
    afterAll(() => warn.mockRestore());

    it('says so, once, naming the code and the provider', () => {
        const error = Object.assign(new Error('the flux capacitor is on fire'), {
            Code: 'FluxCapacitorFault', statusCode: 418,
        });

        const failure = classifyStorageFailure({ errorPolicy: 'scaleway' }, error);
        expect(failure.kind).toBe('invalid_request');

        const said = warn.mock.calls.map(call => String(call[0])).join('\n');
        expect(said).toContain('scaleway');
        expect(said).toContain('FluxCapacitorFault');

        // Once per distinct code: a storm has to be one line, not ten thousand.
        warn.mockClear();
        classifyStorageFailure({ errorPolicy: 'scaleway' }, error);
        expect(warn).not.toHaveBeenCalled();
    });

    it('keeps the code and the status in the text that gets stored', () => {
        // `archive_upload.failure_detail` is what somebody reads days later, and
        // an SDK message is often the least specific half of the answer.
        const failure = classifyStorageFailure(
            { errorPolicy: 'generic-s3' },
            Object.assign(new Error('Forbidden'), { Code: 'AccountProblem', statusCode: 403 }),
        );
        expect(failure.detail).toContain('AccountProblem');
        expect(failure.detail).toContain('403');
    });

    it('does not repeat a code that is already in the message', () => {
        const failure = classifyStorageFailure(
            { errorPolicy: 'generic-s3' },
            Object.assign(new Error('NoSuchBucket'), { Code: 'NoSuchBucket', statusCode: 404 }),
        );
        expect(failure.detail).not.toMatch(/NoSuchBucket.*NoSuchBucket/);
    });
});
