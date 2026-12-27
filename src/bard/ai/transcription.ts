import type { AIProvider } from '../../config';
import { Secret } from '../../services/secretVault';
import { tenantSecretsRepository } from '../../db/repositories/TenantSecretsRepository';
import { tenantAiSettingsRepository } from '../../db/repositories/TenantAiSettingsRepository';
import { resolveCredentials } from './credentials';
import { aiResource, resourceProtection, ResourceDependencyBlockedError } from '../../services/resourceProtection';
import { providerOfTranscriptionModel } from './modelCatalog';
import { wakeMethod } from '../../services/wake';
import type { TenantAiSettings } from './resolver';
import type { AiScope, ResolvedCredentials } from './types';

/**
 * How this table turns audio into text.
 *
 * Three routes, all at its own expense:
 *
 *  - **its own PC**, with `lesta-penna-ai-server` installed on it. Zero cost in
 *    money, the cost in electricity and time is theirs;
 *  - **a cloud model**, synchronous, one call per file (up to `concurrency` in
 *    flight at once), charged to their key at the provider's normal rate;
 *  - **a cloud batch job**, Gemini only — the whole session is one Batch API
 *    job instead of N synchronous calls, ~50% cheaper, no per-file network
 *    flakiness of ours to retry, but async: results can take anywhere from
 *    minutes to Google's own 48h hard cap, and the session sits mid-pipeline
 *    for that whole window.
 *
 * The selected route remains authoritative. There is one narrow recovery rule
 * inside the batch route: after its paid output has been archived, a bounded
 * minority of missing per-file responses is retried synchronously on the same
 * Gemini key; only if those attempts fail may an already-online configured PC
 * fill the individual gap. It never wakes that PC and a mass failure trips a
 * guard instead of multiplying paid calls.
 *
 * Whisper.cpp on the server no longer exists: it was too slow, and on a shared
 * instance it would have dumped everyone's compute onto the host.
 */

export type TranscriptionEngine = 'remote' | 'cloud' | 'batch';

/**
 * The table's machine: where it is and how to reach it.
 *
 * Its own block, stored at the top of `tenant_ai_settings`, because the address
 * of a computer is not a property of one of the jobs that computer does. It used
 * to live under `transcription.remote`, and describing the machine inside the
 * single task it happened to perform produced three bugs in one day: a table
 * that transcribed in the cloud was told its perfectly configured PC was "not
 * configured", could not wake it, could not switch it off, and could not reach
 * the Ollama running on it.
 *
 * What is *not* here is which ASR model to use: that is a transcription choice
 * and stays in `transcription.remote.model`. The split is the point — this block
 * says where the machine is, that one says what to ask it for.
 *
 * Rows written before this block existed are read from the old place instead;
 * see `remoteMachineSettings`. Nothing rewrites them behind the table's back.
 */
export interface RemoteMachineSettings {
    /** Base URL. The bot appends /health, /transcribe, /unload, /ollama. */
    url?: string;
    connectTimeoutMs?: number;
    timeoutMs?: number;
    /**
     * Remote wake-up. `method` is the id of an implementation registered
     * in `services/wake/`; `options` are the fields *that* method
     * declares, so adding one does not touch this type.
     */
    wake?: {
        macAddress?: string;
        method?: string;
        options?: Record<string, string | number | undefined>;
        bootTimeoutMs?: number;
        pollIntervalMs?: number;
    };
    /** Shutting the PC down at the end of a session: opt-in, it is a home computer. */
    power?: {
        shutdownEnabled?: boolean;
        delaySeconds?: number;
    };
}

