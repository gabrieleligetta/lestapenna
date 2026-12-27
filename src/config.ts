import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';

// ============================================
// AI PROVIDER TYPES (Exported for use in other modules)
// ============================================

export type AIProvider = 'openai' | 'gemini' | 'ollama' | 'anthropic';

/**
 * How hard a model is asked to think before answering.
 *
 * One vocabulary for every provider, translated at the transport: Ollama's own
 * `think` levels, Gemini's `thinking_level`, Anthropic's `effort`. `max` is
 * Ollama-only and is clamped to `high` for the others.
 */
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'max'] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];

/**
 * Providers whose reasoning level a table may actually choose.
 *
 * Deliberately narrower than the set of providers that accept the field: on a
 * local node the level is the difference between a turn that costs 688 tokens
 * and one that costs 18.332 (measured on qwen36-moe, 2026-09-05), and the table
 * pays for it in minutes of its own hardware. The cloud providers take the same
 * lever from the call sites, where it is a cost decision we make; offering it
 * per phase there is a separate question with a separate price attached.
 */
export const REASONING_CONFIGURABLE_PROVIDERS: readonly AIProvider[] = ['ollama'];
export const MAX_REMOTE_CONTEXT_TOKENS = 262_144;

export interface PhaseConfig {
    provider: AIProvider;
    model: string;
    localModel?: string;
    /**
     * What this phase's model is asked to think, when the table has chosen.
     *
     * Unset means the call site's own choice stands — which is what every phase
     * did before this was configurable.
     */
    reasoningEffort?: ReasoningEffort;
    /** Ollama/llama.cpp sampling override for this phase. */
    temperature?: number;
    /** Maximum local context requested for this phase; hardware/model limits may tighten it. */
    contextTokens?: number;
}

export interface AiJsonConfig {
    embedding: {
        recommendedLocalModel: string;
        batchSize: Partial<Record<AIProvider, number>>;
        chunkCharacters: number;
        chunkOverlapCharacters: number;
    };
    phases: {
        transcription: PhaseConfig;
        metadata: PhaseConfig;
        map: PhaseConfig;
        analyst: PhaseConfig;
        summary: PhaseConfig;
        chat: PhaseConfig;
        narrativeFilter: PhaseConfig;
        reconcile?: PhaseConfig;
        /** @deprecated Embedding has its own top-level configuration and resolver. */
        embedding?: PhaseConfig;
        /** Portrait generation. Optional: a table that never generates one needs no model here. */
        image?: PhaseConfig;
    };
    fallback: PhaseConfig;
    ollama: {
        remoteUrl: string;
        localUrl: string;
    };
    concurrency: Record<AIProvider, number>;
    chunkSize: Record<AIProvider, number>;
    chunkOverlap: Record<AIProvider, number>;
    features: {
        enableAiCorrection: boolean;
        enableAgenticSummary: boolean;
        /** Instance default for the agentic tool interface. Absent = 'json'. */
        toolCalling?: 'json' | 'code';
        /** Instance default for Gemini explicit context caching. Absent = on. */
        explicitCache?: boolean;
        /** Instance default for which Gemini API a run speaks. Absent = 'chats'. */
        geminiTransport?: 'chats' | 'interactions';
        /**
         * Instance default for the paid capacity tier. Absent = 'standard'. Interactions only.
         * No `batch`: it is the asynchronous Batch API, a different call rather than a
         * field on this one, and the request path refuses it.
         */
        serviceTier?: 'flex' | 'standard' | 'priority';
        narrativeBatchSize: number;
        narrativeOverlap: number;
    };
}

// ============================================
// AI CONFIG JSON LOADER (with deep-merge)
// ============================================

