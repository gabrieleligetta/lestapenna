import OpenAI from 'openai';
import { loadAiConfig, type AIProvider, type PhaseConfig, type ReasoningEffort } from '../../config';
import { tenantAiSettingsRepository } from '../../db/repositories/TenantAiSettingsRepository';
import { localModelContextRepository } from '../../db/repositories/LocalModelContextRepository';
import { resolveCredentials } from './credentials';
import { createProviderClient } from './providerFactory';
import { invalidateScope } from './clientPool';
import { fetchWithoutDeadline } from './localTransport';
import { aiResource, resourceProtection, ResourceDependencyBlockedError } from '../../services/resourceProtection';
import { charsForTokens } from './tokenEstimate';
import { resolveRemoteMachine, tenantOllamaUrl } from './transcription';
import { ensureTableMachineAwake } from '../../services/wake/machine';
import {
    AiNotConfiguredError,
    TIER_PHASES,
    tierOfPhase,
    type AiPhase,
    type AiScope,
    type AiTier,
    type GeminiTransport,
    type ResolvedCredentials,
    type ServiceTier,
    type ToolCallingMode,
} from './types';

/**
 * Per-tenant resolution of the AI configuration.
 *
 * Precedence, from the most specific:
 *
 *   the table's settings (`tenant_ai_settings`)
 *     → `ai.config.local.json` (or `AI_CONFIG_LOCAL`)
 *       → `ai.config.json`
 *
 * The file level stays because self-hosting and the tests need it: the suite
 * points `AI_CONFIG_LOCAL` at a fixture and expects that to keep holding.
 */

