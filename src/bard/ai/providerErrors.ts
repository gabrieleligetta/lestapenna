import type { AIProvider } from '../../config';

/**
 * Classification of AI provider errors.
 *
 * Under BYOK the difference between "slow down" and "you have run out of
 * credit" is not a nuance: it is the difference between retrying in ten seconds
 * and retrying forever for nothing. `isRetryableNetworkError` treats every 429
 * as transient, which is right for a rate limit and wrong for an exhausted
 * quota. Gemini's free daily request cap does heal at the next Pacific midnight;
 * a zero quota or an unrecognised exhausted account still needs the user.
 *
 * The signatures differ per provider and are not interchangeable:
 *  - OpenAI uses **429** for both the rate limit and the exhausted quota, and
 *    distinguishes them only with `code: 'insufficient_quota'`;
 *  - Anthropic uses **400** with type `credit_balance_too_low`, which however
 *    also covers "the model requires a higher tier": the message to the user
 *    has to stay honest about that ambiguity;
 *  - Gemini uses 429 `RESOURCE_EXHAUSTED` for the rate limit and 403 with
 *    billing references when the account is not a paying one.
 */

export type ProviderErrorKind =
    /** Key missing, revoked or malformed. Retrying is pointless. */
    | 'AUTH_FAILED'
    /** Out of credit, or the plan is not enabled. Retrying will not help. */
    | 'QUOTA_EXHAUSTED'
    /** Troppe richieste al minuto: ritentare ha senso. */
    | 'RATE_LIMITED'
    /** Rete, socket, 5xx: transitorio. */
    | 'UNREACHABLE'
    /** Richiesta non valida (prompt troppo lungo, parametro errato). */
    | 'BAD_REQUEST'
    | 'UNKNOWN';

export interface ClassifiedProviderError {
    kind: ProviderErrorKind;
    /** False for AUTH_FAILED, QUOTA_EXHAUSTED and BAD_REQUEST: retrying is wasted time. */
    retryable: boolean;
    /** True when the user has to act on their own credentials or their own credit. */
    actionableByUser: boolean;
    provider: AIProvider;
    status: number | null;
    /** The original message, useful in the logs; it must not be shown raw to the user. */
    raw: string;
    /**
     * When the provider itself said to come back, in milliseconds from now.
     *
     * Every provider that rate-limits also says when the window reopens —
     * Google as a `google.rpc.RetryInfo` detail, OpenAI and Anthropic as a
     * `Retry-After` header — and that number is worth more than any backoff we
     * could invent, in both directions: guessing longer wastes the table's
     * evening, guessing shorter spends its attempts against a closed door.
     */
    retryAfterMs?: number;
    /** A known Gemini daily cap resets at midnight Pacific, not after RetryInfo's short hint. */
    quotaWindow?: 'day';
}

function statusOf(error: any): number | null {
    const status = error?.status
        ?? error?.statusCode
        ?? error?.response?.status
        ?? error?.error?.code;
    if (typeof status === 'number') return status;

    // The Google GenAI SDK sometimes wraps the HTTP payload in Error.message
    // instead of exposing `status`: {"error":{"code":503,...}}. Losing that
    // number turns a documented transient capacity error into UNKNOWN and the
    // audio job reaches its finite terminal attempt.
    const embedded = String(error?.message ?? '').match(/"code"\s*:\s*(\d{3})/);
    return embedded ? Number.parseInt(embedded[1], 10) : null;
}

function messageOf(error: any): string {
    return [
        error?.message,
        error?.error?.message,
        error?.response?.data?.error?.message,
        error?.cause?.message,
        // The Interactions client keeps the provider's own words out of `message`.
        // What it throws reads «400 API error occurred: {"httpMeta":{…}}» — the status
        // and nothing else — while «This model is currently experiencing high demand»
        // sits in `body` as an unparsed string. Without this the log and
        // `ai_job.error_message` would both say a job failed and refuse to say why,
        // and the quota and auth markers below would have nothing to match on.
        // Bounded because it is a raw payload, not a sentence.
        typeof error?.body === 'string' ? error.body.slice(0, 2000) : undefined,
    ].filter(Boolean).join(' ');
}

function codeOf(error: any): string {
    return String(
        error?.code
        ?? error?.error?.code
        ?? error?.error?.type
        ?? error?.type
        ?? error?.response?.data?.error?.code
        ?? '',
    ).toLowerCase();
}