/** The shape stored in `tenant_ai_settings`, under `transcription`. */
export interface TranscriptionSettings {
    engine?: TranscriptionEngine;
    /** Guild admin confirmed that the Gemini project has paid Batch access. */
    batchPaidConfirmed?: boolean;
    /** Binds that confirmation to the guild's current Gemini credential. */
    batchPaidCredentialUpdatedAt?: number;
    remote?: {
        /**
         * @deprecated Moved to the top-level `remoteMachine` block.
         *
         * Still read, so installations that predate the move keep working
         * without anyone touching their settings. New writes go to the new
         * place; see `remoteMachineSettings`.
         */
        url?: string;
        /**
         * Which of the models installed on that PC to use.
         *
         * Absent means «whatever the PC has configured», which is how every
         * install behaved before there was a choice at all.
         */
        model?: string;
        connectTimeoutMs?: number;
        timeoutMs?: number;
        /**
         * Remote wake-up. `method` is the id of an implementation registered
         * in `services/wake/`; `options` are the fields *that* method
         * declares, so adding one does not touch this type.
         */
        wake?: {
            macAddress?: string;
            method?: string;
            options?: Record<string, string | number | undefined>;
            bootTimeoutMs?: number;
            pollIntervalMs?: number;
        };
    };
    cloud?: {
        provider?: AIProvider;
        model?: string;
        /**
         * How many files this table's session processing will transcribe in
         * parallel on the cloud engine. Unlike the remote PC (one GPU, one
         * job at a time), a cloud key scales with the table's own quota —
         * BYOK means it is never a shared budget.
         */
        concurrency?: number;
    };
    batch?: {
        /**
         * No `provider` field here, deliberately: batch mode only exists for
         * Gemini (the only provider this project wires a Batch API up for),
         * so there is nothing to choose and nowhere a write could set a
         * provider that then gets silently ignored.
         */
        model?: string;
    };
    /** Shutting the PC down at the end of a session: opt-in, it is a home computer. */
    power?: {
        shutdownEnabled?: boolean;
        delaySeconds?: number;
    };
}

export interface ResolvedWake {
    macAddress: string | null;
    method: string;
    options: Record<string, string | number | undefined>;
    /**
     * The method's secrets, already in clear and keyed by field name: the
     * method has to be able to send them, so they come back as strings here. It
     * is the only place in the project where that happens for these credentials.
     */
    secrets: Record<string, string | undefined>;
    bootTimeoutMs: number;
    pollIntervalMs: number;
}

/**
 * The table's PC, ready to use.
 *
 * Tokens leave here **already as headers**, not as a `Secret`. It is a
 * containment choice: they are credentials that have to be sent to a server, so
 * sooner or later they become strings again, and concentrating that step in a
 * single file is what makes it verifiable with a grep where the plaintext
 * exists. The people who use them — the worker, the shutdown — never call
 * `reveal()`.
 */
export interface ResolvedRemoteTranscription {
    url: string;
    /** `null` when the table did not choose: the PC decides, as it always did. */
    model: string | null;
    connectTimeoutMs: number;
    timeoutMs: number;
    /** `x-auth-token`, if the table protected its own server. Empty otherwise. */
    authHeaders: Record<string, string>;
    /** `x-shutdown-token`, per la richiesta di spegnimento. */
    shutdownHeaders: Record<string, string>;
    shutdownEnabled: boolean;
    shutdownDelaySeconds: number;
    wake: ResolvedWake;
}

export interface ResolvedCloudTranscription {
    provider: AIProvider;
    model: string;
    creds: ResolvedCredentials;
    concurrency: number;
}

/** Gemini only — see the `batch` field's doc comment on `TranscriptionSettings`. */
export interface ResolvedBatchTranscription {
    provider: 'gemini';
    model: string;
    creds: ResolvedCredentials;
}

export type ResolvedTranscription =
    | { engine: 'remote'; remote: ResolvedRemoteTranscription }
    | { engine: 'cloud'; cloud: ResolvedCloudTranscription }
    | { engine: 'batch'; batch: ResolvedBatchTranscription }
    | { engine: null; reason: 'NOT_CONFIGURED' | 'NO_CLOUD_KEY' };

/**
 * The providers that can really turn audio into text.
 *
 * **Gemini only.** Anthropic does not accept audio in the Messages API and
 * Ollama does not support audio input at all, so neither was ever here. OpenAI
 * was, and can: it left for price, which on this phase is not a detail. Per
 * minute of audio it is 3-6x Gemini, and it is the one provider with no way to
 * halve that — its Batch API covers `/v1/responses` and `/v1/chat/completions`
 * but not `/v1/audio/transcriptions`, and the models that do accept audio
 * (`gpt-audio`, `gpt-realtime`) declare Batch unsupported. The trick that makes
 * the Gemini batch route possible — audio is just another input to a generative
 * call, so batching transcription means batching an endpoint the Batch API
 * already takes — has no OpenAI equivalent.
 *
 * A table on another provider therefore picks Gemini for transcription alone —
 * which has a select of its own precisely for that — or uses its own PC, which
 * costs nothing and is the route this project is built around.
 *
 * Which model belongs to the provider is not written here: it comes from the
 * catalogue (`ai/modelCatalog.ts`), so a model released after this file was
 * written is recognised without touching it.
 */