function deepMerge(base: unknown, override: unknown): unknown {
    if (
        typeof base !== 'object' || base === null ||
        typeof override !== 'object' || override === null
    ) {
        return override;
    }
    const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [key, val] of Object.entries(override as Record<string, unknown>)) {
        if (val !== null && val !== undefined) {
            if (
                typeof val === 'object' && !Array.isArray(val) &&
                typeof result[key] === 'object' && result[key] !== null && !Array.isArray(result[key])
            ) {
                result[key] = deepMerge(result[key], val);
            } else {
                result[key] = val;
            }
        }
    }
    return result;
}

let _aiConfigCache: AiJsonConfig | null = null;

export function loadAiConfig(): AiJsonConfig {
    if (_aiConfigCache) return _aiConfigCache;

    const basePath = path.resolve(process.cwd(), 'ai.config.json');
    const localPath = path.resolve(process.cwd(), process.env.AI_CONFIG_LOCAL || 'ai.config.local.json');

    const base = JSON.parse(fs.readFileSync(basePath, 'utf-8')) as AiJsonConfig;

    if (!fs.existsSync(localPath)) {
        _aiConfigCache = base;
        return _aiConfigCache;
    }

    const local = JSON.parse(fs.readFileSync(localPath, 'utf-8'));
    _aiConfigCache = deepMerge(base, local) as AiJsonConfig;
    return _aiConfigCache;
}

// ============================================
// INTERFACES
// ============================================

interface DiscordConfig {
    token: string;
    developerId: string;
    summaryChannelId: string | null;
    commandChannelId: string | null;
    devGuildId: string | null;  // If set, bot only responds to this guild (for local dev)
    ignoreGuildIds: string[];   // Guilds to ignore (for prod to skip dev servers)
    allowedGuildIds: string[];  // If not empty, the only guilds served (see utils/guildAccess)
    studyGuildIds: string[];    // Guilds whose reviewed fragments are kept for the transcription study
}

interface RedisConfig {
    host: string;
    port: number;
}

interface DiscordOAuthConfig {
    /** null when unconfigured: /auth/discord answers 503 instead of crashing the boot */
    clientId: string | null;
    clientSecret: string | null;
    /** Public origin of the site (used to build the default redirect_uri and links) */
    publicBaseUrl: string;
    redirectUri: string;
    /** Signs session cookies (@fastify/cookie); this is NOT the Discord token secret */
    sessionCookieSecret: string;
    /** TTL of the web session on the Redis side, in seconds (default 30 days) */
    sessionTtlSeconds: number;
}

/**
 * The links the bot points people at: the web app, the source, and the way to
 * support the project.
 *
 * They default to this project's own — the same ones already published in
 * .github/FUNDING.yml and the README — because `$dona` talks about Lestapenna,
 * not about whoever is hosting it. A fork that wants its own overrides them;
 * an instance that wants no nudges at all sets COMMUNITY_NUDGES=false, which
 * silences the automatic messages while leaving `$dona` available to anyone
 * who goes looking for it.
 */
interface LinksConfig {
    /** Empty disables the donation link everywhere, including in `$dona`. */
    donationUrl: string;
    /**
     * Whether that URL actually accepts money yet.
     *
     * A GitHub Sponsors profile that has not been published redirects to the
     * plain user page, so the link is reachable and asks for nothing — which is
     * worse than no link at all. False keeps the mention visible but inert, so
     * the surface can ship before the profile exists and be switched on later
     * from the environment alone.
     */
    donationActive: boolean;
    /**
     * The second channel, with its own flag for the same reason.
     *
     * Two channels and not one because they are ready at different times:
     * Ko-fi accepts money as soon as its Stripe onboarding clears, while GitHub
     * Sponsors waits on a tax and banking profile that can take weeks. A single
     * pair of fields would force the slower one to hold the faster one back.
     */
    kofiUrl: string;
    kofiActive: boolean;
    repoUrl: string;
    /** The site root: landing pages, legal, and the login CTA. */
    webAppUrl: string;
    /**
     * The SPA's own base. Caddy serves the React build under `/app` (Vite's
     * `base`, and React Router's `basename`), so a deep link into a page —
     * a campaign, a session archive — has to start here. Built off the same
     * root rather than configured apart: the two are one deployment.
     */
    appUrl: string;
    /** When false, only explicit `$dona` remains — no message ever volunteers it. */
    nudgesEnabled: boolean;
    /**
     * Where to write about privacy, reports and anything the bot cannot resolve
     * on its own. Discord's Developer Policy requires users have a way to report
     * issues, and §5(a) of the Terms requires the privacy contact to be
     * reachable from the application — both of which need an address that a
     * self-hoster can point at themselves rather than at the maintainer.
     */
    contactEmail: string;
}

