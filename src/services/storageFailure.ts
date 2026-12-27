import { logger } from '../utils/logger';
import type { StorageErrorPolicyId, StorageProvider } from './storageProviders';

const log = logger('StorageFailure');

export type StorageFailureKind =
    | 'throttled'
    | 'temporary'
    | 'daily_cap'
    | 'capacity'
    | 'authentication'
    | 'permission'
    | 'bucket_missing'
    | 'invalid_request'
    | 'source_missing';

/**
 * What each reading means for the two decisions anyone downstream makes: try
 * again, or go and tell somebody.
 *
 * It was two booleans repeated at every `result(...)` call, which is how they
 * drifted: the same kind was written retryable in one branch and not in
 * another, and nothing compared them. A kind is the decision; this is the table
 * that says so once.
 */
const KIND_POLICY: Record<StorageFailureKind, { retryable: boolean; actionableByUser: boolean }> = {
    // Ends on its own, soon. Nobody needs to know.
    throttled: { retryable: true, actionableByUser: false },
    temporary: { retryable: true, actionableByUser: false },
    // Ends on its own, tonight. Worth saying so, because hours of silence
    // otherwise look exactly like a chronicle that will never arrive.
    daily_cap: { retryable: true, actionableByUser: false },
    // Someone has to delete something or raise a limit: still full tomorrow.
    capacity: { retryable: false, actionableByUser: true },
    authentication: { retryable: false, actionableByUser: true },
    permission: { retryable: false, actionableByUser: true },
    bucket_missing: { retryable: false, actionableByUser: true },
    invalid_request: { retryable: false, actionableByUser: true },
    source_missing: { retryable: false, actionableByUser: true },
};

export interface StorageFailure {
    kind: StorageFailureKind;
    retryable: boolean;
    actionableByUser: boolean;
    status: number | null;
    code: string;
    detail: string;
    retryAfterMs: number | null;
}

/**
 * One reading of one refusal.
 *
 * `match` is tested against `code|message` together, because providers put the
 * same fact in either half depending on the endpoint — Backblaze's native API
 * answers the code `transaction_cap_exceeded` and its S3-compatible endpoint
 * puts «Transaction cap exceeded» in the message with a generic code.
 */
export interface StorageErrorRule {
    match?: RegExp;
    /** Required alongside `match`, or on its own for a status that is unambiguous. */
    status?: number;
    kind: StorageFailureKind;
}

/**
 * What one provider says that the shared S3 vocabulary does not cover.
 *
 * Deliberately data rather than a function. Every one of these was a small
 * hand-written classifier with its own shape, which made them impossible to
 * compare: the Backblaze one had grown three careful rules and a comment
 * explaining a regression, and the others had one line each and no way to tell
 * whether that was a decision or an oversight. Written as rules, a thin policy
 * is visibly thin.
 */
export interface StorageErrorPolicy {
    /** Read before the shared rules; first match wins. */
    rules: StorageErrorRule[];
    /**
     * The zone whose midnight reopens a `daily_cap`.
     *
     * Absent when this provider has no daily allowance, and absence is load
     * bearing: a policy that does not know its own reset must not inherit
     * somebody else's clock. It waits out its own UTC day instead.
     */
    capResetZone?: string;
}

type ErrorShape = {
    name?: string;
    Code?: string;
    code?: string;
    message?: string;
    status?: number;
    statusCode?: number;
    $metadata?: { httpStatusCode?: number };
    $response?: { headers?: Record<string, string | string[] | undefined> };
};