export const TRANSCRIPTION_PROVIDERS: AIProvider[] = ['gemini'];

const DEFAULT_CLOUD_MODEL = 'gemini-3.7-flash';
export const DEFAULT_BATCH_MODEL = 'gemini-3.7-flash';
/**
 * Exported, unlike `DEFAULT_CLOUD_MODEL`: the cap has to match exactly
 * between here (clamping what a session is allowed to run) and the settings
 * API (validating what a table is allowed to save). Two copies of the same
 * number risk drifting apart.
 */
export const DEFAULT_CLOUD_CONCURRENCY = 2;
export const MAX_CLOUD_CONCURRENCY = 10;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 2_700_000;

/**
 * Lifetime of the download link handed to the table's PC, derived from the
 * deadline of the request that carries it.
 *
 * The audio does not travel in the request body: it is uploaded to the bucket
 * and the machine fetches it from a presigned URL, which grants unauthenticated
 * access to raw voice audio to whoever holds it. So its lifetime is the window
 * a leaked link stays useful, and it should be short.
 *
 * It is not free to choose, though. That machine holds one lock on its card for
 * a whole session, so a fragment can legitimately sit in the queue behind
 * another table for as long as that session lasts — and a link that dies while
 * queueing fails for a reason that has nothing to do with the audio. A fixed
 * ten minutes against a 45-minute deadline left 35 minutes in which the request
 * could only fail, and fail saying "timeout" rather than "the link had died".
 * Deriving it is what stops the two numbers from ever drifting again.
 */
export function presignedTtlSeconds(timeoutMs: number): number {
    return Math.ceil(timeoutMs / 1000) + 60;
}
const DEFAULT_BOOT_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;

/**
 * The table's transcription settings, with the campaign's choice on top.
 *
 * **Only the model crosses.** The URL of the PC, its wake-up, the tokens, the
 * shutdown and the credentials stay the guild's: a campaign moves *which model*,
 * never *who pays* nor *whose machine* — the same guarantee `resolver.ts` gives
 * for the phases, and it is structural here too, because this function names
 * one field and copies nothing else.
 *
 * Two campaigns on one server legitimately want different models: one played in
 * a noisy room needs the accurate one, another is happy with the fast one.
 */
function settingsFor(scope: AiScope): TranscriptionSettings | undefined {
    const guild = tenantAiSettingsRepository
        .get<TenantAiSettings>('guild', scope.guildId)?.settings?.transcription;
    if (!scope.campaignId) return guild;

    const campaign = tenantAiSettingsRepository
        .get<TenantAiSettings>('campaign', String(scope.campaignId))?.settings?.transcription;
    if (!campaign) return guild;

    return {
        ...guild,
        cloud: {
            ...guild?.cloud,
            ...(campaign.cloud?.model ? { model: campaign.cloud.model } : {}),
            ...(campaign.cloud?.provider ? { provider: campaign.cloud.provider } : {}),
        },
        batch: {
            ...guild?.batch,
            ...(campaign.batch?.model ? { model: campaign.batch.model } : {}),
        },
        remote: {
            ...guild?.remote,
            ...(campaign.remote?.model ? { model: campaign.remote.model } : {}),
        },
    };
}

function secret(guildId: string, secretKey: string): Secret | null {
    return tenantSecretsRepository.getDecrypted({ scope: 'guild', scopeId: guildId, secretKey });
}

function clampCloudConcurrency(value: number | undefined): number {
    return Math.min(MAX_CLOUD_CONCURRENCY, Math.max(1, Math.round(value ?? DEFAULT_CLOUD_CONCURRENCY)));
}

/** A token becomes a header, or nothing. The only place it becomes a string again. */
function header(name: string, value: Secret | null): Record<string, string> {
    return value ? { [name]: value.reveal() } : {};
}

/**
 * Vault name of a wake method's secret.
 *
 * Including the method's id stops two implementations with a field of the same
 * name from overwriting each other's credential.
 */
export function wakeSecretKey(method: string, field: string): string {
    return `wake.${method}.${field}`;
}

