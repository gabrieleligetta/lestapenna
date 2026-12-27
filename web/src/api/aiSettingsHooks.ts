import { useCallback, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, toFailure } from './client';
import { useApiRunner } from './useApiRunner';
import type { ApiFailure } from './client';
import type {
    AiCredentialTestResult,
    AiPhaseOverride,
    AiProvider,
    CampaignAiSettings,
    CampaignEmbedding,
    CampaignTranscription,
    GuildAiSettings,
    JanitorSettings,
    LegalDocumentName,
    LegalStatus,
    PhaseModelCost,
    PricingOverride,
    ProviderModels,
    ReindexEstimate,
    ReindexJob,
    RemotePcStatus,
    RemoteWhisperModels,
    ResourceChange,
    ResourceStatus,
    SessionCostEstimate,
    ShutdownResult,
    StorageProfile,
    StorageProvider,
    StorageSettings,
    StorageTestResult,
    StorageUsage,
    TierChoice,
    TranscriptionPatch,
    TranscriptionProbe,
    TranscriptionSettings,
    WakeAccepted,
    WakeMethod,
    GeminiTransport,
    ServiceTier,
    ToolCallingMode,
} from './types';

// --- The table's AI settings (BYOK) ---

export function useGuildAiSettings(guildId: string) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings'],
        queryFn: () => apiFetch<GuildAiSettings>(`/guilds/${guildId}/ai-settings`),
        enabled: !!guildId,
    });
}
/**
 * The models this table can choose from.
 *
 * The catalogue used to be cached forever, with a comment saying it was static.
 * It is not any more: a nightly job rebuilds it, and for Ollama the answer comes
 * from the table's own node — which changes the moment someone pulls a model.
 * An hour is long enough to keep a settings page snappy and short enough that a
 * refresh is not something to explain to anyone.
 */
export function useProviderModels(guildId: string, provider: AiProvider | null) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings', 'models', provider],
        queryFn: () => apiFetch<ProviderModels>(`/guilds/${guildId}/ai-settings/models?provider=${provider}`),
        enabled: !!guildId && !!provider,
        staleTime: 60 * 60 * 1000,
    });
}

/**
 * The Whisper models installed on the table's PC.
 *
 * Not retried: the usual reason for an empty answer is that the machine is off,
 * and hammering it changes nothing. The answer carries its own reason.
 */
export function useRemoteWhisperModels(guildId: string, enabled: boolean) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings', 'transcription', 'models'],
        queryFn: () => apiFetch<RemoteWhisperModels>(`/guilds/${guildId}/ai-settings/transcription/models`),
        enabled: !!guildId && enabled,
        retry: false,
        staleTime: 60 * 1000,
    });
}

/**
 * Writes to the AI settings.
 *
 * Keys are only ever sent: they never come back from any route, so the field is
 * never filled with an existing value and it is cleared after saving. `hint` is
 * all that can be shown.
 */
export function useGuildAiSettingsActions(guildId: string) {
    const queryClient = useQueryClient();

    const invalidate = useCallback(
        () => Promise.all([
            queryClient.invalidateQueries({ queryKey: ['guilds', guildId] }),
            queryClient.invalidateQueries({ queryKey: ['me', 'guilds'] }),
        ]),
        [guildId, queryClient],
    );

    const { busy, error, setError, run } = useApiRunner(invalidate);

    const base = `/guilds/${guildId}/ai-settings`;

    return {
        busy,
        error,
        setError,
        saveTiers: (patch: {
            quality?: TierChoice | null;
            fast?: TierChoice | null;
            image?: TierChoice | null;
            embedding?: TierChoice | null;
        }) =>
            run<GuildAiSettings>(base, 'PUT', patch),
        saveKey: (provider: AiProvider, apiKey: string) =>
            run<void>(`${base}/credentials/${provider}`, 'PUT', { api_key: apiKey }),
        rotateKey: (provider: AiProvider, apiKey: string) =>
            run<ResourceChange>(`${base}/credentials/${provider}/verify-and-schedule`, 'POST', { api_key: apiKey })
                .then(change => { if (change?.state === 'failed') setError(change.error); return change; }),
        disableKey: (provider: AiProvider) =>
            run<void>(`${base}/credentials/${provider}/emergency-disable`, 'POST'),
        removeKey: (provider: AiProvider) =>
            run<void>(`${base}/credentials/${provider}`, 'DELETE'),
        testKey: (provider: AiProvider) =>
            run<AiCredentialTestResult>(`${base}/credentials/${provider}/test`, 'POST'),
    };
}