/** Forma salvata in `tenant_ai_settings.settings_json`. */
export interface TenantAiSettings {
    /** The only two choices the UI exposes. */
    tiers?: Partial<Record<AiTier, { provider: AIProvider; model: string }>>;
    /**
     * Per-phase overrides, from a campaign's advanced settings.
     *
     * `reasoningEffort` is here and not beside the model because it is a
     * property of *this phase on this model*: the same node answers a scene
     * brief and a quest audit, and how long each may think about it is not the
     * same decision.
     */
    phases?: Partial<Record<AiPhase, {
        provider: AIProvider;
        model: string;
        reasoningEffort?: ReasoningEffort;
        temperature?: number;
        contextTokens?: number;
    }>>;
    /** Default vector space for new campaigns. Existing campaign pins still win. */
    embedding?: { provider: AIProvider; model: string };
    ollama?: { remoteUrl?: string; localUrl?: string };
    /**
     * The table's own computer: where it is, how to wake it, how to switch it
     * off. Separate from `transcription` because the machine outlives any one
     * job it does. See `ai/transcription.ts`.
     */
    remoteMachine?: import('./transcription').RemoteMachineSettings;
    /** How the table turns audio into text. See `ai/transcription.ts`. */
    transcription?: import('./transcription').TranscriptionSettings;
    /**
     * Rates declared by the table, which win over our price list.
     *
     * Anyone with an enterprise discount or using the Batch API really does pay
     * something else, and imposing our prices on them would be a lie about their
     * own invoice.
     */
    pricingOverrides?: import('../../services/pricingSource').TenantPricingOverride[];
    /** Pipeline choices. Set per campaign, not per guild. */
    features?: {
        /**
         * Semi-agentic summary instead of the linear pipeline.
         *
         * It changes the cost considerably, so it is a choice of the table and
         * not an instance default: the agent queries the game world several
         * times over, and every round is one more call.
         */
        agenticSummary?: boolean;
        /**
         * Whether the system writes this campaign's waiting RAG cards on its own.
         *
         * The sweep exists because `rag_sync_needed` used to be raised by every edit and
         * lowered only by the end of a session, so a campaign edited between sessions kept a
         * memory that did not know about the edits. It composes each card from the
         * description already stored — no model is asked anything — so what it spends is one
         * embedding per waiting entity, on this table's own provider account.
         *
         * Small is not the same as nothing, and the account is the table's, so it is theirs
         * to switch off. On by default because a memory that silently stops matching the
         * sheets is the worse failure, and the cost of the alternative is measurable: the
         * whole history of Caelum's campaign 2 came to 0.0082 USD of embeddings.
         *
         * `decidedBy`/`decidedAt` follow `storage.janitor`: switching it off is an assumption
         * of responsibility for a memory going stale, so it stays attached to the person who
         * made the choice rather than to whoever last saved the settings page.
         */
        ragSweep?: {
            enabled: boolean;
            decidedBy?: string;
            decidedAt?: number;
        };
        /**
         * How the agentic flow talks to its tools.
         *
         * `json` is the turn-by-turn tool calling every provider ships. `code` is programmatic
         * tool calling: the model receives the tools as typed stubs and answers with one script
         * that orchestrates them, run in a sandbox (see `bard/agent/codeMode.ts`). It trades
         * turns for a single larger generation, so it is the table's call and not an instance
         * default — and it only means anything when `agenticSummary` is on, because the linear
         * pipeline calls no tools at all.
         */
        toolCalling?: ToolCallingMode;
        /**
         * Whether Gemini explicit context caching is used for this table's agentic runs.
         *
         * The semi-agentic flow resends the same session block — transcript, cast, memory,
         * manifesto — once per turn across three phases. An explicit cache uploads it once and
         * charges a tenth for every reuse, which is a large share of what a cloud session costs.
         * It is a table's choice and not a silent default because the mechanics are not free:
         * creating the cache is billed at the full input rate and storing it is billed by the
         * hour, so a table that only ever runs one turn would pay slightly more.
         *
         * Only Gemini has this API. Everywhere else the setting is inert and the block is sent
         * inline exactly as before — see `bard/ai/geminiCache.ts`.
         */
        explicitCache?: boolean;
        /**
         * Which Gemini API this table's runs speak.
         *
         * `chats` is `generateContent`/`chats.create`, what everything here was built on.
         * `interactions` is where Google puts new capability, and the only one that carries a
         * service tier. It is the table's call because the explicit cache above exists only
         * under `chats`: on a model that supports it, the session phases cost 62% more on
         * `interactions` (session 22, gemini-3.8-flash, one run each, 2026-11-25).
         *
         * Inert outside Gemini, like `explicitCache`.
         */
        geminiTransport?: GeminiTransport;
        /**
         * What this table is willing to pay for capacity.
         *
         * `flex` is half the standard rate for latency measured in minutes and best-effort
         * availability; `priority` is 1.8x for the lowest latency; `standard` is where every
         * request has always run. Reachable only through the `interactions` transport — on
         * `generateContent` the field is rejected as unknown — so this is inert until the
         * setting above says `interactions`.
         */
        serviceTier?: ServiceTier;
    };
    /**
     * The Ollama models this table's PC reported the last time it answered.
     *
     * Ollama runs at home: when the machine is off — its normal state — the
     * catalogue cannot ask it. Saving the last successful answer makes the
     * settings page honest: the user sees what they actually pulled last time,
     * rather than a curated guess. Written on every successful `GET /api/tags`,
     * read on every failure.
     */
    /**
     * What this table's node reported last time it answered.
     *
     * The entries carried bare names until the sizes were needed. There is no
     * migration hook for this blob — `schema_version` exists on the table and
     * nothing has ever read it to branch — so a row written by an older version
     * still holds strings, and the reader has to recognise that shape and
     * discard it rather than hand it on. See `readOllamaCache`.
     */
    ollamaCache?: { models: OllamaModel[]; fetchedAt: number; url: string };
    /**
     * How many files that node said it takes at once, last time it answered.
     *
     * Only the machine can know: it depends on its card, on how much of that
     * card the desktop already holds, and on the model loaded. Cached for the
     * same reason as the model list — a home computer is usually off — and
     * keyed by URL so the number never survives a move to a different machine.
     *
     * Absent means one. Never guess upwards: too low wastes a card, too high
     * only queues on the node, but a number invented here would be neither
     * measured nor honest.
     */
    remoteAsrCapacity?: { maxConcurrency: number; fetchedAt: number; url: string };
    /**
     * The object store this table keeps its own recordings and images on.
     *
     * BYOB, for the same reason as BYOK one field above: a table's raw voice
     * audio is the most personal thing this software touches, and leaving it on
     * the operator's account made the operator answer for everybody's. Only the
     * secret access key is missing here — that one is in the vault, under
     * `STORAGE_SECRET_KEY`.
     *
     * `endpointFields` holds the values the chosen provider declares, not an
     * address: the endpoint is rebuilt and re-checked on every read, so a row
     * edited in the database cannot redirect a signed request.
     */
    storage?: TenantStorageSettings;
}

export interface TenantStorageSettings {
    /** An id from the storage provider registry. */
    provider: string;
    /** The values that provider's fields asked for, as the table filled them in. */
    endpointFields: Record<string, string>;
    bucket: string;
    /** An identifier, not a secret: the secret half lives in the vault. */
    accessKeyId: string;
    janitor: TenantJanitorSettings;
}

/**
 * What this table lets the janitor do on its own bucket.
 *
 * The table owns the storage, so it owns the deletion policy — down to
 * switching it off entirely, which is a real choice with a real cost and is
 * therefore recorded rather than merely stored. `decidedBy`/`decidedAt` do not
 * reuse `tenant_ai_settings.updated_by`, because that one is overwritten by any
 * other settings change and this is an assumption of responsibility that has to
 * stay attached to the choice that was made.
 *
 * What the switch governs is the age-based pass and the storage-pressure pass,
 * and nothing else: orphaned temporary uploads, the per-job cleanup and erasure
 * on request all keep running, because none of those are retention.
 */