function retryAfterMs(error: ErrorShape, now: number): number | null {
    const value = Object.entries(error.$response?.headers ?? {})
        .find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
    const raw = Array.isArray(value) ? value[0] : value;
    if (!raw) return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
    const date = Date.parse(raw);
    return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function shape(error: unknown, now: number) {
    const candidate = (error ?? {}) as ErrorShape;
    const status = candidate.$metadata?.httpStatusCode ?? candidate.statusCode ?? candidate.status ?? null;
    const code = String(candidate.Code ?? candidate.code ?? candidate.name ?? 'UnknownStorageError');
    const message = String(candidate.message ?? error ?? code);
    // The code and the status, kept in the text that gets stored.
    //
    // `archive_upload.failure_detail` is what somebody reads days later to find
    // out why an upload stopped, and the SDK's `message` is often the least
    // specific half of the answer — «Forbidden» with the code in a field that
    // this string was throwing away. Only added when they are not already in
    // there, so the common case does not read `AccessDenied: AccessDenied`.
    const prefix = [
        message.includes(code) ? null : code,
        status !== null && !message.includes(String(status)) ? `HTTP ${status}` : null,
    ].filter(Boolean).join(' ');
    const detail = (prefix ? `${prefix}: ${message}` : message).slice(0, 500);
    return { status, code, detail, marker: `${code}|${message}`, retryAfterMs: retryAfterMs(candidate, now) };
}

type Input = ReturnType<typeof shape>;

function result(input: Input, kind: StorageFailureKind): StorageFailure {
    return {
        kind,
        ...KIND_POLICY[kind],
        status: input.status,
        code: input.code,
        detail: input.detail,
        retryAfterMs: input.retryAfterMs,
    };
}

function apply(rules: StorageErrorRule[], input: Input): StorageFailure | null {
    for (const rule of rules) {
        if (rule.match && !rule.match.test(input.marker)) continue;
        if (rule.status !== undefined && input.status !== rule.status) continue;
        if (!rule.match && rule.status === undefined) continue;
        return result(input, rule.kind);
    }
    return null;
}

/**
 * The S3 vocabulary every one of these stores shares, in the order it has to be
 * read.
 *
 * Order carries the meaning: a credential refusal and a missing bucket both
 * arrive as a 403 or a 404 with a generic body, and reading them as
 * «permission» sends somebody to regenerate a key that was right. Whatever a
 * provider adds on top is read first, in its own policy.
 *
 * The additions past the original set are grounded in MinIO's own error table
 * (`cmd/api-errors.go`) and Garage's (`src/api/s3/error.rs` and its
 * `common_error.rs`), because those two are the stores a self-hosted table
 * actually runs and neither is covered by a vendor policy here.
 */
const COMMON_RULES: StorageErrorRule[] = [
    // `InvalidTokenId` is MinIO's spelling and was matched by nothing here, so a
    // session credential that had simply expired read as `permission` — not
    // retryable, and it flags the key.
    { match: /InvalidAccessKeyId|SignatureDoesNotMatch|InvalidSignature|TokenRefreshRequired|Unauthorized|InvalidTokenId|ExpiredToken|TokenExpired|AccountProblem/i, kind: 'authentication' },
    { status: 401, kind: 'authentication' },
    { match: /NoSuchBucket|InvalidBucketName|PermanentRedirect/i, kind: 'bucket_missing' },
    { status: 404, kind: 'bucket_missing' },
    // MinIO answers a rate problem with `SlowDownRead`/`SlowDownWrite` and a 503
    // rather than a plain `SlowDown`, which the substring match already covers.
    { match: /TooManyRequests|SlowDown|Throttl|RequestLimitExceeded/i, kind: 'throttled' },
    { status: 429, kind: 'throttled' },
    { match: /ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket/i, kind: 'temporary' },
    // Named as well as caught by status: Garage answers `ServiceUnavailable`
    // when the cluster cannot reach quorum, and a client that loses the status
    // on the way would otherwise read a passing node outage as a bad request.
    { match: /ServiceUnavailable|InternalError|RequestTimeout|OperationAborted/i, kind: 'temporary' },
    { match: /QuotaExceeded|InsufficientStorage|storage.*cap/i, kind: 'capacity' },
    // A refusal for exceeding an allowance, from a store with no policy of its
    // own. It has to come before `permission`, because most of them arrive as a
    // 403 and reading that as a revoked key sends somebody to replace a key that
    // works — the regression the Backblaze policy was written to end, fixed
    // until now for Backblaze alone.
    //
    // Deliberately `throttled` and not `daily_cap`: whether an allowance reopens
    // tonight or on the first of the month is knowledge about the provider, not
    // about the sentence it wrote, and `daily_cap` commits the retry to an hour
    // we would be guessing. Backing off exponentially is right whenever the
    // reset is unknown, and costs one wasted call instead of a wrong clock.
    { match: /(cap|limit|allowance)[ _]?(exceeded|reached)|exceeded.*(cap|limit)/i, kind: 'throttled' },
    // The client's clock, not its rights. Reading it as `permission` blamed the
    // key; it is the one 403 that regenerating a key cannot fix.
    { match: /RequestTimeTooSkewed/i, kind: 'invalid_request' },
    { match: /AccessDenied|AllAccessDisabled|Forbidden/i, kind: 'permission' },
    { status: 403, kind: 'permission' },
];

const POLICIES: Record<StorageErrorPolicyId, StorageErrorPolicy> = {
    /**
     * B2 refuses on three caps, all of them a 403, none of them a revoked key
     * or a bad bucket — and they do not mean the same thing:
     *
     *   storage_cap_exceeded      the bucket is full. Still full tomorrow:
     *                             `capacity`, and somebody has to raise the cap
     *                             or delete something.
     *   download_cap_exceeded     the bandwidth cap. Clears at the reset.
     *   transaction_cap_exceeded  the Class B (downloads, HEADs) or Class C
     *                             (listings) cap. Clears at the reset.
     *
     * Matched with a space as well as an underscore: the native API answers
     * `transaction_cap_exceeded`, the S3-compatible endpoint spells the same
     * refusal `Transaction cap exceeded` in the message, and the pattern that
     * only knew the underscore never fired on the endpoint we actually use.
     *
     * Backblaze documents the daily counter reset at 00:00 GMT.
     */
    backblaze: {
        capResetZone: 'UTC',
        rules: [
            { match: /storage[ _]cap[ _]exceeded/i, kind: 'capacity' },
            { match: /cap[ _]exceeded/i, kind: 'daily_cap' },
            { match: /SlowDown/i, kind: 'throttled' },
            { status: 503, kind: 'throttled' },
        ],
    },
    /**
     * R2 has no daily allowance to exhaust — its free tier meters and then
     * bills, it does not shut — so no reset zone, and the numeric codes are the
     * only reading the shared rules cannot make.
     */
    r2: {
        rules: [
            { match: /\b10058\b|TooManyRequests/i, kind: 'throttled' },
            { match: /\b(10001|10043)\b/i, kind: 'temporary' },
        ],
    },
    /** Answers a rate problem as a 503 whose message is the actual signal. */
    scaleway: {
        rules: [
            { match: /Too ?Many ?Requests|reduce your request rate/i, kind: 'throttled' },
        ],
    },
    /** Its limits are per-tenancy and monthly: exceeding one needs a person. */
    oracle: {
        rules: [
            { match: /TooManyRequests/i, kind: 'throttled' },
            { match: /QuotaExceeded|LimitExceeded/i, kind: 'capacity' },
        ],
    },
    aws: {
        rules: [
            { match: /SlowDown|Throttl|RequestLimitExceeded/i, kind: 'throttled' },
        ],
    },
    /**
     * Everything unlisted, which in practice means self-hosted: MinIO, Garage,
     * Ceph. Nothing here, on purpose — what they answer is the shared S3
     * vocabulary, so the work of supporting them belongs in `COMMON_RULES`
     * where every provider gets it, not in a policy only they read.
     */
    'generic-s3': { rules: [] },
};

/**
 * Refusals nobody here has a reading for, announced once each.
 *
 * The last branch below answers `temporary`, which means «retry forever» — the
 * safest guess and the quietest one. A provider that starts refusing in a new
 * way would be retried around the clock with nothing in the log naming it, and
 * the first anyone would know is a table asking where its session went. Said
 * out loud instead, once per distinct code so a storm is one line and not ten
 * thousand.
 */
const reportedUnknown = new Set<string>();

export function classifyStorageFailure(
    provider: Pick<StorageProvider, 'errorPolicy'>,
    error: unknown,
    now = Date.now(),
): StorageFailure {
    const input = shape(error, now);
    const policy = POLICIES[provider.errorPolicy];
    if (!policy) {
        // A provider id with no policy is a registry edit that forgot this file.
        log.error(`No error policy for storage provider «${provider.errorPolicy}»; reading its refusals as a plain S3 store.`);
    }
    const matched = apply((policy ?? POLICIES['generic-s3']).rules, input) ?? apply(COMMON_RULES, input);
    if (matched) return matched;

    // Anything left with a server status is the server's problem and worth
    // retrying; anything left with a client status is ours and is not.
    const kind: StorageFailureKind = input.status !== null && input.status >= 400 && input.status < 500
        ? 'invalid_request'
        : 'temporary';

    const signature = `${provider.errorPolicy}|${input.code}|${input.status ?? '-'}`;
    if (!reportedUnknown.has(signature)) {
        reportedUnknown.add(signature);
        log.warn(
            `Unrecognised ${provider.errorPolicy} refusal, read as «${kind}»: ${input.detail}. `
            + `If this repeats, it wants a rule in storageFailure.ts rather than a blind retry.`,
        );
    }
    return result(input, kind);
}

function nextCapReset(now: number, policyId: StorageErrorPolicyId): number {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: POLICIES[policyId]?.capResetZone ?? 'UTC', hour12: false,
        hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(now));
    const at = (type: string) => Number(parts.find(part => part.type === type)?.value ?? '0');
    const elapsedMs = ((at('hour') % 24) * 3_600 + at('minute') * 60 + at('second')) * 1_000;
    return now + (86_400_000 - elapsedMs);
}

export function nextStorageRetryAt(
    failure: StorageFailure,
    attempts: number,
    policy: { baseMs: number; maxMs: number; jitter: number; errorPolicy?: StorageErrorPolicyId },
    now = Date.now(),
    random = Math.random,
): number {
    if (failure.kind === 'daily_cap') {
        return Math.max(nextCapReset(now, policy.errorPolicy ?? 'generic-s3'),
            now + (failure.retryAfterMs ?? 0))
            + Math.round(random() * Math.min(policy.baseMs, 60_000));
    }
    if (failure.retryAfterMs !== null) return now + Math.max(1_000, failure.retryAfterMs);
    const exponent = Math.max(0, Math.min(30, attempts - 1));
    const capped = Math.min(policy.maxMs, policy.baseMs * (2 ** exponent));
    return now + Math.max(1_000, Math.round(capped * (1 - policy.jitter * random())));
}