/** State of the legal documents for the current user. */
export function useLegalStatus() {
    return useQuery({
        queryKey: ['me', 'legal'],
        queryFn: () => apiFetch<LegalStatus>('/me/legal'),
    });
}

/**
 * Records the acceptance.
 *
 * We send the document names, not the versions: the server decides those.
 * Declaring a version from the client would mean being able to claim to have
 * accepted a text you never saw.
 */
export function useAcceptLegal() {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const accept = useCallback(async (documents: LegalDocumentName[]) => {
        setBusy(true);
        setError(null);
        try {
            const result = await apiFetch<LegalStatus>('/me/legal', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ documents }),
            });
            await queryClient.invalidateQueries({ queryKey: ['me', 'legal'] });
            return result;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [queryClient]);

    return { accept, busy, error };
}

/** Estimate for a session of several hours, for this guild. */
export function useSessionEstimate(guildId: string, minutes: number) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings', 'session-estimate', minutes],
        queryFn: () => apiFetch<SessionCostEstimate>(
            `/guilds/${guildId}/ai-settings/session-estimate?minutes=${minutes}`,
        ),
        enabled: !!guildId,
    });
}

export function usePricingOverrides(guildId: string) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings', 'pricing'],
        queryFn: () => apiFetch<PricingOverride[]>(`/guilds/${guildId}/ai-settings/pricing`),
        enabled: !!guildId,
    });
}

/**
 * Rates declared by the table.
 *
 * They win over our price list: anyone with an enterprise discount or using the
 * Batch API really does pay something else, and imposing our prices on them
 * would be a lie about their own invoice.
 */
export function usePricingActions(guildId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const save = useCallback(async (overrides: PricingOverride[]) => {
        setBusy(true);
        setError(null);
        try {
            const result = await apiFetch<PricingOverride[]>(`/guilds/${guildId}/ai-settings/pricing`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ overrides }),
            });
            await queryClient.invalidateQueries({ queryKey: ['guilds', guildId, 'ai-settings'] });
            return result;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [guildId, queryClient]);

    return { save, busy, error };
}
export function useTranscriptionSettings(guildId: string) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings', 'transcription'],
        queryFn: () => apiFetch<TranscriptionSettings>(`/guilds/${guildId}/ai-settings/transcription`),
        enabled: !!guildId,
    });
}

/** Where this table keeps its own bytes. Never the secret half. */
export function useStorageSettings(guildId: string) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings', 'storage'],
        queryFn: () => apiFetch<StorageSettings>(`/guilds/${guildId}/ai-settings/storage`),
        enabled: !!guildId,
    });
}

/** Durable health of the guild's external AI and archive dependencies. */
export function useResourceStatus(guildId: string | null) {
    const queryClient = useQueryClient();
    const queryKey = ['guilds', guildId, 'resource-status'];
    return useQuery({
        queryKey,
        queryFn: async () => {
            const next = await apiFetch<ResourceStatus>(`/guilds/${guildId}/resource-status`);
            const previous = queryClient.getQueryData<ResourceStatus>(queryKey);
            // Completion happens in the worker, so mutation callbacks alone
            // cannot refresh credentials or rehydrate the storage form.
            const revision = (value: ResourceStatus) => JSON.stringify([
                value.state,
                value.changes.map(change => [change.id, change.state]),
                value.incidents.map(incident => incident.id),
            ]);
            if (previous && revision(previous) !== revision(next)) {
                void queryClient.invalidateQueries({ queryKey: ['guilds', guildId, 'ai-settings'] });
                void queryClient.invalidateQueries({ queryKey: ['guilds', guildId], exact: true });
                void queryClient.invalidateQueries({ queryKey: ['me', 'guilds'] });
            }
            return next;
        },
        enabled: !!guildId,
        refetchInterval: 30_000,
    });
}

export function useAcknowledgeResourceIncident(guildId: string | null) {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: (incidentId: string) => apiFetch<void>(
            `/guilds/${guildId}/resource-incidents/${incidentId}/acknowledge`,
            { method: 'POST' },
        ),
        onSuccess: () => queryClient.invalidateQueries({
            queryKey: ['guilds', guildId, 'resource-status'],
        }),
    });
}

export function useResourceChangeControl(guildId: string) {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: ({ id, action }: { id: string; action: 'resume' | 'cancel' }) =>
            apiFetch<ResourceChange>(`/guilds/${guildId}/resource-changes/${id}/${action}`, { method: 'POST' }),
        onSuccess: () => Promise.all([
            queryClient.invalidateQueries({ queryKey: ['guilds', guildId] }),
            queryClient.invalidateQueries({ queryKey: ['me', 'guilds'] }),
        ]),
    });
}