export interface TenantJanitorSettings {
    enabled: boolean;
    /**
     * GB this table says its plan includes.
     *
     * Declared, not measured: no provider exposes it, and it is the number the
     * pressure pass aims below. Absent means the pressure pass has nothing to
     * compare against and does not run.
     */
    quotaGb?: number;
    /**
     * Days the raw per-speaker audio survives. Absent means the instance default.
     *
     * Zero disables the age-based pass and leaves only the pressure one, the
     * same meaning `RAW_AUDIO_RETENTION_DAYS` has had.
     */
    rawAudioRetentionDays?: number;
    /**
     * Discord id of whoever last decided this, and when.
     *
     * Absent until somebody actually decides on the cleanup step: a policy that
     * merely came with the defaults is not a decision, and the setup page reads
     * the absence to know that step is still owed. Switching deletion off is an
     * assumption of responsibility, so it has to belong to a person.
     */
    decidedBy?: string;
    decidedAt?: number;
}

export interface AiRoute {
    client: OpenAI;
    model: string;
    provider: AIProvider;
    creds: ResolvedCredentials;
    scope: AiScope;
    /**
     * The thinking level this table chose for this phase, if it chose one.
     *
     * On the route rather than looked up again downstream: `generate` and the
     * agent loops both already receive it, and a second lookup is a second
     * answer free to disagree with this one.
     */
    reasoningEffort?: ReasoningEffort;
    temperature?: number;
    contextTokens?: number;
}

export interface AiContext {
    scope: AiScope;
    /** A phase's provider and model, without building clients or calling anything. */
    phaseConfig(phase: AiPhase): PhaseConfig;
    /** The full route, credentials included. Throws if the table has none. */
    route(phase: AiPhase): Promise<AiRoute>;
    limits(phase: AiPhase): { input: number; output: number };
    chunking(): { maxChunkSize: number; chunkOverlap: number };
    concurrency(phase: AiPhase): number;
}

const PROVIDER_CONTEXT_LIMITS: Record<AIProvider, { input: number; output: number }> = {
    openai: { input: 1_050_000, output: 128_000 }, // gpt-5.6-sol/terra/luna
    gemini: { input: 1_048_576, output: 65_536 },  // gemini-3.1-pro-preview / 3.5-flash
    // Ollama has no fixed window: `localContext.ts` measures the node, and this deployment's
    // measures 262.144. What is left here is the last-resort figure for a node never probed —
    // and the number the "NEAR LIMIT" warning is computed against, which is why it must not stay
    // four generations behind the ladder.
    ollama: { input: 262_144, output: 32_768 },
    anthropic: { input: 1_000_000, output: 128_000 },   // opus-4-8 / sonnet-5
};

export function contextLimitsFor(provider: AIProvider): { input: number; output: number } {
    return PROVIDER_CONTEXT_LIMITS[provider];
}

/**
 * The settings applicable to the scope, from the most general to the most specific.
 *
 * The guild decides the two groups and owns the keys; a campaign may override
 * the **model** of a single phase from the advanced settings. It cannot override
 * the keys: the advanced section moves *which model*, never *who pays* — which
 * is why only `phases` are merged, while `tiers` and `ollama` stay the guild's.
 */
function tenantSettingsFor(scope: AiScope): TenantAiSettings | undefined {
    const guild = tenantAiSettingsRepository.get<TenantAiSettings>('guild', scope.guildId)?.settings;
    if (!scope.campaignId) return guild;

    const campaign = tenantAiSettingsRepository
        .get<TenantAiSettings>('campaign', String(scope.campaignId))?.settings;
    if (!campaign) return guild;

    return {
        ...guild,
        phases: { ...guild?.phases, ...campaign.phases },
        // The pipeline choices belong to the campaign too: two campaigns on the
        // same server may want different pipelines, and often do.
        features: { ...guild?.features, ...campaign.features },
    };
}

/**
 * A phase's configuration, applying the precedence.
 *
 * The group → phases expansion happens here, so `ai.config.json` and the test
 * fixtures keep their per-phase shape and do not have to be rewritten.
 */
function resolvePhaseConfig(phase: AiPhase, settings: TenantAiSettings | undefined): PhaseConfig {
    const cfg = loadAiConfig();
    // Two optional keys, each with the nearest sensible stand-in: a config
    // written before they existed must still resolve rather than throw.
    // `image` falls back to nothing usable in text terms, so it borrows the
    // fallback entry and lets the credential check produce the real error.
    const fileConfig = phase === 'reconcile'
        ? (cfg.phases.reconcile ?? cfg.phases.metadata)
        : phase === 'embedding'
            ? { provider: 'ollama' as const, model: cfg.embedding.recommendedLocalModel }
        : phase === 'image'
            ? (cfg.phases.image ?? cfg.fallback)
            : cfg.phases[phase];

    const override = settings?.phases?.[phase];
    if (override) return { ...fileConfig, ...override };

    const tier = tierOfPhase(phase);
    const tierChoice = tier ? settings?.tiers?.[tier] : undefined;
    if (tierChoice) return { ...fileConfig, ...tierChoice };

    return fileConfig;
}

/**
 * Ollama has no credentials but it has an address, and that really is per table:
 * each person's own home PC. Try the remote one, then the local one.
 *
 * The table's own machine comes first, and it is the same address the settings
 * page shows and the model select is filled from — `tenantOllamaUrl`, one
 * function, because this used to be two. This one read `ai.config.json`'s
 * instance-wide node while the select read a guess at `host:11434`, so a table
 * could pick a model from one computer and have the summary written by another.
 */