interface AIConfig {
    openAi: {
        apiKey: string;
        projectId: string;
    };
    gemini: {
        apiKey: string;
    };
    anthropic: {
        apiKey: string;
    };
}

interface SMTPConfig {
    enabled: boolean;
    host: string;
    port: number;
    user: string;
    pass: string;
    fromName: string;
    defaultRecipient: string;
}

interface OCIConfig {
    region: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
    /**
  * The operator's own bucket: reports and database backups.
  *
  * The same name it always had, because it is the same bucket. Before a table
  * migrates it also holds that table's recordings, which are read from here and
  * pruned until they are gone; after, only the instance's own things are left.
  * Two phases of one bucket's life, not two buckets.
  */
    bucketName: string;
}

export type MediaStorageDriver = 'disabled' | 'local' | 'oci';

interface MediaStorageConfig {
    driver: MediaStorageDriver;
    /** Separate from the recordings bucket by design. */
    bucketName: string | null;
    /** Used only by the explicit local driver, never in production. */
    localDirectory: string;
}

interface ReportsStorageConfig {
    /** Reports aggregate to the same OCI bucket from both local preview and prod. */
    driver: MediaStorageDriver;
    /** Reuses the private media bucket (lestapenna-media) unless overridden. */
    bucketName: string | null;
    /** Local fallback, only for tests or an explicit REPORTS_STORAGE_DRIVER=local. */
    localDirectory: string;
    /** 'prod' or 'local' — stored on each report so the agent/dev sees its origin. */
    origin: string;
}

interface AudioPipelineConfig {
    captureMode: 'opus' | 'pcm';
    masterCodec: 'opus';
    masterOpusBitrate: string;
    uploadConcurrency: number;
    uploadRetryBaseMs: number;
    uploadRetryMaxMs: number;
    uploadRetryJitter: number;
    uploadDispatchIntervalMs: number;
    rawRetentionDays: number;
    localMasterRetentionHours: number;
}

/** Operational policy for the complete recording -> publication lifecycle. */
interface SessionLifecycleConfig {
    autoLeaveMs: number;
    hardCapMs: number;
    segmentCloseTimeoutMs: number;
    fileFinalizeTimeoutMs: number;
    completionPollMs: number;
    finalizationWaitTimeoutMs: number;
    gpuLeaseTtlMs: number;
    /** How long a session waits for the table's own computer before giving up. */
    machineWaitMs: number;
    /**
     * How long a session waits on something only the table can repair — credit
     * that ran out, a key that was revoked, a bucket that was deleted — before
     * it stops circling the queue.
     *
     * Same reasoning as `machineWaitMs`, one step out: an outage ends by itself
     * and is waited out without a limit, while these end when a person opens a
     * billing page. Generous, because the repair may need a payment nobody can
     * make on a weekend, but finite, because a job that never stops is not
     * patience. Nothing is lost when it expires: the recordings stay
     * non-terminal, so retention keeps the audio, and recovery resumes.
     */
    ownerWaitMs: number;
    audioWorkerConcurrency: number;
    orchestrationConcurrency: number;
    finalizationConcurrency: number;
}