/** The stores a table can bring. Server-side data: it does not change at runtime. */
export function useStorageProviders(guildId: string) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings', 'storage-providers'],
        queryFn: () => apiFetch<StorageProvider[]>(`/guilds/${guildId}/ai-settings/storage-providers`),
        enabled: !!guildId,
        staleTime: Infinity,
    });
}

/**
 * How full the bucket is.
 *
 * Served from the durable inventory: opening the page must not spend one full
 * provider listing. A missing inventory is queued in the background and the
 * answer carries that state as its error.
 */
export function useStorageUsage(guildId: string, enabled: boolean) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings', 'storage', 'usage'],
        queryFn: () => apiFetch<StorageUsage>(`/guilds/${guildId}/ai-settings/storage/usage`),
        enabled: !!guildId && enabled,
        retry: false,
        staleTime: 60 * 1000,
    });
}

/**
 * The buckets this table used to write to.
 *
 * A migration leaves the replaced store readable — the objects written before
 * the move may live only there — and until this list existed nothing said so.
 * An old bucket that still answers reads is one somebody is still paying for.
 */
export function useStorageProfiles(guildId: string) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings', 'storage', 'profiles'],
        queryFn: () => apiFetch<StorageProfile[]>(`/guilds/${guildId}/ai-settings/storage/profiles`),
        enabled: !!guildId,
        refetchInterval: (query) => query.state.data?.some(profile =>
            !profile.inventory || ['missing', 'queued', 'running'].includes(profile.inventory.state))
            ? 2_000 : false,
    });
}

/**
 * Writes to the storage settings.
 *
 * `saveSecret` is separate from `save` for the reason every credential here is:
 * the value goes in through its own write-only route and no response ever
 * carries it back.
 */
export function useStorageActions(guildId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    // The code and its values travel with the message: the storage form says
    // these refusals in the reader's language (`storageErrorMessage`), and can
    // only do that if what the server sent survives the catch.
    const [failure, setFailure] = useState<ApiFailure | null>(null);

    const run = useCallback(async <T,>(path: string, method: string, body?: unknown): Promise<T | null> => {
        setBusy(true);
        setFailure(null);
        try {
            const result = await apiFetch<T>(path, {
                method,
                ...(body === undefined ? {} : {
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                }),
            });
            // The whole `ai-settings` subtree: `can_store` and readiness move
            // with the bucket, and they live on the parent resource.
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['guilds', guildId, 'ai-settings'] }),
                queryClient.invalidateQueries({ queryKey: ['guilds', guildId, 'resource-status'] }),
                queryClient.invalidateQueries({ queryKey: ['me', 'guilds'] }),
            ]);
            return result;
        } catch (reason) {
            setFailure(toFailure(reason));
            return null;
        } finally {
            setBusy(false);
        }
    }, [guildId, queryClient]);

    const base = `/guilds/${guildId}/ai-settings/storage`;

    return {
        busy,
        failure,
        setFailure,
        save: (body: {
            provider: string;
            endpoint_fields: Record<string, string>;
            bucket: string;
            access_key_id: string;
            // `decided` travels only from the cleanup step: it is what stamps
            // who took on the retention, and a draft saved two steps earlier must
            // not do that on their behalf.
            janitor?: Partial<JanitorSettings> & { decided?: boolean };
        }) => run<StorageSettings>(base, 'PUT', body),
        saveSecret: (value: string) => run<void>(`${base}/secret`, 'PUT', { value }),
        migrate: (body: {
            provider: string;
            endpoint_fields: Record<string, string>;
            bucket: string;
            access_key_id: string;
            secret_access_key: string;
            mode: 'copy' | 'keep_readonly' | 'detach';
            janitor?: Partial<JanitorSettings>;
        }) => run<ResourceChange>(`${base}/migrations`, 'POST', body).then(async change => {
            if (change?.state === 'failed') setFailure(toFailure(new Error(change.error ?? 'Verification failed')));
            await queryClient.invalidateQueries({ queryKey: ['guilds', guildId, 'resource-status'] });
            return change;
        }),
        removeSecret: () => run<void>(`${base}/secret`, 'DELETE'),
        setProfileStatus: (profileId: string, status: 'fallback' | 'detached') =>
            run<StorageProfile[]>(`${base}/profiles/${profileId}`, 'PUT', { status }),
        rebuildProfileInventory: (profileId: string) =>
            run(`${base}/profiles/${profileId}/inventory/rebuild`, 'POST'),
        test: () => run<StorageTestResult>(`${base}/test`, 'POST'),
    };
}