async function resolveOllamaBaseUrl(
    scope: AiScope,
    settings: TenantAiSettings | undefined,
): Promise<string> {
    const cfg = loadAiConfig();
    const machine = tenantOllamaUrl(scope);
    const remoteMachine = resolveRemoteMachine(scope);
    const authHeaders = remoteMachine?.authHeaders ?? {};
    if (machine && await isOllamaAlive(machine, authHeaders)) return machine;

    // Configured on that machine and it did not answer: it is probably asleep,
    // and this is the pipeline's own choice, not a guess — so switch it on and
    // ask again. Only here: a table that did not put its computer in the
    // pipeline never has it woken by us.
    if (machine && remoteMachine) {
        const state = await ensureTableMachineAwake(remoteMachine, scope.guildId);
        if (state.awake && await isOllamaAlive(machine, authHeaders)) return machine;
        // Do not quietly fall through to somebody else's node. The table named
        // this computer, so its absence is the answer — and saying so here is
        // what lets the message reach the table as "your PC is off" instead of,
        // further down, an error about a model missing from 127.0.0.1.
        if (!state.awake) throw new ResourceDependencyBlockedError(scope.guildId, 'ollama');
    }

    // No machine, or it did not answer: the instance's own node, which is what
    // a self-hoster running Ollama beside Lestapenna has.
    const remote = settings?.ollama?.remoteUrl ?? cfg.ollama.remoteUrl;
    const local = settings?.ollama?.localUrl ?? cfg.ollama.localUrl;

    if (await isOllamaAlive(remote)) return remote;
    if (remote !== local && await isOllamaAlive(local)) return local;
    // Nothing answers: go back to the table's machine when it has one, so the
    // error names the computer the table actually configured.
    return machine ?? remote;
}

/** Strips the /v1 suffix (the OpenAI-compatible endpoint) for Ollama's native API. */
export function stripV1Suffix(url: string): string {
    return url.replace(/\/v1\/?$/, '');
}

const HEALTH_CACHE_MS = 60_000;
const healthCache = new Map<string, { models: OllamaModel[] | null; checkedAt: number }>();

/**
 * One model on an Ollama node, with what it weighs there.
 *
 * The size is why this is an object rather than the bare name it used to be.
 * `/api/tags` has always reported it and the parse threw it away; on a machine
 * where the card holds 16GB and a text model is 20, it is the number that
 * decides whether a choice is possible at all. A speech model is 1.6GB and
 * always fits, so the same field matters far less on that list.
 */
export interface OllamaModel {
    name: string;
    /** `null` when the node did not report one — never 0, which reads as free. */
    sizeMb: number | null;
}

/**
 * The models installed on an Ollama node, or `null` if it did not answer.
 *
 * `/api/tags` is the same call that used to be made twice for two different
 * questions — «is it up?» and «what is on it?» — because the answer to the
 * second contains the answer to the first. One call, one cache.
 *
 * On the table's own hardware this is the **only** truthful source: no catalogue
 * can know what someone pulled onto their own machine.
 */
export async function listOllamaModels(
    baseUrl: string,
    /**
     * The companion app's own token, when Ollama is reached through it.
     *
     * It is one machine behind one door now: `/ollama/*` sits behind the same
     * auth as everything else there, so asking what models it has without the
     * token is a 401 read as "the node did not answer".
     */
    authHeaders: Record<string, string> = {},
): Promise<OllamaModel[] | null> {
    const cached = healthCache.get(baseUrl);
    if (cached && Date.now() - cached.checkedAt < HEALTH_CACHE_MS) return cached.models;

    let models: OllamaModel[] | null = null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
        const response = await fetchWithoutDeadline(`${stripV1Suffix(baseUrl)}/api/tags`, {
            signal: controller.signal,
            headers: authHeaders,
        });
        if (response.ok) {
            const data = await response.json() as { models?: Array<{ name?: string; size?: number }> };
            models = (data.models ?? [])
                .filter((entry): entry is { name: string; size?: number } => typeof entry.name === 'string')
                .map(entry => ({
                    name: entry.name,
                    sizeMb: typeof entry.size === 'number' && entry.size > 0
                        ? Math.round(entry.size / 1024 / 1024)
                        : null,
                }));
        }
    } catch {
        models = null;
    } finally {
        clearTimeout(timeout);
    }
    healthCache.set(baseUrl, { models, checkedAt: Date.now() });
    return models;
}

export async function isOllamaAlive(baseUrl: string, authHeaders: Record<string, string> = {}): Promise<boolean> {
    return (await listOllamaModels(baseUrl, authHeaders)) !== null;
}

/** Every known limit tightens the request; an absent one simply does not participate. */
function capped(requested: number, ...ceilings: Array<number | undefined>): number {
    const known = ceilings.filter((value): value is number => Number.isFinite(value) && (value as number) > 0);
    return Math.min(requested, ...known);
}