/** The secrets the chosen method declares, already decrypted. */
function wakeSecrets(guildId: string, method: string): Record<string, string | undefined> {
    const implementation = wakeMethod(method);
    if (!implementation) return {};

    const secrets: Record<string, string | undefined> = {};
    for (const field of implementation.fields) {
        if (!field.secret) continue;
        secrets[field.name] = secret(guildId, wakeSecretKey(method, field.name))?.reveal();
    }
    return secrets;
}

/**
 * Resolves the table's transcription configuration.
 *
 * It does not throw: it returns `engine: null` with the reason. It is up to the
 * caller to decide — `$listen` refuses to start, the worker marks the recording
 * as failed leaving the audio where it is.
 */
/**
 * How many files this table's node takes at once, as the node last said.
 *
 * One when nobody has asked it yet, or when the stored answer belongs to a
 * different machine. That is the safe end of being wrong: too low leaves a card
 * idle, while too high would only queue on the node — but a number invented here
 * would be neither measured nor the node's to contradict.
 */
export function remoteAsrCapacity(guildId: string, url: string): number {
    const stored = tenantAiSettingsRepository
        .get<TenantAiSettings>('guild', guildId)?.settings?.remoteAsrCapacity;
    if (!stored || stored.url !== url.replace(/\/+$/, '')) return 1;
    const declared = stored.maxConcurrency;
    return Number.isInteger(declared) && declared > 0 ? declared : 1;
}

/**
 * Keeps what a `/health` answer said about capacity.
 *
 * Called wherever the node is already being asked whether it is awake — the
 * settings page, and the check every transcription job makes — because that body
 * was being read and thrown away, and one more field in it costs nothing.
 */
export function rememberRemoteAsrCapacity(guildId: string, url: string, body: unknown): void {
    const declared = (body as any)?.asr?.maxConcurrency ?? (body as any)?.whisper?.maxConcurrency;
    if (!Number.isInteger(declared) || declared < 1) return;

    const existing = tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId);
    const current = existing?.settings?.remoteAsrCapacity;
    const clean = url.replace(/\/+$/, '');
    // Writing the same number back on every poll would touch the row for
    // nothing; a session polls this often.
    if (current?.url === clean && current.maxConcurrency === declared) return;

    tenantAiSettingsRepository.put('guild', guildId, {
        ...(existing?.settings ?? {}),
        remoteAsrCapacity: { maxConcurrency: declared, fetchedAt: Date.now(), url: clean },
    }, existing?.updatedBy ?? null);
}

/**
 * The table's machine, whatever it is currently being asked to do.
 *
 * `resolveTranscription` answers "how does this table turn audio into text",
 * and its `remote` branch only exists while the answer is that machine. That
 * made it the wrong question for anything *about* the computer: its status, its
 * wake-on-LAN, its shutdown — and Ollama — all read it, so a table that moved
 * transcription to the cloud or to a batch was told its perfectly configured PC
 * was "not configured", could not wake it and could not switch it off.
 *
 * A machine does not stop existing because it stopped transcribing. This reads
 * the same settings without asking what the engine happens to be. `null` only
 * when there is genuinely no address stored.
 */
/**
 * What a probe needs to knock on an address that is not (yet) the saved one.
 *
 * The settings page checks the machine before the address is saved — you type
 * it, you check it, then you keep it — so the check has to be able to ask about
 * a URL the database has never seen. The token is a different matter: it is
 * stored separately and under its own permission, so it comes from storage
 * rather than from the caller. Sending the saved token to a typed address is
 * what makes «the machine is there but refuses the token» distinguishable from
 * «we did not even try».
 *
 * Here rather than in the API service because the shape of the credentials is
 * this module's business, and the caller's business is only whether to ask.
 */
export function remoteProbeTarget(guildId: string, url: string): {
    url: string;
    connectTimeoutMs: number;
    authHeaders: Record<string, string>;
} {
    const machine = remoteMachineSettings(guildId);
    return {
        url: url.replace(/\/+$/, ''),
        connectTimeoutMs: machine.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
        authHeaders: header('x-auth-token', secret(guildId, 'remoteWhisper.authToken')),
    };
}