export function useWakeMethods(guildId: string) {
    return useQuery({
        queryKey: ['guilds', guildId, 'ai-settings', 'wake-methods'],
        queryFn: () => apiFetch<WakeMethod[]>(`/guilds/${guildId}/ai-settings/wake-methods`),
        enabled: !!guildId,
        staleTime: Infinity, // the list of methods does not change at runtime
    });
}

/**
 * Writes to the transcription settings.
 *
 * `test` and `wake` are two deliberately distinct actions: a boot legitimately
 * takes minutes, and hiding it inside the test would make a PC that is merely
 * starting up look broken.
 */
export function useTranscriptionActions(guildId: string) {
    const queryClient = useQueryClient();

    const invalidate = useCallback(
        () => queryClient.invalidateQueries({ queryKey: ['guilds', guildId, 'ai-settings'] }),
        [guildId, queryClient],
    );
    const { busy, error, run } = useApiRunner(invalidate);

    const base = `/guilds/${guildId}/ai-settings/transcription`;

    return {
        busy,
        error,
        save: (patch: TranscriptionPatch) => run<TranscriptionSettings>(base, 'PUT', patch),
        test: () => run<TranscriptionProbe>(`${base}/test`, 'POST'),
        // Returns as soon as the magic packet has left: a boot takes minutes,
        // and the page follows the machine through `useRemotePcStatus`.
        wake: () => run<WakeAccepted>(`${base}/wake`, 'POST'),
        shutdown: () => run<ShutdownResult>(`${base}/shutdown`, 'POST'),
        saveWakeSecret: (method: string, field: string, value: string) =>
            run<void>(`/guilds/${guildId}/ai-settings/wake-secrets/${method}/${field}`, 'PUT', { value }),
        saveAuthToken: (value: string) => run<void>(`${base}/auth-token`, 'PUT', { value }),
        saveShutdownToken: (value: string) => run<void>(`${base}/shutdown-token`, 'PUT', { value }),
    };
}

/**
 * The state of the table's machine.
 *
 * `refetchInterval` is driven by the caller and is off at rest: a home computer
 * on somebody's tailnet should not be polled all evening because a settings
 * page happens to be open in a tab. While it boots, it is exactly what draws
 * the progress.
 */
export function useRemotePcStatus(
    guildId: string,
    enabled: boolean,
    refetchInterval: number | false = false,
    /**
     * The address currently typed, when it is not the one already saved.
     *
     * The check has to answer about what is on screen: someone types their
     * machine's address, presses the button before saving, and would otherwise be
     * told «not configured» about a computer that is on and answering. Sent only
     * when it differs from the stored value, and only by someone who could save
     * it — the API refuses an unsaved address to anyone else, because probing an
     * arbitrary one is a reach a plain member does not have.
     */
    candidateUrl?: string,
) {
    const query = candidateUrl ? `?url=${encodeURIComponent(candidateUrl)}` : '';
    return useQuery({
        // The candidate is part of the key: typing a new address and pressing the
        // button must not be answered from the cache of the previous one.
        queryKey: ['guilds', guildId, 'ai-settings', 'transcription', 'status', candidateUrl ?? null],
        queryFn: () => apiFetch<RemotePcStatus>(`/guilds/${guildId}/ai-settings/transcription/status${query}`),
        enabled: !!guildId && enabled,
        refetchInterval,
        // A machine that does not answer is an answer, not a failure to retry.
        retry: false,
        staleTime: 0,
    });
}

/** What this campaign will actually use, and the overrides set on it. */
export function useCampaignAiSettings(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'ai-settings'],
        queryFn: () => apiFetch<CampaignAiSettings>(`/campaigns/${campaignId}/ai-settings/effective`),
        enabled: !!campaignId,
    });
}

/**
 * Per-phase overrides, from a campaign's advanced settings.
 *
 * Models only: the keys belong to the server and cannot be named from here.
 * The advanced section moves which model, never who pays.
 */
export function useCampaignAiPhaseActions(campaignId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const save = useCallback(async (overrides: AiPhaseOverride[]) => {
        setBusy(true);
        setError(null);
        try {
            const result = await apiFetch<AiPhaseOverride[]>(
                `/campaigns/${campaignId}/ai-settings/phases`,
                {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ overrides }),
                },
            );
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'ai-settings'] });
            return result;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [campaignId, queryClient]);

    return { save, busy, error };
}