export const DEFAULT_AGENT_NUM_CTX = 32_768;
const architecturalContextCache = new Map<string, { contextLength: number; checkedAt: number }>();

/**
 * One spelling of a node's identity, so the same host under `/v1` or a trailing slash is one key
 * in the cache above and one row in `local_model_context`. Two normalisations that disagree by a
 * slash would silently never find each other's measurements.
 */
export function nodeKeyFor(baseUrl: string): string {
    return stripV1Suffix(baseUrl).replace(/\/+$/, '');
}

/**
 * Whether this model has already been measured on this node.
 *
 * The phases ask before unloading: the unload exists to clear the card for a
 * measurement, so on a pair already in the table it protects nothing and costs a
 * reload of the whole model.
 */
export function hasMeasuredContext(model: string, baseUrl: string): boolean {
    return measuredContextFor(baseUrl, model) !== undefined;
}

/** The measured window for this node/model, if one was ever recorded. A plain local read. */
function measuredContextFor(baseUrl: string, model: string): number | undefined {
    try {
        const row = localModelContextRepository.get(nodeKeyFor(baseUrl), model);
        return row && row.usable_context > 0 ? row.usable_context : undefined;
    } catch {
        // Before the table exists (a very old DB mid-upgrade) this must not break resolution.
        return undefined;
    }
}

/**
 * The context window to request from Ollama for an agentic run.
 *
 * The number used to be the literal 32768 repeated at six call sites, tied to nothing: ask a model
 * that only holds 8192 for 32768 and it degrades quietly rather than refusing. `/api/show` reports
 * what the GGUF actually declares, so the model's own architecture becomes the **ceiling** and
 * `AGENTIC_OLLAMA_NUM_CTX` stays the **knob** — hardware always needs a tuning knob a formula
 * cannot see.
 *
 * **What the measurement changed.** This used to be a pure `min()`: request the constant, then
 * tighten. A `min()` cannot raise anything, so even with a real measurement in hand it would have
 * stayed pinned at 32768 — and the measurement says that constant is wrong by 4-8x on real
 * hardware (Qwen3.5-9B holds 131072 on a 16GB card, Gemma-4-12B the full 262144). So a stored
 * measurement becomes the **requested** value, not another ceiling:
 *
 *     requested = AGENTIC_OLLAMA_NUM_CTX ?? measured ?? DEFAULT_AGENT_NUM_CTX
 *     numCtx    = min(requested, architectural, safeContextTokens)
 *
 * The measurement is written by `bard/ai/localContext.ts` — by the session that loads the model,
 * or by the full sweep in `npm run ai:probe-context`. This function never loads anything: it is
 * called once per `runAgent`, so 4xN times a session, and must stay cheap.
 *
 * `safeContextTokens` stays as the seam for anything that computes a safe ceiling from outside.
 * It only ever tightens, whichever source is speaking.
 *
 * A node that was never measured throws rather than falling back to the historical constant
 * (see the guard below): a silent 32k fallback is what triggered an unwanted ~3x slowdown on
 * real hardware, traced back to a seed that lost its `local_model_context` row. Only
 * `AGENTIC_OLLAMA_NUM_CTX` or a measurement can produce a requested value; an unreachable node
 * (architecture lookup failing) is a separate, unrelated path — that one still degrades
 * gracefully, since `architecturalContextFor` treats "unknown" as an uncapped ceiling.
 */
/**
 * What the GGUF metadata declares this model's window to be, or `Infinity` when the node does not
 * say. Infinity is the honest answer for "unknown": an unknown ceiling must never shrink a request.
 *
 * It is a declaration about the architecture, not about the card — which is exactly why it is one
 * input among several rather than the answer. Cached with the same TTL as the health check.
 */
/**
 * The window `llama-server` was started with, from its own `/props`. Unknown stays Infinity, the
 * same honest answer the Ollama path gives: an unknown ceiling must never shrink a request.
 */
async function llamaCppContextFor(node: string): Promise<number> {
    const key = `${node}::llama-server`;
    const cached = architecturalContextCache.get(key);
    if (cached && Date.now() - cached.checkedAt < HEALTH_CACHE_MS) return cached.contextLength;

    let contextLength = Number.POSITIVE_INFINITY;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
        const response = await fetchWithoutDeadline(`${node}/props`, { signal: controller.signal });
        if (response.ok) {
            const data = await response.json() as { default_generation_settings?: { n_ctx?: number } };
            const declared = Number(data.default_generation_settings?.n_ctx);
            if (Number.isFinite(declared) && declared > 0) contextLength = declared;
        }
    } catch {
        contextLength = Number.POSITIVE_INFINITY;
    } finally {
        clearTimeout(timeout);
    }

    architecturalContextCache.set(key, { contextLength, checkedAt: Date.now() });
    return contextLength;
}