interface FeatureFlags {
    enableAiCorrection: boolean;
    enableAgenticSummary: boolean;
    enableLocalStructuredPipeline?: boolean;
    /** Instance default for the agentic tool interface; a table can override it. Absent = 'json'. */
    toolCalling?: 'json' | 'code';
    /** Instance default for Gemini explicit context caching; a table can override it. Absent = on. */
    explicitCache?: boolean;
    /** Instance default for which Gemini API a run speaks; a table can override it. Absent = 'chats'. */
    geminiTransport?: 'chats' | 'interactions';
    /** Instance default for the paid capacity tier; a table can override it. Absent = 'standard'. */
    serviceTier?: 'flex' | 'standard' | 'priority';
    narrativeBatchSize: number;
    narrativeOverlap: number;
}

// ============================================
// ENV HELPERS
// ============================================

const getEnv = (key: string, required: boolean = false, fallback: string = ''): string => {
    const value = process.env[key];
    if (!value && required) {
        throw new Error(`[Config] Missing required environment variable: ${key}`);
    }
    return value || fallback;
};

const getInt = (key: string, fallback: number): number => {
    const value = process.env[key];
    if (!value) return fallback;
    const parsed = parseInt(value, 10);
    return isNaN(parsed) ? fallback : parsed;
};

const getBool = (key: string, fallback: boolean): boolean => {
    const value = process.env[key];
    if (!value) return fallback;
    return value.toLowerCase() === 'true';
};

const getRatio = (key: string, fallback: number): number => {
    const parsed = Number.parseFloat(process.env[key] ?? '');
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : fallback;
};


// ============================================
// CONFIG EXPORT
// ============================================

const _aiCfg = loadAiConfig();