/**
 * What one phase would cost with a model that has not been chosen yet.
 *
 * Keyed on the candidate, so switching between two models in a select shows
 * each figure once and then serves it from cache — the question «and if I
 * picked this one?» is asked repeatedly, and it should not cost a round trip
 * every time.
 */
export function usePhaseCostEstimate(
    campaignId: string,
    phase: string,
    provider: AiProvider | null,
    model: string,
) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'ai-settings', 'phase-estimate', phase, provider, model],
        queryFn: () => apiFetch<PhaseModelCost>(
            `/campaigns/${campaignId}/ai-settings/phase-estimate`
            + `?phase=${encodeURIComponent(phase)}`
            + `&provider=${encodeURIComponent(provider ?? '')}`
            + `&model=${encodeURIComponent(model)}`,
        ),
        enabled: !!campaignId && !!provider && model.trim() !== '',
        retry: false,
        staleTime: 5 * 60 * 1000,
    });
}

/** A campaign's transcription model. The engine stays the guild's. */
export function useCampaignTranscription(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'ai-settings', 'transcription'],
        queryFn: () => apiFetch<CampaignTranscription>(`/campaigns/${campaignId}/ai-settings/transcription`),
        enabled: !!campaignId,
    });
}

export function useCampaignTranscriptionActions(campaignId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const save = useCallback(async (patch: {
        cloud_model?: string | null;
        batch_model?: string | null;
        remote_model?: string | null;
    }) => {
        setBusy(true);
        setError(null);
        try {
            const result = await apiFetch<CampaignTranscription>(
                `/campaigns/${campaignId}/ai-settings/transcription`,
                {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(patch),
                },
            );
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'ai-settings'] });
            return result;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [campaignId, queryClient]);

    return { save, busy, error };
}

export function useCampaignEmbedding(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'ai-settings', 'embedding'],
        queryFn: () => apiFetch<CampaignEmbedding>(`/campaigns/${campaignId}/ai-settings/embedding`),
        enabled: !!campaignId,
        // A pass rewrites the campaign's memory a batch at a time and says so on
        // its row: while one is moving, ask again — this is the only thing that
        // makes progress visible to a tab that was opened after it started.
        refetchInterval: (query) => {
            const status = query.state.data?.reindex_job?.status;
            return status === 'queued' || status === 'running' ? 2000 : false;
        },
    });
}

/**
 * Changing the embedding model, with a reindex.
 *
 * The estimate is asked for first: changing model makes everything the campaign
 * remembers invisible until the vectors have been recomputed, and how much that
 * costs depends on how many fragments it has accumulated.
 */
export function useCampaignEmbeddingActions(campaignId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const estimate = useCallback(
        (model: string) => apiFetch<ReindexEstimate>(
            `/campaigns/${campaignId}/ai-settings/embedding/estimate?model=${encodeURIComponent(model)}`,
        ),
        [campaignId],
    );

    const reindex = useCallback(async (model: string) => {
        setBusy(true);
        setError(null);
        try {
            const result = await apiFetch<ReindexJob>(
                `/campaigns/${campaignId}/ai-settings/embedding/reindex`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ model }),
                },
            );
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'ai-settings'] });
            return result;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [campaignId, queryClient]);

    return { estimate, reindex, busy, error };
}

/** Choice of the summary pipeline, per campaign. */
export function useCampaignFlowActions(campaignId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const save = useCallback(async (
        agenticSummary: boolean,
        toolCalling: ToolCallingMode,
        explicitCache: boolean,
        geminiTransport: GeminiTransport,
        serviceTier: ServiceTier,
        ragSweep: boolean,
    ) => {
        setBusy(true);
        setError(null);
        try {
            const result = await apiFetch<{
                agentic_summary: boolean;
                tool_calling: ToolCallingMode;
                explicit_cache: boolean;
                gemini_transport: GeminiTransport;
                service_tier: ServiceTier;
                rag_sweep: boolean;
            }>(
                `/campaigns/${campaignId}/ai-settings/flow`,
                {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        agentic_summary: agenticSummary,
                        tool_calling: toolCalling,
                        explicit_cache: explicitCache,
                        gemini_transport: geminiTransport,
                        service_tier: serviceTier,
                        rag_sweep: ragSweep,
                    }),
                },
            );
            await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'ai-settings'] });
            return result;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [campaignId, queryClient]);

    return { save, busy, error };
}