export async function architecturalContextFor(model: string, baseUrl: string): Promise<number> {
    // A bench pointed at `llama-server` (LLAMA_CPP_CHAT_BASE_URL) is serving a model Ollama has
    // never seen: asking Ollama about it answers «not installed» and kills a run whose inference
    // happens elsewhere. The window question belongs to whoever answers the chat, so ask that
    // server what it was actually started with.
    const llamaCppNode = process.env.LLAMA_CPP_CHAT_BASE_URL?.replace(/\/v1\/?$/, '').replace(/\/+$/, '');
    if (llamaCppNode) return llamaCppContextFor(llamaCppNode);

    const node = nodeKeyFor(baseUrl);
    const key = `${node}::${model}`;
    const cached = architecturalContextCache.get(key);
    if (cached && Date.now() - cached.checkedAt < HEALTH_CACHE_MS) return cached.contextLength;

    let contextLength = Number.POSITIVE_INFINITY;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
        const response = await fetchWithoutDeadline(`${node}/api/show`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model }),
            signal: controller.signal
        });
        if (response.ok) {
            const data = await response.json() as { model_info?: Record<string, unknown> };
            // The key is namespaced by architecture (`qwen3.context_length`, `llama.context_length`…),
            // so match on the suffix rather than guessing the family.
            const entry = Object.entries(data.model_info ?? {}).find(([name]) => name.endsWith('.context_length'));
            const declared = entry ? Number(entry[1]) : NaN;
            if (Number.isFinite(declared) && declared > 0) contextLength = declared;
        } else {
            const detail = (await response.text()).slice(0, 500);
            if (response.status === 404 || /model.+(?:not found|missing)|not found.+model/i.test(detail)) {
                throw new LocalModelNotInstalledError(model, node, detail);
            }
        }
    } catch (error) {
        if (error instanceof LocalModelNotInstalledError) throw error;
        contextLength = Number.POSITIVE_INFINITY;
    } finally {
        clearTimeout(timeout);
    }

    architecturalContextCache.set(key, { contextLength, checkedAt: Date.now() });
    return contextLength;
}

/**
 * The model's usable context has never been measured on this node, and the node
 * is not answering the ladder that would measure it.
 *
 * Its own class because the two readers of it want different things: the log
 * wants the model, the node and the way out, while the table wants to be told
 * that its computer is off — which is what this always means in practice, since
 * the ladder runs by itself on first use whenever the machine is up.
 */
export class LocalContextUnmeasuredError extends Error {
    constructor(readonly model: string, readonly baseUrl: string, detail?: string) {
        super(
            `Could not measure the usable context for "${model}" on ${baseUrl}. ` +
            `${detail ? `The context probe reported: ${detail}. ` : ''}` +
            `Check the machine and model, retry, or set AGENTIC_OLLAMA_NUM_CTX=<tokens>.`
        );
        this.name = 'LocalContextUnmeasuredError';
    }
}

/** The node answered; blaming reachability here would send the operator the wrong way. */
export class LocalModelNotInstalledError extends Error {
    readonly code = 'LOCAL_MODEL_NOT_INSTALLED';
    constructor(readonly model: string, readonly baseUrl: string, detail?: string) {
        super(
            `The node at ${baseUrl} answered, but model "${model}" is not installed.` +
            `${detail ? ` ${detail}` : ''}`,
        );
        this.name = 'LocalModelNotInstalledError';
    }
}

export async function resolveAgentNumCtx(
    model: string,
    baseUrl: string,
    safeContextTokens?: number,
    /**
     * Whether a miss may run the ladder itself.
     *
     * `agentContextWindow` says no: it has just tried, and a second climb on a
     * node that answered nothing only doubles the wait before the same failure.
     */
    options: { measureOnMiss?: boolean } = {},
): Promise<number> {
    const override = parseInt(process.env.AGENTIC_OLLAMA_NUM_CTX || '', 10);
    const measured = measuredContextFor(baseUrl, model);
    // A plain lookup on purpose: `runAgent` calls this once per fragment. The
    // ladder that fills the row runs once, on first sight of a model, from
    // `agentContextWindow` — so reaching here with nothing measured means the
    // node never answered it.
    //
    // Failing loud is still right. The historical fallback (DEFAULT_AGENT_NUM_CTX
    // = 32k) silently shrinks the window below what the card holds and triggers
    // transcript chunking nobody asked for — a ~3x slowdown that took a full
    // debug pass to trace back to a seed that lost the local_model_context row.
    if (!Number.isFinite(override) || override <= 0) {
        if (measured === undefined) {
            // Nobody has ever measured this model on this node — which is the
            // normal state of a table's first session, not a fault. It used to
            // throw here, and the phases that ask first (the Scout, the
            // manifesto) fell back or gave up while the ladder was started a
            // moment later by the Analyst: the first session silently lost two
            // pieces, on the one run where the table is watching hardest.
            //
            // So the first caller waits for the measurement instead of failing
            // on its absence. Imported here rather than at the top because
            // `localContext` imports this module for `nodeKeyFor`, and the
            // ladder is only ever needed on a miss.
            const { ensureMeasuredContext, localContextProbeEnabled } = await import('./localContext');
            if (options.measureOnMiss !== false && localContextProbeEnabled()) {
                // Not caught: a node that answers «no such model» is telling us
                // something a climb cannot fix, and the caller needs that
                // distinction rather than a generic «never measured».
                const architectural = await architecturalContextFor(model, baseUrl);
                await ensureMeasuredContext(baseUrl, model, DEFAULT_AGENT_NUM_CTX, { architectural });
            }
            // Still nothing: the node answered nothing usable, and that is worth
            // failing loudly for — the historical 32k fallback shrank the window
            // below what the card holds and chunked transcripts nobody asked to
            // chunk.
            const afterLadder = measuredContextFor(baseUrl, model);
            if (afterLadder === undefined) throw new LocalContextUnmeasuredError(model, baseUrl);
            return capped(afterLadder, await architecturalContextFor(model, baseUrl), safeContextTokens);
        }
    }
    const requested = Number.isFinite(override) && override > 0
        ? override
        : (measured ?? DEFAULT_AGENT_NUM_CTX);

    const contextLength = await architecturalContextFor(model, baseUrl);
    return capped(requested, contextLength, safeContextTokens);
}