/**
 * Out-of-credit signals common to several providers.
 *
 * Deliberately conservative: declaring a live key "dead" is worse than a
 * pointless retry, because it blocks the table and sends it off to top up
 * credit it already has.
 */
const QUOTA_MARKERS = [
    'insufficient_quota',
    'credit_balance_too_low',
    'credit balance is too low',
    'exceeded your current quota',
    'billing_not_active',
    'billing account',
    'insufficient credits',
    'quota exceeded for quota metric',
    'quota_exceeded',
    'plan and billing',
];

const AUTH_MARKERS = [
    'invalid_api_key',
    'invalid api key',
    'incorrect api key',
    'authentication_error',
    'api key not valid',
    'permission_denied',
    'unauthorized',
];

function includesAny(haystack: string, needles: string[]): boolean {
    return needles.some(n => haystack.includes(n));
}

/** A window this short reopens on its own; nobody has to top up an account for it. */
const SELF_HEALING_WINDOW_MS = 2 * 60_000;

/**
 * Markers of a cap that does NOT reopen in the delay the provider quotes.
 *
 * Measured, not assumed: Google answers an exhausted *daily* free-tier cap with
 * `RetryInfo` saying 59 seconds, the same sentence it uses for the per-minute
 * one. Believing it means retrying every minute until tomorrow. The quota's own
 * id is the only place the two are told apart.
 */
const LONG_WINDOW_QUOTA_MARKERS = ['perday', 'per_day', 'perweek', 'permonth', 'daily limit'];

export function hasGeminiZeroQuota(raw: string): boolean {
    return /"quotaValue"\s*:\s*"?0(?:\.0+)?"?(?=\s*[,}])/.test(raw)
        || /(?:limit|quota value)\s*[:=]\s*0(?:\.0+)?(?![\d.])/i.test(raw);
}