export const config = {
    discord: {
        token: getEnv('DISCORD_BOT_TOKEN', true),
        // No default: whoever sets this becomes an administrator of EVERY guild
        // the instance serves. An ID written in here would hand that person
        // the maintenance commands on every server of anyone who self-hosts,
        // without them noticing — and in a public repository a default like
        // that is not a convenience, it is a back door.
        // Empty means «nobody», and that is the right choice.
        developerId: getEnv('DISCORD_DEVELOPER_ID'),
        summaryChannelId: getEnv('DISCORD_SUMMARY_CHANNEL_ID'),
        commandChannelId: getEnv('DISCORD_COMMAND_AND_RESPONSE_CHANNEL_ID'),
        devGuildId: getEnv('DEV_GUILD_ID'),  // If set, bot only responds to this guild
        // Only what the instance declares. This used to also carry the ID of the
        // bot author's own test server, added automatically in production:
        // in a public repository that is someone else's server which every
        // installation silently ignores, and a real ID published for nothing.
        // Anyone with a test server lists it in their own IGNORE_GUILD_IDS.
        ignoreGuildIds: (getEnv('IGNORE_GUILD_IDS') || '')
            .split(',').map(s => s.trim()).filter(Boolean),
        allowedGuildIds: (getEnv('ALLOWED_GUILD_IDS') || '')
            .split(',').map(s => s.trim()).filter(Boolean),
        studyGuildIds: (getEnv('STUDY_GUILD_IDS') || '')
            .split(',').map(s => s.trim()).filter(Boolean),
    } as DiscordConfig,

    redis: {
        host: getEnv('REDIS_HOST', false, 'redis'),
        port: getInt('REDIS_PORT', 6379)
    } as RedisConfig,

    discordOAuth: (() => {
        const publicBaseUrl = getEnv('PUBLIC_BASE_URL', false, 'https://lestapenna.quest').replace(/\/+$/, '');
        return {
            clientId: getEnv('DISCORD_CLIENT_ID') || null,
            clientSecret: getEnv('DISCORD_CLIENT_SECRET') || null,
            publicBaseUrl,
            redirectUri: getEnv('DISCORD_OAUTH_REDIRECT_URI') || `${publicBaseUrl}/api/v1/auth/discord/callback`,
            sessionCookieSecret: getEnv('SESSION_COOKIE_SECRET', false, 'dev-insecure-secret-change-me'),
            sessionTtlSeconds: getInt('WEB_SESSION_TTL_SECONDS', 60 * 60 * 24 * 30),
        };
    })() as DiscordOAuthConfig,

    links: (() => {
        const publicBaseUrl = getEnv('PUBLIC_BASE_URL', false, 'https://lestapenna.quest').replace(/\/+$/, '');
        return {
            donationUrl: getEnv('DONATION_URL', false, 'https://github.com/sponsors/gabrieleligetta'),
            donationActive: getBool('DONATION_ACTIVE', false),
            kofiUrl: getEnv('KOFI_URL', false, 'https://ko-fi.com/gabrieleligetta'),
            kofiActive: getBool('KOFI_ACTIVE', true),
            repoUrl: getEnv('REPO_URL', false, 'https://github.com/gabrieleligetta/lestapenna'),
            webAppUrl: publicBaseUrl,
            appUrl: `${publicBaseUrl}/app`,
            nudgesEnabled: getBool('COMMUNITY_NUDGES', true),
            contactEmail: getEnv('CONTACT_EMAIL', false, ''),
        };
    })() as LinksConfig,

    ai: {
        // INSTANCE keys, optional: under BYOK the normal source is the
        // per-table vault. Empty string rather than 'dummy' — a fake
        // placeholder travelled all the way to the provider and made a
        // configuration that was never done look like an auth error.
        openAi: {
            apiKey: getEnv('OPENAI_API_KEY', false, ''),
            projectId: getEnv('OPENAI_PROJECT_ID'),
        },
        gemini: {
            apiKey: getEnv('GEMINI_API_KEY', false, ''),
        },
        anthropic: {
            apiKey: getEnv('ANTHROPIC_API_KEY', false, ''),
        }
    } as AIConfig,

    smtp: {
        enabled: getBool('EMAIL_ENABLED', false),
        host: getEnv('SMTP_HOST', false, 'smtp.porkbun.com'),
        port: getInt('SMTP_PORT', 465),
        user: getEnv('SMTP_USER'),
        pass: getEnv('SMTP_PASS'),
        fromName: getEnv('SMTP_FROM_NAME', false, 'Lestapenna'),
        // No default: an address written here would receive the reports of
        // anyone who does not configure one of their own.
        defaultRecipient: getEnv('REPORT_RECIPIENT')
    } as SMTPConfig,

    oci: {
        region: getEnv('OCI_REGION'),
        endpoint: getEnv('OCI_ENDPOINT'),
        accessKeyId: getEnv('OCI_ACCESS_KEY_ID'),
        secretAccessKey: getEnv('OCI_SECRET_ACCESS_KEY'),
        /**
         * The instance's own bucket. Reports and database backups live here, and
         * no table's data does — except whatever is inside a database snapshot,
         * which is a different thing from filing somebody's audio next to our
         * bug reports.
         *
         * It is also where a table's recordings were, before that table
         * migrated: `storage:migrate-legacy` reads them out of here and
         * `storage:purge-legacy` empties it. One bucket, two phases.
         */
        bucketName: getEnv('OCI_BUCKET_NAME')
    } as OCIConfig,

    mediaStorage: (() => {
        const rawDriver = getEnv(
            'MEDIA_STORAGE_DRIVER',
            false,
            process.env.NODE_ENV === 'test' ? 'local' : 'disabled',
        ).toLowerCase();
        if (!['disabled', 'local', 'oci'].includes(rawDriver)) {
            throw new Error('[Config] MEDIA_STORAGE_DRIVER must be disabled, local, or oci');
        }
        return {
            driver: rawDriver as MediaStorageDriver,
            bucketName: getEnv('OCI_MEDIA_BUCKET_NAME') || null,
            localDirectory: path.resolve(
                getEnv('MEDIA_LOCAL_DIR', false, path.join(process.cwd(), 'data', 'media')),
            ),
        };
    })() as MediaStorageConfig,

    reportsStorage: (() => {
        // Reports are the instance's own data and belong in the system bucket.
        // They used to fall back to `OCI_MEDIA_BUCKET_NAME`, which filed them in
        // the same bucket as the tables' pictures — the exact mixing this
        // separation exists to stop.
        // Reports always target the real OCI bucket from both local preview and
        // production so the dev/agent reads them from one place; only the test
        // suite (or an explicit opt-in) falls back to a local directory.
        const rawDriver = getEnv(
            'REPORTS_STORAGE_DRIVER',
            false,
            process.env.NODE_ENV === 'test' ? 'local' : 'oci',
        ).toLowerCase();
        if (!['disabled', 'local', 'oci'].includes(rawDriver)) {
            throw new Error('[Config] REPORTS_STORAGE_DRIVER must be disabled, local, or oci');
        }
        // `OCI_REPORTS_BUCKET_NAME` still overrides, for an operator who wants
        // reports somewhere of their own; otherwise the system bucket.
        const reportsBucket = getEnv('OCI_REPORTS_BUCKET_NAME') || getEnv('OCI_BUCKET_NAME') || null;
        return {
            driver: rawDriver as MediaStorageDriver,
            // `OCI_REPORTS_BUCKET_NAME` still overrides, for an operator who
            // wants reports somewhere of their own; otherwise the system bucket.
            bucketName: reportsBucket,
            localDirectory: path.resolve(
                getEnv('REPORTS_LOCAL_DIR', false, path.join(process.cwd(), 'data', 'reports')),
            ),
            origin: getEnv('REPORTS_ORIGIN', false, process.env.NODE_ENV === 'production' ? 'prod' : 'local'),
        };
    })() as ReportsStorageConfig,

    audioPipeline: {
        // Opus is Discord's source codec: keeping it avoids a live decode plus
        // a ten-times-larger lossless encoding whose source was already lossy.
        captureMode: getEnv('RECORDING_CAPTURE_MODE', false, 'opus').toLowerCase() === 'pcm' ? 'pcm' : 'opus',
        masterCodec: 'opus',
        masterOpusBitrate: getEnv('MASTER_OPUS_BITRATE', false, '64k'),
        uploadConcurrency: Math.max(1, getInt('MAX_CONCURRENT_UPLOADS', 2)),
        uploadRetryBaseMs: Math.max(1_000, getInt('STORAGE_RETRY_BASE_MS', 30_000)),
        uploadRetryMaxMs: Math.max(1_000, getInt('STORAGE_RETRY_MAX_MS', 15 * 60_000)),
        uploadRetryJitter: getRatio('STORAGE_RETRY_JITTER', 0.25),
        uploadDispatchIntervalMs: Math.max(1_000, getInt('STORAGE_DISPATCH_INTERVAL_MS', 15_000)),
        rawRetentionDays: Math.max(0, getInt('RAW_AUDIO_RETENTION_DAYS', 30)),
        localMasterRetentionHours: Math.max(1, getInt('LOCAL_MASTER_RETENTION_HOURS', 48)),
    } as AudioPipelineConfig,

    sessionLifecycle: {
        autoLeaveMs: Math.max(1_000, getInt('SESSION_AUTO_LEAVE_MS', 60_000)),
        hardCapMs: Math.max(60_000, getInt('SESSION_HARD_CAP_MS', 10 * 60 * 60_000)),
        segmentCloseTimeoutMs: Math.max(1_000, getInt('SESSION_SEGMENT_CLOSE_TIMEOUT_MS', 60_000)),
        fileFinalizeTimeoutMs: Math.max(1_000, getInt('SESSION_FILE_FINALIZE_TIMEOUT_MS', 5 * 60_000)),
        completionPollMs: Math.max(250, getInt('SESSION_COMPLETION_POLL_MS', 10_000)),
        finalizationWaitTimeoutMs: Math.max(60_000, getInt('SESSION_FINALIZATION_WAIT_TIMEOUT_MS', 24 * 60 * 60_000)),
        gpuLeaseTtlMs: Math.max(60_000, getInt('SESSION_GPU_LEASE_TTL_MS', 10 * 60_000)),
        machineWaitMs: Math.max(60_000, getInt('SESSION_MACHINE_WAIT_MS', 6 * 60 * 60_000)),
        ownerWaitMs: Math.max(60_000, getInt('SESSION_OWNER_WAIT_MS', 7 * 24 * 60 * 60_000)),
        audioWorkerConcurrency: Math.max(1, getInt('AUDIO_WORKER_CONCURRENCY', 8)),
        orchestrationConcurrency: Math.max(2, getInt('SESSION_ORCHESTRATION_CONCURRENCY', 10)),
        finalizationConcurrency: Math.max(1, getInt('SESSION_FINALIZATION_CONCURRENCY', 1)),
    } as SessionLifecycleConfig,

    features: _aiCfg.features as FeatureFlags,

    // Centralized local paths (overridable via env). The defaults replicate EXACTLY
    // the old __dirname-relative conventions scattered across recorder/sessionMixer/
    // summary (src/... in dev, dist/... in a build): no change of behaviour
    // without an explicit env var.
    paths: {
        recordingsDir: getEnv('RECORDINGS_DIR', false, path.join(__dirname, 'recordings')),
        mixedSessionsDir: getEnv('MIXED_SESSIONS_DIR', false, path.join(__dirname, 'mixed_sessions')),
        tempMixDir: getEnv('TEMP_MIX_DIR', false, path.join(__dirname, 'temp_mix')),
        transcriptsDir: getEnv('TRANSCRIPTS_DIR', false, path.join(__dirname, '..', 'transcripts')),
        audioDiagnosticsDir: getEnv('AUDIO_DIAGNOSTICS_DIR', false, path.join(__dirname, 'audio_diagnostics')),
    }
};