export function clearHealthCache(): void {
    healthCache.clear();
    architecturalContextCache.clear();
}

/**
 * Whether the Writer (summary phase) should resolve as the Analyst while the explicit Gemini
 * cache is in use. See `getAiContext` for why this is the point that enforces it.
 *
 * Calls `resolvePhaseConfig` directly (the base resolution, not the redirecting `phaseConfig`),
 * so there is no recursion; and it reads the *configured* summary provider, before any redirect,
 * which is what "both phases on Gemini" actually means.
 */
function summaryCacheActive(scope: AiScope): boolean {
    return explicitCacheEnabled(scope) && sharedCachePossible(scope);
}

/**
 * Whether the Analyst and the Writer could share an explicit cache, whatever the table's switch
 * says: the agentic flow, both phases on Gemini, the transport that has `cached_content`, and an
 * Analyst model that still supports it. The settings page reads this to say the switch is inert.
 */
export function sharedCachePossible(scope: AiScope): boolean {
    if (!isAgenticSummaryEnabled(scope) || geminiTransport(scope) !== 'chats') return false;
    const settings = tenantSettingsFor(scope);
    const analyst = resolvePhaseConfig('analyst', settings);
    return analyst.provider === 'gemini'
        && supportsExplicitCache(analyst.model)
        && resolvePhaseConfig('summary', settings).provider === 'gemini';
}

/**
 * Google dropped explicit caching from Gemini 4 on: `caches.create` answers 400 and only the
 * implicit cache remains.
 */
export function supportsExplicitCache(model: string): boolean {
    return !/^gemini-([4-9]|\d{2,})/.test(model);
}

export function getAiContext(scope: AiScope): AiContext {
    const settings = tenantSettingsFor(scope);
    const cfg = loadAiConfig();

    const phaseConfig = (phase: AiPhase): PhaseConfig =>
        // The explicit Gemini cache is one cache only when the Analyst and the Writer run on the
        // same model — a cache is bound to one model and cannot be read by another. When the cache
        // is active, the Writer therefore resolves as the Analyst: every reader (the runtime agents,
        // the `effective` GET, `limits`) goes through this one `phaseConfig`, so the guarantee holds
        // regardless of what `phases.summary` happens to store. The gate is narrow on purpose: cache
        // enabled, and everything `sharedCachePossible` asks — anything else is left as it was.
        phase === 'summary' && summaryCacheActive(scope)
            ? resolvePhaseConfig('analyst', settings)
            : resolvePhaseConfig(phase, settings);

    return {
        scope,
        phaseConfig,

        async route(phase: AiPhase): Promise<AiRoute> {
            const config = phaseConfig(phase);
            if (resourceProtection.blocks(scope.guildId, aiResource(config.provider))) {
                throw new ResourceDependencyBlockedError(scope.guildId, config.provider);
            }
            const creds = resolveCredentials(config.provider, scope);

            if (creds.source === 'none') {
                throw new AiNotConfiguredError(
                    phase, config.provider, creds.secretKey ?? 'credenziale', scope,
                );
            }

            let model = config.model;
            if (config.provider === 'ollama') {
                const baseUrl = await resolveOllamaBaseUrl(scope, settings);
                creds.baseUrl = baseUrl;
                const local = settings?.ollama?.localUrl ?? cfg.ollama.localUrl;
                // On the local node we use the reduced model, when declared.
                if (baseUrl === local && config.localModel) model = config.localModel;
            }

            return {
                client: createProviderClient(creds),
                model,
                provider: config.provider,
                creds,
                scope,
                reasoningEffort: config.reasoningEffort,
                temperature: config.temperature,
                contextTokens: config.contextTokens,
            };
        },

        limits: (phase) => contextLimitsFor(phaseConfig(phase).provider),

        chunking: () => {
            const provider = phaseConfig('map').provider;
            return {
                maxChunkSize: charsForTokens(cfg.chunkSize[provider]),
                chunkOverlap: charsForTokens(cfg.chunkOverlap[provider]),
            };
        },

        concurrency: (phase) => cfg.concurrency[phaseConfig(phase).provider],
    };
}