/** Google resets requests-per-day limits at midnight in the Pacific time zone. */
export function geminiDailyResetDelayMs(now = Date.now()): number {
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    const partsAt = (time: number) => Object.fromEntries(formatter.formatToParts(new Date(time))
        .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
    const today = partsAt(now);
    const approximate = Date.UTC(today.year, today.month - 1, today.day + 1);
    const localAtApproximate = partsAt(approximate);
    const offset = Date.UTC(localAtApproximate.year, localAtApproximate.month - 1,
        localAtApproximate.day, localAtApproximate.hour, localAtApproximate.minute,
        localAtApproximate.second) - approximate;
    return Math.max(1_000, approximate - offset - now + 5_000);
}

function headerValue(error: any, name: string): string | undefined {
    const headers = error?.headers ?? error?.response?.headers;
    if (!headers) return undefined;
    const value = typeof headers.get === 'function' ? headers.get(name) : headers[name] ?? headers[name.toLowerCase()];
    return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

/**
 * How long the provider asked us to wait, read from what it actually sent.
 *
 * Three shapes, in order of how trustworthy they are: Google's structured
 * `RetryInfo` detail, the HTTP `Retry-After` header (seconds or a date), and
 * finally the sentence in the error message — which is the same number, said
 * in prose, and is present when the SDK has already flattened the payload into
 * a string.
 */
function retryAfterMsOf(error: any, raw: string): number | undefined {
    const retryInfo = raw.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
    if (retryInfo) return Math.round(Number.parseFloat(retryInfo[1]) * 1000);

    const header = headerValue(error, 'retry-after');
    if (header) {
        const seconds = Number.parseFloat(header);
        if (Number.isFinite(seconds)) return Math.round(seconds * 1000);
        const date = Date.parse(header);
        if (Number.isFinite(date)) return Math.max(0, date - Date.now());
    }

    const spoken = raw.match(/(?:retry|try again) in (\d+(?:\.\d+)?)\s*(ms|s|m|seconds?|minutes?)/i);
    if (spoken) {
        const amount = Number.parseFloat(spoken[1]);
        const unit = spoken[2].toLowerCase();
        if (unit === 'ms') return Math.round(amount);
        if (unit.startsWith('m') && unit !== 'ms') return Math.round(amount * 60_000);
        return Math.round(amount * 1000);
    }

    return undefined;
}

export function classifyProviderError(provider: AIProvider, error: unknown): ClassifiedProviderError {
    // Once a provider failure has crossed the central LLM boundary it already
    // carries the exact route that failed. Reclassifying it with a placeholder
    // provider would lose that information and, more importantly, could turn a
    // retryable 503 into UNKNOWN because the wrapper deliberately exposes only
    // redacted diagnostics.
    if (error instanceof ProviderCallError) return error.classification;

    const status = statusOf(error);
    const raw = messageOf(error);
    const haystack = `${codeOf(error)} ${raw}`.toLowerCase();

    const retryAfterMs = retryAfterMsOf(error, raw);
    const base = { provider, status, raw, retryAfterMs };
    const compact = haystack.replace(/[\s-]/g, '');

    // A free-tier feature with a literal zero limit cannot become available
    // at midnight. This is also how an unavailable Batch API may be reported.
    if (provider === 'gemini' && status === 429 && hasGeminiZeroQuota(raw)) {
        return { ...base, kind: 'QUOTA_EXHAUSTED', retryable: false, actionableByUser: true };
    }
    if (provider === 'gemini' && status === 429
        && /perday|per_day|daily(?:quota|limit)/.test(compact)) {
        return { ...base, kind: 'RATE_LIMITED', retryable: true, actionableByUser: false,
            retryAfterMs: geminiDailyResetDelayMs(), quotaWindow: 'day' };
    }
    if (provider === 'gemini' && status === 429 && /perminute|per_minute/.test(compact)) {
        return { ...base, kind: 'RATE_LIMITED', retryable: true, actionableByUser: false,
            retryAfterMs: retryAfterMs ?? 60_000 };
    }

    // The quota has to be assessed BEFORE the status: OpenAI hides it inside a 429
    // identical to the rate limit one, and Anthropic inside a 400.
    if (includesAny(haystack, QUOTA_MARKERS)) {
        // …but a "quota" the provider promises to reopen in seconds is a rate
        // limit wearing a billing message. Gemini's free tier answers five
        // requests in a minute with «You exceeded your current quota, please
        // check your plan and billing details» and attaches RetryInfo saying
        // 5s. Reading that as an empty account is wrong twice: it stops the
        // session, and it sends the table off to top up credit it has.
        const longWindow = includesAny(compact, LONG_WINDOW_QUOTA_MARKERS);
        if (!longWindow && retryAfterMs !== undefined && retryAfterMs <= SELF_HEALING_WINDOW_MS) {
            return { ...base, kind: 'RATE_LIMITED', retryable: true, actionableByUser: false };
        }
        return { ...base, kind: 'QUOTA_EXHAUSTED', retryable: false, actionableByUser: true };
    }

    if (status === 401 || status === 403 || includesAny(haystack, AUTH_MARKERS)) {
        return { ...base, kind: 'AUTH_FAILED', retryable: false, actionableByUser: true };
    }

    if (status === 429) {
        // A 429 that made it this far carries no quota markers: it is a real
        // rate limit, and retrying is the right thing to do.
        return { ...base, kind: 'RATE_LIMITED', retryable: true, actionableByUser: false };
    }

    if (status === 408) {
        return { ...base, kind: 'UNREACHABLE', retryable: true, actionableByUser: false };
    }

    if (status !== null && status >= 500) {
        return { ...base, kind: 'UNREACHABLE', retryable: true, actionableByUser: false };
    }

    const causeCode = String(error && typeof error === 'object' && 'cause' in error
        ? (error as any).cause?.code ?? ''
        : '');
    const networkish = /fetch failed|other side closed|terminated|socket hang up|network|econnreset|econnrefused|etimedout|enotfound/i;
    if (networkish.test(haystack) || networkish.test(causeCode)) {
        return { ...base, kind: 'UNREACHABLE', retryable: true, actionableByUser: false };
    }

    if (status === 400 || status === 404 || status === 422) {
        return { ...base, kind: 'BAD_REQUEST', retryable: false, actionableByUser: false };
    }

    return { ...base, kind: 'UNKNOWN', retryable: false, actionableByUser: false };
}

/**
 * Typed error that travels up to the Discord commands and to the API.
 *
 * It exists so the user is not shown a raw provider message — which depending on
 * the day talks about "quota", "billing details" or "credit balance" — but a
 * sentence that says what happened on *their* account and what they can do about
 * it.
 */
export class ProviderCallError extends Error {
    /** The provider's original error, for the logs. `Error.cause` is not in the target lib. */
    readonly originalError?: unknown;

    constructor(
        readonly classification: ClassifiedProviderError,
        readonly model: string,
        originalError?: unknown,
    ) {
        super(`[${classification.provider}/${model}] ${classification.kind}: ${classification.raw}`);
        this.name = 'ProviderCallError';
        this.originalError = originalError;
    }

    get kind(): ProviderErrorKind {
        return this.classification.kind;
    }

    /** Compatibility with the finite retry helpers that inspect HTTP status. */
    get status(): number | null {
        return this.classification.status;
    }

    /** True when it makes sense to flag the credential as needing review. */
    get shouldFlagCredential(): boolean {
        return this.classification.kind === 'QUOTA_EXHAUSTED'
            || this.classification.kind === 'AUTH_FAILED';
    }
}

/**
 * Converts a raw SDK failure into the safe typed form used across queue
 * boundaries. UNKNOWN application errors remain untouched: only failures that
 * can actually be attributed to a provider should enter provider retry logic.
 */
export function asProviderCallError(
    provider: AIProvider,
    model: string,
    error: unknown,
): ProviderCallError | null {
    if (error instanceof ProviderCallError) return error;
    const classified = classifyProviderError(provider, error);
    if (classified.kind === 'UNKNOWN') return null;
    return new ProviderCallError({
        ...classified,
        raw: redactKeyLike(classified.raw),
    }, model, error);
}

/**
 * Strips from an error message anything that looks like a key.
 *
 * It is needed because providers **send the key back**: OpenAI answers
 * «Incorrect API key provided: sk-abc…». That text ends up in the `verify_error`
 * stored in clear next to the encrypted credential, and from there in the UI —
 * that is, it would undo the whole vault by itself.
 *
 * The criterion is deliberately coarse — long sequences of letters and digits —
 * because it is better to redact one request id too many than to let a key
 * through. The message is there to understand *what* went wrong, not to read
 * identifiers.
 */
export function redactKeyLike(text: string): string {
    return text.replace(/[A-Za-z0-9_\-]{16,}/g, match => {
        if (!/[A-Za-z]/.test(match) || !/[0-9]/.test(match)) return match;
        // A model id survives, and it has to: Google's own overload message names the
        // model — «gemini-3-pro-image is currently experiencing high demand» — and this
        // rule was eating it, leaving `*** is currently experiencing high demand` in the
        // one line an operator reads to find out what is saturated. A model id is not a
        // secret; it is in the settings page, in `ai_job.model` and in `ai_usage_log`.
        //
        // What separates it from a key is shape, not length: an id is short hyphenated
        // words, a secret has one long unbroken random run. `sk-proj-example-AbC123XyZ789def`
        // still goes, on the strength of its final part alone.
        //
        // The prefix guard is not decoration. Loosening this rule without it let
        // `sk-da-provare-9999` through — every part short, and still a credential —
        // which `tests/unit/api/aiSettings.test.ts` caught on the first run. A provider
        // that echoes a key back announces it with a prefix, and that is cheaper to
        // recognise than a key is to recover from.
        const secretish = /^(sk[-_]|AIza|ghp_|gho_|xox|pk[-_]live)/i.test(match);
        if (!secretish && match.split(/[-_]/).every(part => part.length < 12)) return match;
        return '***';
    });
}

/**
 * An error in one line, for a log an operator actually reads.
 *
 * The retry warnings printed `error.status || error.code || 'unknown'`, and against the
 * Interactions client that reads «unknown» for every socket fault — the status is often
 * absent and the provider's own words live in `body`, not in `message`. A retry line
 * that cannot say why it is retrying is the same blindness `found no provider` had.
 */
export function describeProviderError(error: unknown): string {
    const classified = classifyProviderError('gemini', error);
    const status = classified.status === null ? classified.kind : String(classified.status);
    const words = redactKeyLike(classified.raw).replace(/\s+/g, ' ').trim().slice(0, 160);
    return words ? `${status} ${words}` : status;
}

// `userMessageKeyFor` stood here: a map from ProviderErrorKind to `ai.error.*`
// keys that existed in no dictionary, called from nowhere. What the user is
// actually told is decided in the web app from `ai_job.error_kind`
// (`web/src/aiJobError.ts`), which is the classification that gets persisted.