export function resolveRemoteMachine(scope: AiScope): ResolvedRemoteTranscription | null {
    const machine = remoteMachineSettings(scope.guildId);
    const url = machine.url?.replace(/\/+$/, '');
    if (!url) return null;

    const wake = machine.wake ?? {};
    // `udp` by default: works almost everywhere and asks for no credentials.
    const method = wake.method ?? 'udp';
    return {
        url,
        // The model is a transcription choice, not a property of the machine,
        // so it is read from where transcription settings live — and merged per
        // campaign, which `remoteMachineSettings` deliberately is not.
        model: settingsFor(scope)?.remote?.model ?? null,
        connectTimeoutMs: machine.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
        timeoutMs: machine.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        authHeaders: header('x-auth-token', secret(scope.guildId, 'remoteWhisper.authToken')),
        shutdownHeaders: header('x-shutdown-token', secret(scope.guildId, 'remoteWhisper.shutdownToken')),
        shutdownEnabled: machine.power?.shutdownEnabled === true,
        shutdownDelaySeconds: machine.power?.delaySeconds ?? 60,
        wake: {
            macAddress: wake.macAddress ?? null,
            method,
            options: wake.options ?? {},
            secrets: wakeSecrets(scope.guildId, method),
            bootTimeoutMs: wake.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS,
            pollIntervalMs: wake.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
        },
    };
}

/**
 * The machine block, read from the new place or upcast from the old one.
 *
 * An upcast at read time rather than a migration script: `tenant_ai_settings`
 * is one JSON blob, so there is no column to alter, and rewriting every
 * self-hoster's row to move four fields buys nothing that reading both places
 * does not. The new shape is what the settings page writes; the old shape keeps
 * working for as long as somebody has it saved.
 *
 * Guild-scoped on purpose, with no campaign merge: a campaign chooses models,
 * never which computer the table owns.
 */
export function remoteMachineSettings(guildId: string): RemoteMachineSettings {
    const settings = tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId)?.settings;
    if (settings?.remoteMachine?.url) return settings.remoteMachine;

    const legacy = settings?.transcription;
    if (!legacy?.remote?.url) return settings?.remoteMachine ?? {};

    return {
        url: legacy.remote.url,
        connectTimeoutMs: legacy.remote.connectTimeoutMs,
        timeoutMs: legacy.remote.timeoutMs,
        wake: legacy.remote.wake,
        power: legacy.power,
    };
}

/**
 * The address of the table's Ollama.
 *
 * If it has a PC for transcription, that PC is normally also its Ollama node:
 * we try the standard port on the same host. It is a default, not a silent
 * assumption — if it does not answer we do not fall back onto anything paid, and
 * the table chooses explicitly.
 */
export function tenantOllamaUrl(scope: AiScope): string | null {
    // The table declares its node in `ollama.remoteUrl`. Read that first.
    //
    // This function used to skip it entirely and infer the address from the *transcription*
    // settings instead — which works only while the table also runs Whisper on that machine, and
    // silently returns null the moment it does not. A table with `transcription.engine: "cloud"`
    // and a perfectly good `ollama.remoteUrl` got no base URL, and `createProviderClient` then
    // fell back to OpenAI's default endpoint with Ollama's placeholder key:
    //   [RAG] ❌ AuthenticationError: 401 Incorrect API key provided: ollama
    // A local arm reaching for a paid provider, and the only sign of it a failed search.
    const declared = tenantAiSettingsRepository.get<TenantAiSettings>('guild', scope.guildId)?.settings?.ollama?.remoteUrl;
    if (declared) return declared;

    // No declared node: the table's own machine runs it, behind the companion
    // app's own address and token.
    //
    // `/ollama/v1` rather than a guess at `host:11434`, which is what this used
    // to do — and the guess was wrong twice over. It needed a second port to be
    // reachable, which a table exposing one thing had not opened; and it was
    // derived from the *resolved transcription engine*, so it vanished the
    // moment the table transcribed elsewhere, as if the machine had stopped
    // existing because it had stopped transcribing.
    //
    // Read from the machine block — the same one the status, wake and shutdown
    // routes read — and routed through the one door: the companion app reaches
    // Ollama on localhost and says so in `/health`.
    const stored = remoteMachineSettings(scope.guildId).url;
    if (stored) return `${stored.replace(/\/+$/, '')}/ollama/v1`;

    return null;
}