/**
 * Invalidates everything that has been memoized for a guild.
 *
 * To be called when the table saves settings or changes a key: without it the
 * UI would say one thing and the system would do another until the pool's TTL
 * expires.
 */
/**
 * Does this campaign's summary go through the semi-agentic flow?
 *
 * Default: whatever the instance's configuration file says, so a self-host does
 * not have to touch anything to get the previous behaviour.
 */
export function isAgenticSummaryEnabled(scope: AiScope): boolean {
    const settings = tenantSettingsFor(scope);
    return settings?.features?.agenticSummary ?? loadAiConfig().features.enableAgenticSummary;
}

/**
 * JSON tool calling or programmatic tool calling for this table's agentic runs.
 *
 * Same three layers as `isAgenticSummaryEnabled`, and the same default rule: what the instance's
 * configuration file says, so a self-host that has never heard of this setting keeps the behaviour
 * it already had. The final `?? 'json'` covers a config file written before the key existed.
 */
export function agentToolCallingMode(scope: AiScope): ToolCallingMode {
    const settings = tenantSettingsFor(scope);
    return settings?.features?.toolCalling ?? loadAiConfig().features.toolCalling ?? 'json';
}

/**
 * Whether this table's agentic runs put their invariant block in a Gemini explicit cache.
 *
 * Same three layers as the two above, and the same default rule — what the instance's config file
 * says. The final `?? true` differs from `toolCalling`'s `?? 'json'` deliberately: this is a
 * transport optimisation that leaves the prompt byte-identical, measured to cost less on the
 * material this project actually runs, so a config file written before the key existed should get
 * the saving rather than opt out of it.
 *
 * Whether it can actually be used is a separate question the caller answers: the provider has to
 * be Gemini and the block has to clear the API's minimum. This says only what the table wants.
 */
export function explicitCacheEnabled(scope: AiScope): boolean {
    const settings = tenantSettingsFor(scope);
    return settings?.features?.explicitCache ?? loadAiConfig().features.explicitCache ?? true;
}

/**
 * Whether this table lets the system write its own waiting RAG cards.
 *
 * Defaults to on, and reads the stored value only when somebody actually decided: the
 * absence of the block is «nobody has been asked», not «somebody said no».
 */
export function ragSweepEnabled(scope: AiScope): boolean {
    return tenantSettingsFor(scope)?.features?.ragSweep?.enabled ?? true;
}

/**
 * Which Gemini API this table's runs speak.
 *
 * Same three layers as the two above. The stock `ai.config.json` says `interactions`; the
 * final `?? 'chats'` is for a file written before the key existed, which keeps the
 * behaviour it had. Unlike the cache, this is not a transport optimisation that leaves
 * the prompt identical — it changes which API answers, what a forced tool call may
 * carry, and whether the explicit cache is available at all — so it does not get the
 * benefit of the doubt the way `explicitCache` does.
 */
export function geminiTransport(scope: AiScope): GeminiTransport {
    const settings = tenantSettingsFor(scope);
    return settings?.features?.geminiTransport ?? loadAiConfig().features.geminiTransport ?? 'chats';
}

/**
 * What this table pays for capacity, or `undefined` when the question does not apply.
 *
 * `undefined` rather than `'standard'` on purpose, and it travels all the way to
 * `pricingSource.ts#costUsdFor`: a request that names no tier is priced at the
 * standard rate, which is the same money, but the *field is not sent* — and on the
 * `chats` transport sending it at all is a 400. So the absence has to survive as an
 * absence rather than being normalised into a value nobody asked for.
 *
 * The default is `standard`. It was `flex`, half price for best-effort capacity, until a
 * replay found none: 503 in the foreground and every queued request `failed`, with no
 * fallback on Google's side (2026-11-25). A table can still choose it.
 */
export function serviceTierFor(scope: AiScope): ServiceTier | undefined {
    if (geminiTransport(scope) !== 'interactions') return undefined;
    return chosenServiceTier(scope);
}

/**
 * The tier this table has chosen, whether or not it currently applies.
 *
 * The settings page needs this and `serviceTierFor` cannot give it: that one answers
 * `undefined` on the `chats` transport because a request must not carry the field
 * there. A page showing «none» to a table that has picked `priority` would be
 * reporting the transport, not the choice.
 */
export function chosenServiceTier(scope: AiScope): ServiceTier {
    const settings = tenantSettingsFor(scope);
    const chosen = settings?.features?.serviceTier ?? loadAiConfig().features.serviceTier ?? 'standard';
    // `batch` is in `ServiceTier` so the price table can answer for it, and out of
    // `SELECTABLE_SERVICE_TIERS` so nobody can pick it. The API guards what a user
    // sends; nothing guards `ai.config.json` or a row written before that guard, and
    // an unselectable tier read back here reaches both the wire — which refuses it —
    // and a radio group where it matches no option, leaving every one unchecked.
    return chosen === 'batch' ? 'standard' : chosen;
}

export function invalidateTenant(guildId: string): void {
    invalidateScope(guildId);
    healthCache.clear();
}

export { TIER_PHASES };
