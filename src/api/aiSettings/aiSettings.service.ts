import { BadRequestException, ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { localNodeAxios as localNode } from '../../bard/ai/localTransport';
import {
    MAX_REMOTE_CONTEXT_TOKENS,
    REASONING_CONFIGURABLE_PROVIDERS,
    REASONING_EFFORTS,
    type AIProvider,
    type ReasoningEffort,
} from '../../config';
import { SECRET_KEY_BY_PROVIDER, resolveCredentials } from '../../bard/ai/credentials';
import { classifyProviderError, redactKeyLike } from '../../bard/ai/providerErrors';
import {
    catalogRefreshedAt,
    imageModelsFor,
    modelsFor,
    providerOfTranscriptionModel,
    transcriptionModelsFor,
    transcriptionPricePerMinute,
    type ModelOption,
} from '../../bard/ai/modelCatalog';
import { probeProviderCredentials, PROVIDER_ADAPTERS } from '../../bard/ai/providerFactory';
import { checkAiReadiness } from '../../bard/ai/readiness';
import {
    agentToolCallingMode,
    chosenServiceTier,
    explicitCacheEnabled,
    ragSweepEnabled,
    geminiTransport,
    getAiContext,
    invalidateTenant,
    listOllamaModels,
    type OllamaModel,
    type TenantAiSettings,
} from '../../bard/ai/resolver';
import { validateCloudConcurrency, validateRemoteMachineUrl } from './remoteMachineSettings';
import { toResourceChangeDto } from './resourceChangeDto';
import { StorageSettingsService } from './storageSettings.service';

import { EMBEDDING_MODELS, describeEmbedding, recommendEmbedding, tenantOllamaUrl } from '../../bard/ai/embeddings';
import { estimateReindex } from '../../bard/rag/reindex';
import { EmbeddingReindexService, type ReindexJobParams } from './embeddingReindex.service';
import { aiJobRepository, type AiJobRow } from '../../db/repositories/AiJobRepository';
import { estimatePhaseCost, estimateSessionCost } from '../../services/sessionCostEstimator';
import { getUsdEurRate, usdToEur } from '../../services/aiCostTransparency';
import { db } from '../../db/client';
import { getActiveCampaign } from '../../db';
import {
    TRANSCRIPTION_PROVIDERS,
    DEFAULT_CLOUD_CONCURRENCY,
    MAX_CLOUD_CONCURRENCY,
    DEFAULT_BATCH_MODEL,
    batchAccessConfirmed,
    configuredTranscription,
    remoteMachineSettings,
    resolveRemoteMachine,
    resolveTranscription,
    wakeSecretKey,
    type RemoteMachineSettings,
    type TranscriptionSettings,
} from '../../bard/ai/transcription';
import { listWakeMethods, wakeMethod } from '../../services/wake';
import {
    ALL_AI_PHASES,
    ON_DEMAND_AI_PHASES,
    tierOfPhase,
    type AiPhase,
    type AiScope,
    type AiTier,
    type GeminiTransport,
    type ServiceTier,
    type ToolCallingMode,
} from '../../bard/ai/types';
import { tenantAiSettingsRepository } from '../../db/repositories/TenantAiSettingsRepository';
import {
    tenantSecretsRepository,
    type SecretVerifyStatus,
} from '../../db/repositories/TenantSecretsRepository';
import { secretVault } from '../../services/secretVault';
import {
    AI_PROVIDERS,
    IMAGE_PROVIDERS,
    KEYED_PROVIDERS,
    type CredentialStatusDto,
    type CredentialTestResultDto,
    type GuildAiSettingsDto,
    type PhaseConfigDto,
    type ServerDetailKey,
    type PhaseModelCostDto,
    type ModelOptionDto,
    type PhaseOverrideDto,
    type ProviderModelsDto,
    type RemoteWhisperModelsDto,
    type TierChoiceDto,
    type CampaignEmbeddingDto,
    type CampaignTranscriptionDto,
    type UpdateCampaignTranscriptionDto,
    type PricingOverrideDto,
    type ReindexEstimateDto,
    type SessionCostEstimateDto,
    type ReindexResultDto,
    type ReindexJobDto,
    type TranscriptionProbeDto,
    type RemotePcStatusDto,
    type ShutdownResultDto,
    type WakeAcceptedDto,
    type TranscriptionSettingsDto,
    type UpdateTranscriptionDto,
    type UpdateGuildAiSettingsDto,
    type ResourceStatusDto,
    type ResourceChangeDto,
} from './aiSettings.dto';
import { aiResource, neverWorked, OBJECT_STORAGE_RESOURCE, resourceProtection, wasInUse } from '../../services/resourceProtection';
import {
    emergencyDisableCredential as disableCredentialNow,
    cancelCredentialChange,
    ResourceChangeConflictError,
    scheduleCredentialRemoval,
    verifyAndScheduleCredentialChange,
} from '../../services/credentialChanges';
import { controlStorageMigration, StorageMigrationConflictError } from '../../services/storageMigration';
import { logger } from '../../utils/logger';
import {
    remotePcStatus,
    remoteTranscriptionModels,
    shutdownRemotePc,
    wakeTranscription,
} from './remoteTranscription.service';

const log = logger('AiSettings');

const MODEL_MAX_CHARS = 120;

/** Every phase a campaign may override: the session pipeline plus the on-demand ones. */
const CONFIGURABLE_PHASES: readonly AiPhase[] = [...ALL_AI_PHASES, ...ON_DEMAND_AI_PHASES];

/**
 * The phases a campaign may actually override, which is not all of them.
 *
 * `embedding` is out, and it was never in: nothing reads
 * `settings.phases.embedding`. Embedding resolves from the model **pinned to
 * the campaign** at its first indexing, in a column of its own, so an override
 * written here changed nothing at run time while making the effective-config
 * table announce a model that would never be used.
 *
 * The real control is the reindex flow, and it has to be: switching model makes
 * every fragment already indexed invisible to search, so it asks first and
 * prices the recalculation. A select that saved silently could throw away a
 * campaign's whole memory with one click.
 */
const OVERRIDABLE_PHASES: readonly AiPhase[] = CONFIGURABLE_PHASES.filter(phase => phase !== 'embedding');

/** The catalogue speaks camelCase, the API snake_case. Only the names change. */
function toModelOptionDto(option: ModelOption, provider: AIProvider): ModelOptionDto {
    return {
        id: option.id,
        label: option.label,
        label_key: option.labelKey,
        recommended: option.recommended,
        input_per_million: option.inputPerMillion,
        output_per_million: option.outputPerMillion,
        per_minute_usd: option.perMinuteUsd,
        per_image_usd: option.perImageUsd,
        context_tokens: option.contextTokens,
        runs_on_your_hardware: option.runsOnYourHardware,
        size_on_disk_mb: option.sizeOnDiskMb,
        // A model the node forwards to Ollama's cloud runs on that account's
        // flat plan, not on the table's GPU — which is also why it is not free.
        included_in_subscription: option.id.endsWith(':cloud'),
    };
}

/** The cheapest of the known transcription models. */
const DEFAULT_CLOUD_TRANSCRIPTION_MODEL = 'gemini-3.7-flash';

/**
 * Where a model list came from.
 *
 * `unreachable` is the one that had to be split out of `catalog`: a table with
 * no node configured and a table whose node is switched off both end up
 * offering the curated list, but only the second one has something to switch
 * back on, and telling them apart is the whole point of saying it at all.
 */
export type ModelListSource = 'live' | 'cached' | 'catalog' | 'unreachable';

interface AskedModels {
    models: OllamaModel[] | null;
    source: ModelListSource;
}

/**
 * An Ollama node lists everything it has pulled, embedding models included, and
 * `/api/tags` gives no family to tell them apart. Offering `nomic-embed-text`
 * as the model that writes the chronicle is a choice that can only fail later,
 * so the ones we already know to be embedding-only are dropped here. Anything
 * unrecognised stays: the machine's list is the truth, and this is a known
 * exclusion rather than a guess about what a model is for.
 */
function withoutEmbeddingModels(models: OllamaModel[]): OllamaModel[] {
    const embeddingOnly = new Set(Object.keys(EMBEDDING_MODELS));
    return models.filter((model) => !embeddingOnly.has(model.name.replace(/:latest$/, '')));
}

/** The two per-tenant caches of a model list nobody else can enumerate. */
type OllamaCacheKey = 'ollamaCache';

/**
 * A job row as the embedding page reads it.
 *
 * `done`/`total` come from `params_json`, rewritten batch by batch while the
 * pass runs; when it is over the summary on the row is the truth, so a finished
 * job answers with what it actually rewrote rather than with the last tick.
 */
export function toReindexJobDto(job: AiJobRow): ReindexJobDto {
    const params = JSON.parse(job.params_json) as ReindexJobParams;
    const result = job.result_json ? JSON.parse(job.result_json) as ReindexResultDto : null;
    const progress = params.progress;
    return {
        job_id: job.id,
        status: job.status,
        model: params.model,
        done: result?.reindexed ?? progress?.done ?? 0,
        total: progress?.total ?? result?.reindexed ?? 0,
        failed: result?.failed ?? progress?.failed ?? 0,
        error_message: job.error_message,
        attempts: job.attempts,
        next_attempt_at: job.next_attempt_at,
        created_at: job.created_at,
        finished_at: job.finished_at,
    };
}

@Injectable()
export class AiSettingsService extends StorageSettingsService {
    // Defaulted rather than required: the handler holds no state of its own, and
    // half the tests in this repo build this service with `new`. Nest still
    // injects the singleton it manages.
    constructor(private readonly reindexJobs: EmbeddingReindexService = new EmbeddingReindexService()) {
        super();
    }

    read(guildId: string, canManage = false): GuildAiSettingsDto {
        const scope: AiScope = { guildId };
        const stored = tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId)?.settings;
        const readiness = checkAiReadiness(scope);
        const embeddingOptions = Object.values(EMBEDDING_MODELS)
            .filter(option => option.provider === 'ollama'
                ? tenantOllamaUrl(scope) !== null
                : this.credentialStatusFor(guildId, option.provider) === 'OK')
            .map(option => ({ provider: option.provider, model: option.model }));
        const recommendation = recommendEmbedding(scope);

        return {
            guild_id: guildId,
            quality: stored?.tiers?.quality ?? null,
            fast: stored?.tiers?.fast ?? null,
            image: stored?.phases?.image ?? null,
            embedding: stored?.embedding ?? null,
            embedding_options: embeddingOptions,
            embedding_recommended_model: embeddingOptions.find(
                option => option.model === recommendation?.model,
            )?.model ?? embeddingOptions[0]?.model ?? null,
            effective: this.effectivePhases(scope),
            credentials: this.credentialStatuses(guildId),
            ready: readiness.ready,
            can_store: readiness.canStore,
            can_transcribe: readiness.canTranscribe,
            missing_providers: readiness.providers,
            can_manage: canManage,
        };
    }

    /**
     * Saves the only two choices the UI exposes.
     *
     * The per-phase overrides do not go through here: they live in a campaign's
     * advanced settings, which are a different scope. A `PUT` here must not be
     * able to wipe them by oversight, so only the `tiers` are rewritten.
     */
    update(guildId: string, patch: UpdateGuildAiSettingsDto, actorUserId: string): GuildAiSettingsDto {
        const current = tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId)?.settings ?? {};
        const tiers = { ...current.tiers };

        for (const tier of ['quality', 'fast'] as AiTier[]) {
            if (!(tier in patch)) continue;
            const choice = patch[tier];
            if (choice === null) delete tiers[tier];
            else if (choice !== undefined) tiers[tier] = this.validateChoice(guildId, choice, tier);
        }

        // The image model is a phase override, not a group: there is one image
        // select, and expanding a "group" of one would be ceremony for nothing.
        const phases = { ...current.phases };
        if ('image' in patch) {
            if (patch.image === null) delete phases.image;
            else if (patch.image !== undefined) phases.image = this.validateChoice(guildId, patch.image, 'image');
        }

        let embedding = current.embedding;
        if ('embedding' in patch) {
            embedding = patch.embedding === null
                ? undefined
                : patch.embedding === undefined
                    ? embedding
                    : this.validateEmbeddingChoice(guildId, patch.embedding);
        }

        tenantAiSettingsRepository.put('guild', guildId, { ...current, tiers, phases, embedding }, actorUserId);
        invalidateTenant(guildId);
        // Chi è arrivato fin qui ha passato GuildManageGuard.
        return this.read(guildId, true);
    }

    putCredential(guildId: string, provider: AIProvider, apiKey: string, actorUserId: string): void {
        const secretKey = this.secretKeyFor(provider);

        if (!secretVault.isEnabled()) {
            // Without a master key the only alternative would be writing the key in
            // clear text: better to refuse and say so than to accept and betray.
            throw new ServiceUnavailableException('The secret vault is not configured on this instance');
        }

        const trimmed = apiKey.trim();
        if (!trimmed) throw new BadRequestException('The key must not be empty');

        if (tenantSecretsRepository.getMeta({
            scope: 'guild', scopeId: guildId, secretKey,
        }) && !neverWorked(guildId, secretKey, aiResource(provider))) {
            throw new ConflictException({
                code: 'CREDENTIAL_ROTATION_REQUIRED',
                message: `Use verify-and-schedule to replace an active ${provider} credential safely.`,
            });
        }

        tenantSecretsRepository.put({ scope: 'guild', scopeId: guildId, secretKey }, trimmed, actorUserId);
        invalidateTenant(guildId);
    }

    removeCredential(guildId: string, provider: AIProvider, actorUserId: string): void {
        try {
            scheduleCredentialRemoval({
                guildId,
                provider,
                activeSecretKey: this.secretKeyFor(provider),
                actorUserId,
            });
        } catch (error) {
            if (error instanceof ResourceChangeConflictError) {
                throw new ConflictException({ code: 'RESOURCE_CHANGE_PENDING', message: error.message });
            }
            throw error;
        }
    }

    async verifyAndScheduleCredential(
        guildId: string,
        provider: AIProvider,
        apiKey: string,
        actorUserId: string,
    ) {
        if (!secretVault.isEnabled()) {
            throw new ServiceUnavailableException('The secret vault is not configured on this instance');
        }
        try {
            return toResourceChangeDto(await verifyAndScheduleCredentialChange({
                guildId,
                provider,
                activeSecretKey: this.secretKeyFor(provider),
                apiKey,
                probeModel: PROVIDER_ADAPTERS[provider].probeModel,
                actorUserId,
            }));
        } catch (error) {
            if (error instanceof ResourceChangeConflictError) {
                throw new ConflictException({ code: 'RESOURCE_CHANGE_PENDING', message: error.message });
            }
            throw error;
        }
    }

    emergencyDisableCredential(guildId: string, provider: AIProvider, actorUserId: string): void {
        disableCredentialNow({
            guildId,
            provider,
            activeSecretKey: this.secretKeyFor(provider),
            actorUserId,
        });
    }

    resourceStatus(guildId: string, userId: string): ResourceStatusDto {
        return {
            state: resourceProtection.state(guildId),
            incidents: resourceProtection.openIncidents(guildId, userId).map(incident => ({
                id: incident.id,
                resource: incident.resource,
                reason: incident.reason,
                detail: incident.detail,
                opened_at: incident.openedAt,
                acknowledged: incident.acknowledged,
                repair_url: `/guilds/${guildId}/ai?tab=${incident.resource === OBJECT_STORAGE_RESOURCE ? 'storage' : 'keys'}&incident=${incident.id}`,
            })),
            changes: resourceProtection.activeChanges(guildId).map(toResourceChangeDto),
            recent: resourceProtection.recentlySettled(guildId, Date.now() - 60 * 60_000)
                .map(toResourceChangeDto),
        };
    }

    controlResourceChange(guildId: string, changeId: string, action: 'resume' | 'cancel'): ResourceChangeDto {
        const change = resourceProtection.change(changeId, guildId);
        if (!change) throw new BadRequestException('Change not found');
        try {
            if (change.resource === OBJECT_STORAGE_RESOURCE) {
                return toResourceChangeDto(controlStorageMigration(guildId, changeId, action));
            }
            if (action !== 'cancel') throw new ResourceChangeConflictError('Only cancellation is supported for this change.');
            return toResourceChangeDto(cancelCredentialChange(guildId, changeId));
        } catch (error) {
            if (error instanceof ResourceChangeConflictError || error instanceof StorageMigrationConflictError) {
                throw new ConflictException({ code: 'RESOURCE_CHANGE_CONFLICT', message: error.message });
            }
            throw error;
        }
    }

    acknowledgeIncident(guildId: string, incidentId: string, userId: string): void {
        if (!resourceProtection.acknowledge(incidentId, guildId, userId)) {
            throw new BadRequestException('Incident not found or already resolved');
        }
    }

    /**
     * Tests the key with the smallest possible request.
     *
     * The probe starts **from the server**: the key must never reach the
     * browser, and a local provider often sits on a network the browser cannot
     * see. The outcome is stored on `verify_status`, so the UI can show it even
     * after a reload — and it is also how exhausted credit is discovered, since
     * no provider exposes the remaining balance.
     */
    async testCredential(guildId: string, provider: AIProvider): Promise<CredentialTestResultDto> {
        const secretKey = this.secretKeyFor(provider);
        const model = PROVIDER_ADAPTERS[provider].probeModel;
        const identity = { scope: 'guild' as const, scopeId: guildId, secretKey };
        const version = tenantSecretsRepository.getMeta(identity)?.updatedAt;
        const probe = await this.probe(guildId, provider, model);
        if (tenantSecretsRepository.getMeta(identity)?.updatedAt !== version
            || resourceProtection.activeChanges(guildId).some(change => change.resource === aiResource(provider))) {
            throw new ConflictException('The credential changed during verification. Verify the current credential again.');
        }
        const inUse = wasInUse(guildId, secretKey, aiResource(provider));
        tenantSecretsRepository.markVerification(identity, probe.status, probe.detail ?? '');
        if (probe.status === 'OK') {
            resourceProtection.resolveIncident(guildId, aiResource(provider));
        } else if (inUse && (probe.status === 'AUTH_FAILED' || probe.status === 'QUOTA_EXHAUSTED'
            || probe.status === 'UNDECRYPTABLE')) {
            resourceProtection.openIncident(guildId, aiResource(provider), probe.status, probe.detail);
        }
        invalidateTenant(guildId);

        return { provider, status: probe.status, detail: probe.detail, model };
    }

    async models(provider: AIProvider, guildId: string): Promise<ProviderModelsDto> {
        // The two Ollama providers are the ones no catalogue can describe: what
        // is on a home GPU is known only by that machine, and what a Cloud plan
        // may run is known only by that account. Both are therefore asked, and
        // both fall back the same way — last successful answer, then the
        // curated starting list.
        const asked = provider === 'ollama'
            ? await this.installedOllamaModels(guildId)
            : { models: null, source: 'catalog' as ModelListSource };
        const installed = asked.models;

        const forTier = (tier: AiTier) => (installed ?? []).length > 0
            ? installed!.map(model => ({
                id: model.name,
                label: null,
                recommended: false,
                inputPerMillion: null,
                outputPerMillion: null,
                perMinuteUsd: null,
                perImageUsd: null,
                contextTokens: null,
                runsOnYourHardware: provider === 'ollama',
                // The machine's own answer for what this weighs on it. It is the
                // list where the figure decides something: a 20GB text model on a
                // 16GB card cannot load, and nothing else on this page would say so.
                sizeOnDiskMb: model.sizeMb,
                labelKey: null,
            }))
            : modelsFor(provider, tier);

        return {
            provider,
            quality: forTier('quality').map(option => toModelOptionDto(option, provider)),
            fast: forTier('fast').map(option => toModelOptionDto(option, provider)),
            transcription: TRANSCRIPTION_PROVIDERS.includes(provider)
                ? transcriptionModelsFor(provider).map(option => toModelOptionDto(option, provider))
                : [],
            // Only providers with an image endpoint implemented by this app are
            // queried, and the table's own computer is asked rather than looked
            // up: what it can draw with is on its disk, not in a catalogue.
            image: provider === 'ollama'
                ? (await this.nodeImageModels(guildId)).map(option => toModelOptionDto(option, provider))
                : IMAGE_PROVIDERS.includes(provider)
                    ? imageModelsFor(provider).map(option => toModelOptionDto(option, provider))
                    : [],
            refreshed_at: catalogRefreshedAt(),
            // Where this list came from. Without it a curated fallback and a
            // live read look identical, and the reader has no way to tell that
            // their machine never answered.
            source: (installed ?? []).length > 0
                ? asked.source
                : asked.source === 'unreachable' ? 'unreachable' : 'catalog',
        };
    }

    /**
     * Rebuilds the catalogue and returns the resulting list for the asked provider.
     *
     * Kicked by hand from the settings page when the user feels the lists are
     * stale; the nightly job covers the steady-state case.
     */
    async modelsRefresh(provider: AIProvider, guildId: string): Promise<ProviderModelsDto> {
        const { runModelCatalogRefresh } = await import('../../services/modelCatalogRefresh');
        await runModelCatalogRefresh();
        return this.models(provider, guildId);
    }


    /**
     * The image models the table's computer offers.
     *
     * Declared by whoever owns that machine (`IMAGE_MODELS` there), never
     * discovered from a request, and asked live: a model appears in this select
     * because it is on that disk. An unreachable machine gives an empty list —
     * a home computer being off is its normal state, not a failure to report.
     */
    private async nodeImageModels(guildId: string): Promise<ModelOption[]> {
        const machine = resolveRemoteMachine({ guildId });
        if (!machine) return [];
        try {
            const response = await localNode.get(`${machine.url}/models`, {
                timeout: machine.connectTimeoutMs,
                headers: machine.authHeaders,
            });
            return (response.data?.models ?? [])
                .filter((entry: any) => entry?.kind === 'image' && typeof entry?.id === 'string')
                .map((entry: any) => ({
                    id: entry.id,
                    // What the person needs to know at the moment of choosing,
                    // and the one thing a filename cannot say.
                    label: entry.references === 'multi' || entry.references === 'one'
                        ? 'Accetta immagini di riferimento'
                        : null,
                    recommended: false,
                    inputPerMillion: null,
                    outputPerMillion: null,
                    perMinuteUsd: null,
                    // Not zero: zero is a price. This one is not billed at all,
                    // and `runsOnYourHardware` is how this codebase says so.
                    perImageUsd: null,
                    contextTokens: null,
                    runsOnYourHardware: true,
                    sizeOnDiskMb: null,
                }));
        } catch (error) {
            // The empty list stays: a home computer being off is its normal
            // state, as the docstring says. But a machine that IS on and answers
            // badly produces the same empty select, and that one is a fault
            // nobody can see from the page — so only the network codes are
            // silent here.
            const code = (error as { code?: string }).code ?? '';
            if (!['ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNABORTED'].includes(code)) {
                log.warn(`NODE_IMAGE_MODELS_FAILED: the table's machine answered but not usefully: ${(error as Error).message}`, { guildId });
            }
            return [];
        }
    }

    /**
     * What is really pulled onto this table's Ollama node.
     *
     * No catalogue can answer this: the models on someone's home PC are known
     * only by that PC. When it does not answer — switched off, which is the
     * normal state of a home machine — the **last successful answer** stands
     * in (cached in `tenant_ai_settings.ollamaCache`), and only when there is
     * no cache at all does the curated list stand in. A successful live read
     * also refreshes the cache, so the page is honest about what was last on
     * the machine.
     *
     * Returning `null` here means "ask the curated list": a fresh table with no
     * cache and no live answer still has a usable select.
     */
    private async installedOllamaModels(guildId: string): Promise<AskedModels> {
        const url = tenantOllamaUrl({ guildId });
        if (!url) return { models: null, source: 'catalog' };
        // Ollama answers behind the companion app now, so it wants its token.
        const live = await listOllamaModels(url, resolveRemoteMachine({ guildId })?.authHeaders ?? {});
        if (live !== null) {
            const usable = withoutEmbeddingModels(live);
            this.persistOllamaCache(guildId, 'ollamaCache', url, usable);
            return { models: usable, source: 'live' };
        }
        const cached = this.readOllamaCache(guildId, 'ollamaCache', url);
        return { models: cached, source: cached ? 'cached' : 'unreachable' };
    }

    private persistOllamaCache(guildId: string, key: OllamaCacheKey, url: string, models: OllamaModel[]): void {
        const existing = tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId);
        const settings: TenantAiSettings = {
            ...(existing?.settings ?? {}),
            [key]: { models, fetchedAt: Date.now(), url },
        };
        tenantAiSettingsRepository.put('guild', guildId, settings, existing?.updatedBy ?? null);
    }

    private readOllamaCache(guildId: string, key: OllamaCacheKey, url: string): OllamaModel[] | null {
        const cached = tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId)?.settings?.[key];
        if (!cached) return null;
        // A URL change means the cache is for a different machine or account: do
        // not pretend we know what is on the new one.
        if (cached.url !== url) return null;
        // And a row written before the entries carried sizes holds bare strings.
        // `tenant_ai_settings` is one JSON blob with no migration hook — the
        // `schema_version` column exists and nothing has ever read it to branch —
        // so an old row would hand strings straight through to code that expects
        // objects, and every id would render as `undefined`. Silently: it is a
        // cache, so the only symptom is a wrong list. Treat the old shape as no
        // cache at all and re-read from the node.
        if (!Array.isArray(cached.models)) return null;
        if (cached.models.some(model => typeof model !== 'object' || model === null || typeof model.name !== 'string')) {
            return null;
        }
        return cached.models;
    }

    // ============================================
    // TRASCRIZIONE
    // ============================================

    readTranscription(guildId: string): TranscriptionSettingsDto {
        const stored = tenantAiSettingsRepository
            .get<TenantAiSettings>('guild', guildId)?.settings?.transcription ?? {};
        const resolved = resolveTranscription({ guildId }, { ignoreProtection: true });
        // The machine lives in its own block now; this reader upcasts rows that
        // still hold it under `transcription.remote`.
        const machine = remoteMachineSettings(guildId);
        const wake = machine.wake ?? {};

        const model = stored.cloud?.model ?? DEFAULT_CLOUD_TRANSCRIPTION_MODEL;

        return {
            engine: stored.engine === 'batch' && !batchAccessConfirmed(guildId, stored)
                ? 'cloud' : stored.engine ?? null,
            batch_paid_confirmed: batchAccessConfirmed(guildId, stored),
            remote: {
                url: machine.url ?? null,
                model: stored.remote?.model ?? null,
                auth_token_configured: tenantSecretsRepository.getMeta({
                    scope: 'guild', scopeId: guildId, secretKey: 'remoteWhisper.authToken',
                }) !== undefined,
                shutdown_token_configured: tenantSecretsRepository.getMeta({
                    scope: 'guild', scopeId: guildId, secretKey: 'remoteWhisper.shutdownToken',
                }) !== undefined,
                shutdown_enabled: machine.power?.shutdownEnabled === true,
                wake: {
                    mac_address: wake.macAddress ?? null,
                    method: wake.method ?? 'udp',
                    options: wake.options ?? {},
                    configured_secrets: this.configuredWakeSecrets(guildId, wake.method ?? 'udp'),
                },
            },
            cloud: {
                provider: stored.cloud?.provider ?? providerOfTranscriptionModel(model) ?? 'openai',
                model,
                concurrency: stored.cloud?.concurrency ?? DEFAULT_CLOUD_CONCURRENCY,
            },
            batch: {
                model: stored.batch?.model ?? DEFAULT_BATCH_MODEL,
            },
            usable: resolved.engine !== null,
            reason: resolved.engine === null ? resolved.reason : null,
            // On your own hardware it is €0, and that should be said: it still costs time and
            // electricity, and it is the only way to compare the two routes.
            cloud_usd_per_minute: (stored.engine === 'cloud'
                || (stored.engine === 'batch' && !batchAccessConfirmed(guildId, stored)))
                ? transcriptionPricePerMinute(model) : null,
        };
    }

    updateTranscription(
        guildId: string,
        patch: UpdateTranscriptionDto,
        actorUserId: string,
    ): TranscriptionSettingsDto {
        const current = tenantAiSettingsRepository
            .get<TenantAiSettings>('guild', guildId)?.settings ?? {};
        const transcription: TranscriptionSettings = { ...current.transcription };
        // Seeded from the upcast, so the first save of a row written before the
        // `remoteMachine` block existed is also what migrates it. The legacy
        // fields are dropped at the end rather than left as a stale second copy.
        const remoteMachine: RemoteMachineSettings = { ...remoteMachineSettings(guildId) };

        if ('engine' in patch) {
            transcription.engine = patch.engine ?? undefined;
        } else if (transcription.engine === 'batch' && !batchAccessConfirmed(guildId, transcription)) {
            transcription.engine = 'cloud';
        }
        if ('batch_paid_confirmed' in patch) {
            if (typeof patch.batch_paid_confirmed !== 'boolean') {
                throw new BadRequestException('batch_paid_confirmed must be a boolean');
            }
            transcription.batchPaidConfirmed = patch.batch_paid_confirmed;
            transcription.batchPaidCredentialUpdatedAt = patch.batch_paid_confirmed
                ? tenantSecretsRepository.getMeta({
                    scope: 'guild', scopeId: guildId, secretKey: 'gemini.apiKey',
                })?.updatedAt
                : undefined;
            if (patch.batch_paid_confirmed && transcription.batchPaidCredentialUpdatedAt === undefined) {
                throw new BadRequestException('A Gemini key is required before confirming Batch access');
            }
        }
        const legacyBatch = transcription.batchPaidConfirmed === undefined
            && current.transcription?.engine === 'batch';
        if (transcription.engine === 'batch' && !legacyBatch
            && (transcription.batchPaidConfirmed !== true
                || !batchAccessConfirmed(guildId, transcription))) {
            throw new BadRequestException('Gemini Batch requires a confirmed paid project');
        }
        if ('remote_url' in patch) {
            remoteMachine.url = validateRemoteMachineUrl(patch.remote_url, guildId) ?? undefined;
        }
        if ('remote_model' in patch) {
            // Not validated against the PC's list: that PC may be off right now,
            // and refusing to save a choice because the machine is asleep would
            // make the setting unusable exactly when someone is preparing for a
            // session. An id it does not have comes back as a 400 from the PC
            // itself, with the list of what it does have.
            transcription.remote = {
                ...transcription.remote,
                model: this.validateModelName(patch.remote_model),
            };
        }
        if ('shutdown_enabled' in patch) {
            remoteMachine.power = { ...remoteMachine.power, shutdownEnabled: patch.shutdown_enabled === true };
        }
        if (patch.wake) {
            const method = patch.wake.method ?? remoteMachine.wake?.method ?? 'udp';
            if (!wakeMethod(method)) throw new BadRequestException(`Unknown wake method: ${method}`);
            remoteMachine.wake = {
                macAddress: patch.wake.mac_address ?? undefined,
                method,
                // The fields are declared by the method: here we do not even
                // know their names, and that is what makes adding one
                // a change to a single file.
                options: patch.wake.options ?? {},
            };
        }
        if (patch.cloud_provider || patch.cloud_model || 'cloud_concurrency' in patch) {
            if (patch.cloud_provider && !TRANSCRIPTION_PROVIDERS.includes(patch.cloud_provider)) {
                throw new BadRequestException(`${patch.cloud_provider} cannot transcribe audio`);
            }
            const model = (patch.cloud_model ?? transcription.cloud?.model ?? DEFAULT_CLOUD_TRANSCRIPTION_MODEL).trim();
            if (!model) throw new BadRequestException('A transcription model is required');
            const concurrency = 'cloud_concurrency' in patch
                ? validateCloudConcurrency(patch.cloud_concurrency, MAX_CLOUD_CONCURRENCY)
                : transcription.cloud?.concurrency;
            transcription.cloud = {
                provider: patch.cloud_provider ?? providerOfTranscriptionModel(model) ?? 'openai',
                model,
                ...(concurrency !== undefined ? { concurrency } : {}),
            };
        }
        if (transcription.engine === 'batch' && transcription.cloud?.provider !== 'gemini') {
            transcription.cloud = {
                provider: 'gemini', model: DEFAULT_CLOUD_TRANSCRIPTION_MODEL,
                concurrency: transcription.cloud?.concurrency,
            };
        }
        if ('batch_model' in patch) {
            const model = this.validateModelName(patch.batch_model) ?? DEFAULT_BATCH_MODEL;
            transcription.batch = { model };
        }

        // The machine's fields are written to BOTH places for one release, and
        // the old copies are deliberately not deleted yet.
        //
        // Deleting them here would make this a one-way door: a rollback to the
        // version before `remoteMachine` existed would read `transcription.remote.url`,
        // not find it, and conclude the table has no computer — no transcription,
        // no wake, no shutdown, no Ollama, on a row that was perfectly configured
        // a moment earlier. Reading has a strict precedence (`remoteMachine` wins,
        // see `remoteMachineSettings`), so a second copy is never ambiguous; it is
        // only redundant. Dropping the legacy fields is a separate change, safe
        // once this version has stopped being something anyone would roll back.
        if (remoteMachine.url) {
            transcription.remote = {
                ...transcription.remote,
                url: remoteMachine.url,
                connectTimeoutMs: remoteMachine.connectTimeoutMs,
                timeoutMs: remoteMachine.timeoutMs,
                wake: remoteMachine.wake,
            };
            transcription.power = remoteMachine.power;
        }

        tenantAiSettingsRepository.put(
            'guild', guildId, { ...current, remoteMachine, transcription }, actorUserId,
        );
        invalidateTenant(guildId);
        return this.readTranscription(guildId);
    }

    /** The available wake methods, with the fields each of them asks for. */
    wakeMethods() {
        return listWakeMethods().map(method => ({
            id: method.id,
            label: method.label,
            description: method.description,
            fields: method.fields.map(field => ({
                name: field.name,
                kind: field.kind,
                label: field.label,
                hint: field.hint ?? null,
                required: field.required === true,
                placeholder: field.placeholder ?? null,
                secret: field.secret === true,
            })),
        }));
    }

    /** Stores a secret field of the wake method (router password, token…). */
    putWakeSecret(guildId: string, method: string, field: string, value: string, actorUserId: string): void {
        const implementation = wakeMethod(method);
        const declared = implementation?.fields.find(f => f.name === field && f.secret);
        if (!declared) throw new BadRequestException(`${method} has no secret field named ${field}`);
        if (!secretVault.isEnabled()) {
            throw new ServiceUnavailableException('The secret vault is not configured on this instance');
        }
        const trimmed = value?.trim();
        if (!trimmed) throw new BadRequestException('The value must not be empty');

        tenantSecretsRepository.put(
            { scope: 'guild', scopeId: guildId, secretKey: wakeSecretKey(method, field) },
            trimmed,
            actorUserId,
        );
        invalidateTenant(guildId);
    }

    private configuredWakeSecrets(guildId: string, method: string): string[] {
        const implementation = wakeMethod(method);
        if (!implementation) return [];
        return implementation.fields
            .filter(field => field.secret)
            .filter(field => tenantSecretsRepository.getMeta({
                scope: 'guild', scopeId: guildId, secretKey: wakeSecretKey(method, field.name),
            }) !== undefined)
            .map(field => field.name);
    }

    /**
     * Access token for the table's PC.
     *
     * Write-only like every credential: its existence can be known, its value
     * cannot. It has a route of its own and does not go through the settings
     * `PUT`, which instead returns the state.
     */
    putTranscriptionAuthToken(guildId: string, token: string, actorUserId: string): void {
        this.putRemoteWhisperSecret(guildId, 'remoteWhisper.authToken', token, actorUserId);
    }

    /**
     * The token that lets this table switch its own machine off.
     *
     * A separate secret from the auth token, matching the machine's own
     * separation (`REMOTE_SHUTDOWN_TOKEN` next to the auth one): reading
     * transcripts from a computer and turning it off are not the same
     * permission. It was read from the vault since the automatic post-session
     * shutdown existed, but nothing could ever write it — which is why remote
     * shutdown was, in practice, unconfigurable from the web.
     */
    putTranscriptionShutdownToken(guildId: string, token: string, actorUserId: string): void {
        this.putRemoteWhisperSecret(guildId, 'remoteWhisper.shutdownToken', token, actorUserId);
    }

    private putRemoteWhisperSecret(
        guildId: string,
        secretKey: string,
        token: string,
        actorUserId: string,
    ): void {
        if (!secretVault.isEnabled()) {
            throw new ServiceUnavailableException('The secret vault is not configured on this instance');
        }
        const trimmed = token?.trim();
        if (!trimmed) throw new BadRequestException('The token must not be empty');

        tenantSecretsRepository.put({ scope: 'guild', scopeId: guildId, secretKey }, trimmed, actorUserId);
        invalidateTenant(guildId);
    }

    /**
     * Probes the table's PC, **from the server**.
     *
     * The token must not reach the browser, and that PC normally sits on a
     * Tailscale network the browser cannot see: a client-side test would say
     * "unreachable" even to someone whose setup is perfectly fine.
     */
    async testTranscription(guildId: string): Promise<TranscriptionProbeDto> {
        const { health: _health, checked_at: _checkedAt, ...probe } = await this.remotePcStatus(guildId);
        return probe;
    }

    /**
     * The state of the table's machine, with what it says about itself.
     *
     * Same probe as `testTranscription`, except it keeps the body. `/health` on
     * the machine reports the GPU, the Whisper model currently loaded and the
     * uptime; discarding all of it left the page able to say «on» and nothing
     * else, which is not what someone checking before a session wants to know.
     *
     * A `GET`, because it changes nothing and the page asks it on open and on a
     * timer while the machine boots.
     */
    async remotePcStatus(guildId: string, candidateUrl?: string): Promise<RemotePcStatusDto> {
        return remotePcStatus(guildId, candidateUrl);
    }


    /**
     * The Whisper models installed on the table's PC.
     *
     * A proxy, and it has to be: the PC lives on the table's tailnet, so the
     * browser cannot reach it — and the auth token must not leave the server
     * anyway.
     *
     * A PC that does not answer is not an error. It is a home computer, being
     * off is its normal state, and the settings page says so rather than showing
     * a failure.
     */
    async remoteTranscriptionModels(guildId: string): Promise<RemoteWhisperModelsDto> {
        return remoteTranscriptionModels(guildId);
    }

    /**
     * Switches the PC on and waits for it to answer.
     *
     * A separate action from the test, and not an automatic fallback inside it:
     * a boot legitimately takes minutes, and two buttons tell the story of
     * something that happens in two stages better.
     */
    async wakeTranscription(guildId: string): Promise<WakeAcceptedDto> {
        return wakeTranscription(guildId);
    }

    /**
     * Switches the table's machine off, now, because somebody asked.
     *
     * The automatic shutdown at the end of a session already existed; this is
     * the same request with a person behind it, and it needs the same guard:
     * audio still in the queue means the session would be lost, so it refuses.
     *
     * The refusals are statuses, not exceptions. Each of them names something
     * to configure or a reason to wait, and an HTTP error would flatten five
     * different remedies into one red box.
     */
    async shutdownRemotePc(guildId: string): Promise<ShutdownResultDto> {
        return shutdownRemotePc(guildId);
    }


    /** Per-phase overrides set on this campaign. */
    campaignOverrides(campaignId: number): PhaseOverrideDto[] {
        const stored = tenantAiSettingsRepository
            .get<TenantAiSettings>('campaign', String(campaignId))?.settings;
        return Object.entries(stored?.phases ?? {})
            // An `embedding` entry can only be a leftover from when the UI
            // offered that row. Hiding it here is what lets it heal: the page
            // never shows it, so the next save — which replaces the set
            // wholesale — drops it from storage.
            .filter(([phase]) => OVERRIDABLE_PHASES.includes(phase as AiPhase))
            .map(([phase, choice]) => ({
                phase: phase as AiPhase,
                provider: choice!.provider,
                model: choice!.model,
                reasoning_effort: choice!.reasoningEffort ?? null,
                temperature: choice!.temperature ?? null,
                context_tokens: choice!.contextTokens ?? null,
            }));
    }

    /**
     * Replaces the campaign's overrides wholesale.
     *
     * **Models** only: the keys stay the guild's, and there is no way to name
     * one here. It is the guarantee that the advanced section moves which model
     * and never who pays.
     */
    saveCampaignOverrides(
        guildId: string,
        campaignId: number,
        overrides: PhaseOverrideDto[],
        actorUserId: string,
    ): PhaseOverrideDto[] {
        const phases: TenantAiSettings['phases'] = {};
        for (const override of overrides ?? []) {
            // Refused rather than dropped: nothing legitimate sends `embedding`
            // any more, so a request carrying one is a stale client or a direct
            // call, and letting it through silently would leave the caller
            // believing it had changed which model indexes this campaign.
            if (override.phase === 'embedding') {
                throw new BadRequestException(
                    'The embedding model is not a per-phase override: it is pinned to the campaign '
                    + 'and changed through a reindex, which prices recalculating the existing fragments',
                );
            }
            if (!OVERRIDABLE_PHASES.includes(override.phase)) {
                throw new BadRequestException(`Unknown phase: ${override.phase}`);
            }
            // The key check is the guild's, because the key is: a campaign
            // override moves which model, never who pays for it.
            phases[override.phase] = {
                ...this.validateChoice(
                    guildId,
                    { provider: override.provider, model: override.model },
                    override.phase === 'image' ? 'image' : (tierOfPhase(override.phase) ?? 'fast'),
                ),
                ...this.validateReasoning(override),
                ...this.validateLocalGeneration(override),
            };
        }

        // Merged, not replaced: writing `{ phases }` alone used to drop the rest
        // of this campaign's settings, so choosing a model for one phase quietly
        // switched the agentic summary back off. The phases are still fully
        // rewritten — this endpoint owns them — but nothing else is touched.
        const current = tenantAiSettingsRepository
            .get<TenantAiSettings>('campaign', String(campaignId))?.settings ?? {};
        tenantAiSettingsRepository.put(
            'campaign', String(campaignId), { ...current, phases }, actorUserId,
        );
        invalidateTenant(guildId);
        return this.campaignOverrides(campaignId);
    }

    /**
     * Which transcription model this campaign uses.
     *
     * Model only. The PC's address, its wake-up, the tokens and the keys are not
     * even nameable from this route — the guarantee that a campaign moves *which
     * model* and never *who pays* is the shape of this method, not a convention
     * to remember.
     */
    saveCampaignTranscription(
        guildId: string,
        campaignId: number,
        patch: UpdateCampaignTranscriptionDto,
        actorUserId: string,
    ): CampaignTranscriptionDto {
        const current = tenantAiSettingsRepository
            .get<TenantAiSettings>('campaign', String(campaignId))?.settings ?? {};
        const transcription: TranscriptionSettings = { ...current.transcription };

        if ('cloud_model' in patch) {
            const model = this.validateModelName(patch.cloud_model);
            transcription.cloud = model
                ? { model, provider: providerOfTranscriptionModel(model) ?? undefined }
                : undefined;
        }
        if ('batch_model' in patch) {
            const model = this.validateModelName(patch.batch_model);
            transcription.batch = model ? { model } : undefined;
        }
        if ('remote_model' in patch) {
            const model = this.validateModelName(patch.remote_model);
            transcription.remote = model ? { model } : undefined;
        }

        tenantAiSettingsRepository.put(
            'campaign', String(campaignId), { ...current, transcription }, actorUserId,
        );
        invalidateTenant(guildId);
        return this.readCampaignTranscription({ guildId, campaignId });
    }

    /**
     * What a phase would cost with a model that has not been chosen yet.
     *
     * The whole-session estimate cannot answer this: it prices what is already
     * configured, so by the time it moves the decision has been taken. This is
     * the figure that belongs next to an open select.
     */
    async estimatePhase(
        scope: AiScope,
        phase: AiPhase,
        provider: AIProvider,
        model: string,
        audioMinutes: number,
    ): Promise<PhaseModelCostDto> {
        if (!CONFIGURABLE_PHASES.includes(phase)) {
            throw new BadRequestException(`Unknown phase: ${phase}`);
        }
        if (!AI_PROVIDERS.includes(provider)) {
            throw new BadRequestException(`Unknown provider: ${provider}`);
        }
        const chosen = this.validateModelName(model);
        if (!chosen) throw new BadRequestException('A model is required');

        const estimate = estimatePhaseCost(scope, phase, provider, chosen, audioMinutes);
        const rate = await getUsdEurRate();

        return {
            phase,
            provider,
            model: chosen,
            audio_minutes: audioMinutes,
            input_tokens: estimate.inputTokens,
            output_tokens: estimate.outputTokens,
            cost_usd: estimate.costUsd,
            cost_eur: estimate.costUsd === null ? null : usdToEur(estimate.costUsd, rate),
            pricing_source: estimate.pricingSource,
            calibrated: estimate.calibrated,
            runs_on_your_hardware: estimate.resourceIntensive,
        };
    }

    /**
     * What this campaign will really transcribe with.
     *
     * The engine is reported but not settable here: choosing between one's own
     * PC and the cloud is choosing who pays, and that stays with the guild.
     */
    readCampaignTranscription(scope: AiScope): CampaignTranscriptionDto {
        const own = tenantAiSettingsRepository
            .get<TenantAiSettings>('campaign', String(scope.campaignId))?.settings?.transcription;
        // What is configured, and separately whether it can run: a missing key
        // must not blank out the model the table chose.
        const configured = configuredTranscription(scope);
        const resolved = resolveTranscription(scope, { ignoreProtection: true });

        return {
            engine: configured.engine,
            reason: resolved.engine === null ? resolved.reason : null,
            effective_model: configured.model,
            effective_provider: configured.provider,
            cloud_model: own?.cloud?.model ?? null,
            batch_model: own?.batch?.model ?? null,
            remote_model: own?.remote?.model ?? null,
            usd_per_minute: configured.engine === 'cloud' && configured.model
                ? transcriptionPricePerMinute(configured.model)
                : null,
        };
    }

    /**
     * Which summary pipeline this campaign uses.
     *
     * It is a campaign choice and not a guild one because two tables on the same
     * server may want different things — and often do: a long campaign with a
     * rich world gains from the agentic flow, a one-shot does not.
     */
    setCampaignFlow(
        guildId: string,
        campaignId: number,
        agenticSummary: boolean,
        actorUserId: string,
        toolCalling?: ToolCallingMode,
        explicitCache?: boolean,
        geminiTransportChoice?: GeminiTransport,
        serviceTier?: ServiceTier,
        ragSweep?: boolean,
    ): {
        agenticSummary: boolean;
        toolCalling: ToolCallingMode;
        explicitCache: boolean;
        geminiTransport: GeminiTransport;
        serviceTier: ServiceTier;
        ragSweep: boolean;
    } {
        const current = tenantAiSettingsRepository
            .get<TenantAiSettings>('campaign', String(campaignId))?.settings ?? {};

        tenantAiSettingsRepository.put(
            'campaign', String(campaignId),
            {
                ...current,
                features: {
                    ...current.features,
                    agenticSummary,
                    // Omitted means "leave it alone": the controls on the page are saved
                    // together, but a client that only knows about the older ones must not
                    // silently reset the table's choices to the instance defaults.
                    ...(toolCalling ? { toolCalling } : {}),
                    ...(explicitCache === undefined ? {} : { explicitCache }),
                    ...(geminiTransportChoice ? { geminiTransport: geminiTransportChoice } : {}),
                    ...(serviceTier ? { serviceTier } : {}),
                    /*
                     * Switching the sweep off means accepting a memory that stops matching
                     * the sheets, so the choice stays attached to whoever made it — the same
                     * shape `storage.janitor` uses, and for the same reason. Absent means
                     * nobody has been asked, which is not the same as somebody saying no.
                     */
                    ...(ragSweep === undefined ? {} : {
                        ragSweep: { enabled: ragSweep, decidedBy: actorUserId, decidedAt: Date.now() },
                    }),
                },
            },
            actorUserId,
        );
        invalidateTenant(guildId);
        return {
            agenticSummary,
            toolCalling: agentToolCallingMode({ guildId, campaignId }),
            explicitCache: explicitCacheEnabled({ guildId, campaignId }),
            geminiTransport: geminiTransport({ guildId, campaignId }),
            serviceTier: chosenServiceTier({ guildId, campaignId }),
            ragSweep: ragSweepEnabled({ guildId, campaignId }),
        };
    }

    /**
     * State of a campaign's embedding and the possible alternatives.
     *
     * The options are filtered by what the table can **actually** use: an Ollama
     * model with no reachable node, or a cloud one with no key, would be a
     * choice that fails on the first fragment.
     */
    campaignEmbedding(scope: AiScope): CampaignEmbeddingDto {
        const campaignId = scope.campaignId!;
        const current = db.prepare(
            'SELECT embedding_model, embedding_dimension, embedding_confirmed_at FROM campaigns WHERE id = ?',
        ).get(campaignId) as { embedding_model: string | null; embedding_dimension: number | null; embedding_confirmed_at: number | null };

        const fragments = db.prepare(
            'SELECT COUNT(*) AS n FROM knowledge_fragments WHERE campaign_id = ?',
        ).get(campaignId) as { n: number };

        const hasOwnOllama = tenantOllamaUrl(scope) !== null;
        const serverDefault = tenantAiSettingsRepository
            .get<TenantAiSettings>('guild', scope.guildId)?.settings?.embedding?.model;
        const availableProfiles = Object.values(EMBEDDING_MODELS)
            .filter(info => info.provider === 'ollama'
                ? hasOwnOllama
                : this.credentialStatusFor(scope.guildId, info.provider) === 'OK');
        // A legacy pin remains visible and confirmable even while its provider
        // is not currently available. Availability is a server dependency;
        // hiding the campaign's actual vector space would turn configuration
        // into guesswork precisely when production is degraded.
        const currentProfile = current?.embedding_model
            ? EMBEDDING_MODELS[current.embedding_model]
            : undefined;
        if (currentProfile && !availableProfiles.some(info => info.model === currentProfile.model)) {
            availableProfiles.unshift(currentProfile);
        }
        const options = availableProfiles
            .map(info => ({
                model: info.model,
                provider: info.provider,
                dimension: info.dimension,
                usd_per_million_tokens: info.usdPerMillionTokens,
                recommended: info.model === serverDefault,
            }));
        const recommendedModel = options.some(option => option.model === serverDefault)
            ? serverDefault!
            : null;

        const [lastJob] = aiJobRepository.listForCampaign(campaignId, {
            kind: 'embedding-reindex', limit: 1,
        });

        return {
            model: current?.embedding_model ?? null,
            confirmed: current?.embedding_confirmed_at !== null && current?.embedding_confirmed_at !== undefined,
            dimension: current?.embedding_dimension ?? null,
            fragments: fragments.n,
            recommended_model: recommendedModel,
            options,
            reindex_job: lastJob ? toReindexJobDto(lastJob) : null,
        };
    }

    estimateReindex(campaignId: number, model: string): ReindexEstimateDto {
        if (!EMBEDDING_MODELS[model]) throw new BadRequestException(`Unknown embedding model: ${model}`);
        const estimate = estimateReindex(campaignId, model);
        return {
            fragments: estimate.fragments,
            current_model: estimate.currentModel,
            target_model: estimate.targetModel,
            estimated_usd: estimate.estimatedUsd,
        };
    }

    /**
     * Accepts the work and answers immediately with something to watch.
     *
     * It used to run the whole pass inside this call, which made the browser tab
     * the only place the state existed: a reload learnt nothing and a second
     * click started a second pass over the same fragments.
     */
    reindex(guildId: string, campaignId: number, model: string, actorUserId: string): ReindexJobDto {
        return toReindexJobDto(this.reindexJobs.enqueue(guildId, campaignId, model, actorUserId));
    }

    /**
     * Estimate for a session, for the guild or for one of its campaigns.
     *
     * Without a `campaignId` the embedding row would price a fresh default
     * instead of the model a campaign already indexed with — a table with an
     * active campaign is never "starting from zero". `$listen` decides which
     * campaign the next session belongs to from the same `is_active` flag
     * (`getActiveCampaign`), so this is the same answer the recording itself
     * would give.
     */
    async estimateSession(scope: AiScope, audioMinutes: number): Promise<SessionCostEstimateDto> {
        const active = scope.campaignId ? undefined : getActiveCampaign(scope.guildId);
        const resolvedScope = active ? { ...scope, campaignId: active.id } : scope;
        const estimate = await estimateSessionCost(resolvedScope, audioMinutes);
        return {
            audio_minutes: estimate.audioMinutes,
            per_phase: estimate.perPhase.map(phase => ({
                phase: phase.phase,
                provider: phase.provider,
                model: phase.model,
                input_tokens: phase.inputTokens,
                output_tokens: phase.outputTokens,
                input_per_million: phase.inputPerMillion,
                output_per_million: phase.outputPerMillion,
                cost_usd: phase.costUsd,
                pricing_source: phase.pricingSource,
                resource_intensive: phase.resourceIntensive,
            })),
            total_usd: estimate.totalUsd,
            total_eur: estimate.totalEur,
            pricing_complete: estimate.pricingComplete,
            resource_intensive_phases: estimate.resourceIntensivePhases,
            calibrated: estimate.calibrated,
        };
    }

    /** Rates declared by the table, which win over our price list. */
    pricingOverrides(guildId: string): PricingOverrideDto[] {
        const settings = tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId)?.settings;
        return (settings?.pricingOverrides ?? []).map(o => ({
            model: o.model,
            input_per_million: o.inputPerMillion,
            output_per_million: o.outputPerMillion,
            cached_input_per_million: o.cachedInputPerMillion,
            per_image_usd: o.perImageUsd,
        }));
    }

    savePricingOverrides(
        guildId: string,
        overrides: PricingOverrideDto[],
        actorUserId: string,
    ): PricingOverrideDto[] {
        const current = tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId)?.settings ?? {};

        const parsed = (overrides ?? []).map(o => {
            const model = typeof o.model === 'string' ? o.model.trim() : '';
            if (!model) throw new BadRequestException('A model is required for each price');
            for (const value of [o.input_per_million, o.output_per_million]) {
                if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
                    throw new BadRequestException(`Invalid price for ${model}`);
                }
            }
            // Optional, and validated only when present: most declared rates
            // are for text models, which have no per-picture price to give.
            if (o.per_image_usd !== undefined && o.per_image_usd !== null) {
                if (typeof o.per_image_usd !== 'number'
                    || !Number.isFinite(o.per_image_usd)
                    || o.per_image_usd < 0) {
                    throw new BadRequestException(`Invalid per-image price for ${model}`);
                }
            }
            return {
                model,
                inputPerMillion: o.input_per_million,
                outputPerMillion: o.output_per_million,
                cachedInputPerMillion: o.cached_input_per_million,
                perImageUsd: o.per_image_usd ?? undefined,
            };
        });

        tenantAiSettingsRepository.put(
            'guild', guildId, { ...current, pricingOverrides: parsed }, actorUserId,
        );
        invalidateTenant(guildId);
        return this.pricingOverrides(guildId);
    }

    /** What a campaign will actually use, read-only. */
    effectivePhases(scope: AiScope): PhaseConfigDto[] {
        const ctx = getAiContext(scope);
        // The on-demand phases are listed here but not in `ALL_AI_PHASES`: they
        // are configurable per campaign like the others, while staying out of
        // the readiness check that decides whether a table may record at all.
        //
        // `transcription` is left out for the opposite reason `embedding` gets
        // special-cased below: `correctTranscription()` runs regex hallucination
        // filtering only, no AI call, so this phase's model never actually
        // drives anything today. Showing it here would announce a model that is
        // never used, same trap `embedding` avoids by not going through the
        // per-phase resolver at all.
        const phases = [...ALL_AI_PHASES, ...ON_DEMAND_AI_PHASES].filter(phase => phase !== 'transcription');
        return phases.flatMap((phase): PhaseConfigDto[] => {
            // Embedding does not come from the per-phase resolver: it is pinned
            // to the campaign at its first indexing, in a column of its own.
            //
            // So the row appears only once that pin exists, and disappears
            // entirely at guild scope, where a pin cannot exist at all — which
            // is also what the table's own intro promises the reader.
            // `describeEmbedding` returning null must not fall back onto
            // `ctx.phaseConfig(phase)`: that reads `ai.config.json` and would
            // announce «Ollama · nomic-embed-text», free and local, to a table
            // whose indexing is billed to a cloud provider.
            if (phase === 'embedding') {
                const embedding = describeEmbedding(scope);
                if (!embedding) return [];
                return [{
                    phase, provider: embedding.provider, model: embedding.model, tier: null,
                    reasoning_effort: null, temperature: null, context_tokens: null,
                }];
            }
            const config = ctx.phaseConfig(phase);
            return [{
                phase,
                provider: config.provider,
                model: config.model,
                tier: tierOfPhase(phase),
                // Null where the table chose nothing — which is not the same as
                // «no thinking»: the call site's own level still applies.
                reasoning_effort: config.reasoningEffort ?? null,
                temperature: config.temperature ?? null,
                context_tokens: config.contextTokens ?? null,
            }];
        });
    }

    private async probe(
        guildId: string,
        provider: AIProvider,
        model: string,
    ): Promise<{ status: SecretVerifyStatus; detail: string | null; detail_key?: ServerDetailKey | null }> {
        const creds = resolveCredentials(provider, { guildId });
        if (creds.source === 'none') {
            return { status: 'AUTH_FAILED', detail_key: 'providerNoKey', detail: 'No key is configured for this provider.' };
        }

        try {
            await probeProviderCredentials(creds, model);
            return { status: 'OK', detail: null };
        } catch (error) {
            const classified = classifyProviderError(provider, error);
            const status: SecretVerifyStatus =
                classified.kind === 'QUOTA_EXHAUSTED' ? 'QUOTA_EXHAUSTED'
                    : classified.kind === 'AUTH_FAILED' ? 'AUTH_FAILED'
                        : classified.kind === 'UNREACHABLE' ? 'UNREACHABLE'
                            // A 400 on the test model says the key was
                            // accepted: authentication went through.
                            : 'OK';
            // The provider's message may contain the key itself.
            return { status, detail: redactKeyLike(classified.raw).slice(0, 300) || null };
        }
    }

    private credentialStatuses(guildId: string): CredentialStatusDto[] {
        const metas = tenantSecretsRepository.listMeta('guild', guildId);

        return KEYED_PROVIDERS
            .filter(provider => SECRET_KEY_BY_PROVIDER[provider] !== null)
            .map(provider => {
                const secretKey = SECRET_KEY_BY_PROVIDER[provider]!;
                const meta = metas.find(m => m.secretKey === secretKey);
                return {
                    provider,
                    secret_key: secretKey,
                    configured: meta !== undefined,
                    hint: meta?.hint ?? null,
                    verify_status: meta?.verifyStatus ?? null,
                    verify_error: meta?.verifyError ?? null,
                    last_verified_at: meta?.lastVerifiedAt ?? null,
                    updated_at: meta?.updatedAt ?? null,
                };
            });
    }

    private secretKeyFor(provider: AIProvider): string {
        // This is deliberately independent from the providers offered for each
        // model family. Ollama Cloud needs a key for text even though it cannot
        // transcribe; local Ollama is the inverse and has no key at all.
        const secretKey = SECRET_KEY_BY_PROVIDER[provider];
        if (!secretKey) {
            throw new BadRequestException(`${provider} does not take an API key`);
        }
        return secretKey;
    }

    /**
     * A model name, or `undefined` for «no choice».
     *
     * Length and emptiness only. The catalogue is curated and not exhaustive, so
     * rejecting an id merely because we do not know it would be worse than the
     * typo it would catch — the provider, or the PC, says so on first use.
     */
    private validateModelName(raw: string | null | undefined): string | undefined {
        const model = typeof raw === 'string' ? raw.trim() : '';
        if (!model) return undefined;
        if (model.length > MODEL_MAX_CHARS) {
            throw new BadRequestException(`Model name too long (max ${MODEL_MAX_CHARS})`);
        }
        return model;
    }

    /**
     * Whether this table has activated a provider for model selection.
     *
     * `ollama` is the table's own hardware and takes no key. A cloud credential
     * must exist and have passed its real probe: storing opaque text cannot by
     * itself prove that the provider will accept it. Checked on write only: an
     * old configuration must remain readable after its key fails, so the page
     * can still open where someone comes to repair it.
     */
    private credentialStatusFor(
        guildId: string,
        provider: AIProvider,
    ): 'KEYLESS' | SecretVerifyStatus | null | undefined {
        const secretKey = SECRET_KEY_BY_PROVIDER[provider];
        if (!secretKey) return 'KEYLESS';
        return tenantSecretsRepository.getMeta({
            scope: 'guild', scopeId: guildId, secretKey,
        })?.verifyStatus;
    }

    /** The model family decides which providers are meaningful for the choice. */

    /**
     * The thinking level, when the provider is one whose level a table may set.
     *
     * Refused rather than dropped where it means nothing: a request that carries
     * a level for a provider that does not take one is a client that believes it
     * has changed something, and silence would let it go on believing it.
     */
    private validateReasoning(override: PhaseOverrideDto): { reasoningEffort?: ReasoningEffort } {
        const effort = override.reasoning_effort;
        if (effort === undefined || effort === null) return {};
        if (!REASONING_EFFORTS.includes(effort)) {
            throw new BadRequestException(`Unknown reasoning effort: ${effort}`);
        }
        if (!REASONING_CONFIGURABLE_PROVIDERS.includes(override.provider)) {
            throw new BadRequestException(
                `The reasoning level cannot be chosen for ${override.provider}: `
                + `it is a setting of ${REASONING_CONFIGURABLE_PROVIDERS.join(', ')} models`,
            );
        }
        return { reasoningEffort: effort };
    }

    private validateLocalGeneration(
        override: PhaseOverrideDto,
    ): { temperature?: number; contextTokens?: number } {
        const temperature = override.temperature;
        const contextTokens = override.context_tokens;
        if (temperature == null && contextTokens == null) return {};
        if (override.provider !== 'ollama' || override.phase === 'image') {
            throw new BadRequestException('Temperature and context can only be chosen for remote Ollama text models');
        }

        const result: { temperature?: number; contextTokens?: number } = {};
        if (temperature !== undefined && temperature !== null) {
            if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
                throw new BadRequestException('Temperature must be between 0 and 2');
            }
            result.temperature = temperature;
        }
        if (contextTokens !== undefined && contextTokens !== null) {
            if (!Number.isInteger(contextTokens) || contextTokens < 512 || contextTokens > MAX_REMOTE_CONTEXT_TOKENS) {
                throw new BadRequestException(`Context must be an integer between 512 and ${MAX_REMOTE_CONTEXT_TOKENS} tokens`);
            }
            result.contextTokens = contextTokens;
        }
        return result;
    }

    private validateChoice(
        guildId: string,
        choice: TierChoiceDto,
        kind: AiTier | 'image',
    ): TierChoiceDto {
        const providers = kind === 'image' ? IMAGE_PROVIDERS : AI_PROVIDERS;
        if (!providers.includes(choice.provider)) {
            throw new BadRequestException(`Unknown provider: ${choice.provider}`);
        }
        // A stored secret is not yet a usable provider. The successful probe is
        // what proves it was copied whole, has not been revoked and can make a
        // real request. The page filters the select the same way; this guard is
        // what prevents a handcrafted PUT from bypassing it.
        const credentialStatus = this.credentialStatusFor(guildId, choice.provider);
        if (credentialStatus === undefined) {
            throw new BadRequestException(
                `No API key is configured for ${choice.provider}: add the key before choosing its models`,
            );
        }
        if (credentialStatus !== 'KEYLESS' && credentialStatus !== 'OK') {
            throw new BadRequestException(
                `The API key for ${choice.provider} is not active: verify it before choosing its models`,
            );
        }
        const model = typeof choice.model === 'string' ? choice.model.trim() : '';
        if (!model) {
            throw new BadRequestException(
                kind === 'image' ? 'An image model is required' : `A model is required for the ${kind} group`,
            );
        }
        if (model.length > MODEL_MAX_CHARS) {
            throw new BadRequestException(`Model name too long (max ${MODEL_MAX_CHARS})`);
        }
        // The model is not validated against the catalogue: it is curated, not
        // exhaustive, and providers publish new ones every month. Rejecting a valid
        // id just because we do not know it would be worse than the risk of a typo,
        // which the provider reports on first use anyway.
        return { provider: choice.provider, model };
    }

    private validateEmbeddingChoice(guildId: string, choice: TierChoiceDto): TierChoiceDto {
        const profile = EMBEDDING_MODELS[choice.model];
        if (!profile || profile.provider !== choice.provider) {
            throw new BadRequestException(`Unknown embedding model: ${choice.model}`);
        }
        if (choice.provider === 'ollama') {
            if (!tenantOllamaUrl({ guildId })) {
                throw new BadRequestException('Configure the table PC before choosing a local embedding model');
            }
        } else {
            const status = this.credentialStatusFor(guildId, choice.provider);
            if (status !== 'OK') {
                throw new BadRequestException(`Verify the ${choice.provider} key before choosing its embedding model`);
            }
        }
        return { provider: choice.provider, model: profile.model };
    }
}