export function batchAccessConfirmed(guildId: string, settings: TranscriptionSettings | undefined): boolean {
    if (settings?.batchPaidConfirmed === undefined) return settings?.engine === 'batch'; // Existing explicit Batch choices.
    if (!settings.batchPaidConfirmed) return false;
    const currentKey = tenantSecretsRepository.getMeta({
        scope: 'guild', scopeId: guildId, secretKey: 'gemini.apiKey',
    });
    return currentKey !== undefined && currentKey.updatedAt === settings.batchPaidCredentialUpdatedAt;
}

export function resolveTranscription(scope: AiScope, options: { ignoreProtection?: boolean } = {}): ResolvedTranscription {
    const settings = settingsFor(scope);
    const engine = settings?.engine === 'batch' && !batchAccessConfirmed(scope.guildId, settings)
        ? 'cloud' : settings?.engine;

    if (engine === 'remote') {
        const remote = resolveRemoteMachine(scope);
        if (!remote) return { engine: null, reason: 'NOT_CONFIGURED' };
        return { engine: 'remote', remote };
    }

    if (engine === 'cloud') {
        const model = settings?.cloud?.model ?? DEFAULT_CLOUD_MODEL;
        const provider = settings?.cloud?.provider ?? providerOfTranscriptionModel(model) ?? 'openai';
        if (!options.ignoreProtection && resourceProtection.blocks(scope.guildId, aiResource(provider))) {
            throw new ResourceDependencyBlockedError(scope.guildId, provider);
        }
        const creds = resolveCredentials(provider, scope);
        if (creds.source === 'none') return { engine: null, reason: 'NO_CLOUD_KEY' };

        return {
            engine: 'cloud',
            cloud: { provider, model, creds, concurrency: clampCloudConcurrency(settings?.cloud?.concurrency) },
        };
    }

    if (engine === 'batch') {
        const model = settings?.batch?.model ?? DEFAULT_BATCH_MODEL;
        const provider = configuredTranscription(scope).provider!;
        if (!options.ignoreProtection && resourceProtection.blocks(scope.guildId, aiResource(provider))) {
            throw new ResourceDependencyBlockedError(scope.guildId, provider);
        }
        const creds = resolveCredentials(provider, scope);
        if (creds.source === 'none') return { engine: null, reason: 'NO_CLOUD_KEY' };

        return { engine: 'batch', batch: { provider: 'gemini', model, creds } };
    }

    return { engine: null, reason: 'NOT_CONFIGURED' };
}

/**
 * What the settings *say*, whether or not it can run right now.
 *
 * Deliberately separate from `resolveTranscription`, which answers «can this
 * work?» and returns nothing at all when a key is missing. A settings page has
 * to show the model that is configured even then — «this is what you would use,
 * you are missing the key» is a far more useful thing to display than an empty
 * field, which reads as «nothing is set» and invites setting it again.
 */
export function configuredTranscription(scope: AiScope): {
    engine: TranscriptionEngine | null;
    model: string | null;
    provider: AIProvider | null;
} {
    const settings = settingsFor(scope);
    const engine = settings?.engine === 'batch' && !batchAccessConfirmed(scope.guildId, settings)
        ? 'cloud' : settings?.engine;

    if (engine === 'cloud') {
        const model = settings?.cloud?.model ?? DEFAULT_CLOUD_MODEL;
        return {
            engine: 'cloud',
            model,
            provider: settings?.cloud?.provider ?? providerOfTranscriptionModel(model) ?? 'openai',
        };
    }
    if (engine === 'batch') {
        return { engine: 'batch', model: settings?.batch?.model ?? DEFAULT_BATCH_MODEL, provider: 'gemini' };
    }
    if (engine === 'remote') {
        return { engine: 'remote', model: settings?.remote?.model ?? null, provider: null };
    }
    return { engine: null, model: null, provider: null };
}

/** True if the table can transcribe. Without it, a recording is mute audio. */
export function canTranscribe(scope: AiScope): boolean {
    const configured = configuredTranscription(scope);
    if (configured.provider && resourceProtection.blocksNewWork(scope.guildId, aiResource(configured.provider))) {
        return false;
    }
    try {
        return resolveTranscription(scope).engine !== null;
    } catch (error) {
        if (error instanceof ResourceDependencyBlockedError) return false;
        throw error;
    }
}