/**
 * Whether a table's remote machine has to be publicly reachable over HTTPS.
 *
 * Off by default, which is the self-hosting case: someone running Lestapenna on
 * their own network types `192.168.1.50` and is right. On a shared instance it
 * must be on — there the address is supplied by a stranger and fetched by our
 * server, so a private or reserved one is a request we make on their behalf
 * into our own network.
 *
 * `REMOTE_MACHINE_TRUSTED_GUILDS` exempts the operator's own tables. An
 * allowlist of address ranges would not work: it would open that range to
 * *every* table, handing them a route into the operator's network.
 */
export function requiresPublicRemoteMachine(guildId?: string): boolean {
    if (process.env.REMOTE_MACHINE_REQUIRE_PUBLIC !== 'true') return false;
    const trusted = (process.env.REMOTE_MACHINE_TRUSTED_GUILDS ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
    return !(guildId && trusted.includes(guildId));
}

/**
 * The system bucket has to be there before the process serves anything.
 *
 * A **function**, called by the entry points, and deliberately not a throw at
 * module load. Config is imported by every `ts-node` script in `src/scripts/`,
 * and half of them — regenerating the OpenAPI document, listing the models —
 * have nothing to do with object storage: refusing to load for all of them is
 * the same mistake as refusing to construct `EntityMediaStorage` without a
 * media bucket, one layer up.
 *
 * Checked at boot rather than at the first report because that is when it can
 * still be fixed cheaply. Discovering it when somebody presses «Segnala» means
 * the report they just wrote is gone, and the nightly database backup has been
 * silently skipping for however long.
 */
export function assertSystemStorage(): void {
    if (config.reportsStorage.driver !== 'oci') return;
    if (config.reportsStorage.bucketName) return;

    throw new Error(
        '[Config] OCI_BUCKET_NAME is required: the reports and the database backups live there. '
        + "It is the instance's own bucket, and it must not be one any table uses for its own data. "
        + 'Set OCI_REPORTS_BUCKET_NAME instead if you want the reports somewhere of their own.',
    );
}
