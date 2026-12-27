import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from './client';
import { useApiRunner } from './useApiRunner';
import { useCallback, useState } from 'react';
import type {
    AppInfo,
    CampaignOverview,
    CampaignSummary,
    CrudEntityType,
    EventEditableType,
    DeckChoice,
    DuplicatesResult,
    EntityDeleteResult,
    EntityFragment,
    EntityRow,
    EntityType,
    EventMutation,
    EventedEntityType,
    FactionDetail,
    FactionMember,
    GuildSummary,
    HistoryEvent,
    Me,
    MergeableEntityType,
    MergePreview,
    MergeResult,
    DuplicateMember,
    Page,
    Party,
    QuestLifecycleSuggestion,
    BioRegenEstimate,
    BioRegenStart,
    CampaignMember,
    CampaignMembership,
    CampaignSettings,
    CampaignInvite,
    CharacterSheet,
    CharacterSheetPatch,
    CreateCampaignInput,
} from './types';
import type { VoiceTable } from './types';

export function useMe() {
    return useQuery({
        queryKey: ['me'],
        queryFn: () => apiFetch<Me>('/me'),
        retry: false, // a 401 means "not logged in", not a transient failure
    });
}

/**
 * The instance's own links and licence.
 *
 * Configuration, not data: it changes when someone edits an env var and
 * restarts, so re-fetching it on every window focus would be pure noise. It is
 * also the one query that must work logged out — the support bar sits on the
 * login page too.
 */
export function useAppInfo() {
    return useQuery({
        queryKey: ['app-info'],
        queryFn: () => apiFetch<AppInfo>('/app-info'),
        staleTime: Infinity,
        retry: false,
    });
}

export function useGuilds() {
    return useQuery({
        queryKey: ['me', 'guilds'],
        queryFn: () => apiFetch<GuildSummary[]>('/me/guilds'),
        refetchInterval: 30_000,
    });
}

export function useGuild(guildId: string) {
    return useQuery({
        queryKey: ['guilds', guildId],
        queryFn: () => apiFetch<GuildSummary>(`/guilds/${guildId}`),
        enabled: !!guildId,
    });
}

/** Shared so the shelf of decks can warm this exact entry before navigating. */
function guildCampaignsQuery(guildId: string) {
    return {
        queryKey: ['guilds', guildId, 'campaigns'] as const,
        queryFn: () => apiFetch<CampaignSummary[]>(`/guilds/${guildId}/campaigns`),
    };
}

/**
 * The deck of a server, as its administrators set it.
 *
 * Busy/error state and a refetch afterwards, no useMutation — the same shape as
 * every other write in this file. The list of servers is refreshed too: the
 * shelf on the other page draws its decks from that response, and a deck that
 * changed here would otherwise stay the old colour until a reload.
 */
export function useGuildDeck(guildId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const save = useCallback(
        async (patch: Partial<DeckChoice>) => {
            setBusy(true);
            setError(null);
            try {
                await apiFetch<DeckChoice>(`/guilds/${guildId}/deck`, {
                    method: 'PATCH',
                    // `apiFetch` sets Accept and nothing else: without this the
                    // body arrives as text, Fastify hands the controller a
                    // string, every field reads as «not sent» — and the save
                    // answers 200 having changed nothing at all.
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(patch),
                });
                await Promise.all([
                    queryClient.invalidateQueries({ queryKey: ['guilds', guildId], exact: true }),
                    queryClient.invalidateQueries({ queryKey: ['me', 'guilds'] }),
                ]);
            } catch (reason) {
                setError(reason instanceof Error ? reason.message : String(reason));
                throw reason;
            } finally {
                setBusy(false);
            }
        },
        [guildId, queryClient],
    );

    return { save, busy, error };
}

export function useGuildCampaigns(guildId: string) {
    return useQuery({
        ...guildCampaignsQuery(guildId),
        enabled: !!guildId,
    });
}

/**
 * Fetches a server's campaigns ahead of being asked for them.
 *
 * The deck of a server deals its cards and then navigates, mid-flight, to the
 * shelf that catches them. If the campaigns are still on their way when that
 * page mounts it opens on «Loading» instead, and one movement reads as two — so
 * the pointer resting on a deck, or the focus landing on it, starts the fetch.
 */
export function usePrefetchGuildCampaigns() {
    const queryClient = useQueryClient();
    return useCallback(
        (guildId: string) => {
            if (!guildId) return;
            void queryClient.prefetchQuery(guildCampaignsQuery(guildId));
        },
        [queryClient],
    );
}

export function useCampaignOverview(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId],
        queryFn: () => apiFetch<CampaignOverview>(`/campaigns/${campaignId}`),
        enabled: !!campaignId,
    });
}

export function useCampaignPermissions(campaignId: string) {
    const { data, isLoading } = useCampaignOverview(campaignId);
    return {
        role: data?.myRole ?? null,
        canWrite: data?.canWrite ?? false,
        canManageMembers: data?.canManageMembers ?? false,
        isLoading,
    };
}

export function useParty(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'party'],
        queryFn: () => apiFetch<Party>(`/campaigns/${campaignId}/party`),
        enabled: !!campaignId,
    });
}

export function useFactionDetail(campaignId: string, shortId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'factions', shortId],
        queryFn: () => apiFetch<FactionDetail>(`/campaigns/${campaignId}/factions/${shortId}`),
        enabled: !!campaignId && !!shortId,
    });
}

export function useFactionMembers(campaignId: string, shortId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'factions', shortId, 'members'],
        queryFn: () => apiFetch<Page<FactionMember>>(`/campaigns/${campaignId}/factions/${shortId}/members?limit=100`),
        enabled: !!campaignId && !!shortId,
    });
}

/**
 * Setting and ending a faction's memberships. Everything under the faction is
 * refreshed afterwards: its members, its alignment (a new member brings their
 * actions) and its timeline (each change is logged there).
 */
export function useFactionMemberMutations(campaignId: string, factionShortId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const run = useCallback(
        async (path: string, init: RequestInit): Promise<boolean> => {
            setBusy(true);
            setError(null);
            try {
                await apiFetch<void>(`/campaigns/${campaignId}/factions/${encodeURIComponent(factionShortId)}/members${path}`, init);
                await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'factions'] }).catch(() => undefined);
                return true;
            } catch (reason) {
                setError(reason instanceof Error ? reason.message : 'Request failed');
                return false;
            } finally {
                setBusy(false);
            }
        },
        [campaignId, factionShortId, queryClient],
    );

    const setMember = useCallback(
        (member: { entityType: FactionMember['entityType']; shortId: string; role: string; notes?: string }) =>
            run('', { method: 'PUT', body: JSON.stringify(member) }),
        [run],
    );

    const removeMember = useCallback(
        (entityType: FactionMember['entityType'], shortId: string) =>
            run(`/${entityType}/${encodeURIComponent(shortId)}`, { method: 'DELETE' }),
        [run],
    );

    return { setMember, removeMember, busy, error, setError };
}

export interface EntityListParams {
    limit?: number;
    offset?: number;
    status?: string; // quests only
    /** Public sort key from the API's whitelist; an unknown one falls back server-side. */
    sort?: string;
    dir?: 'asc' | 'desc';
    q?: string;
    category?: string; // inventory only
    session?: string; // inventory only
    depleted?: boolean; // inventory only: also list what the party used up
}

export function useCampaignEntityList(campaignId: string, entityType: EntityType, params: EntityListParams = {}) {
    const query = new URLSearchParams();
    if (params.limit) query.set('limit', String(params.limit));
    if (params.offset) query.set('offset', String(params.offset));
    if (params.status) query.set('status', params.status);
    if (params.sort) query.set('sort', params.sort);
    if (params.dir) query.set('dir', params.dir);
    if (params.q) query.set('q', params.q);
    if (params.category) query.set('category', params.category);
    if (params.session) query.set('session', params.session);
    if (params.depleted) query.set('depleted', 'true');
    const qs = query.toString();

    return useQuery({
        queryKey: ['campaigns', campaignId, entityType, params],
        queryFn: () => apiFetch<Page<EntityRow>>(`/campaigns/${campaignId}/${entityType}${qs ? `?${qs}` : ''}`),
        enabled: !!campaignId,
    });
}

/** `id` is the short_id, for every species. Not valid for timeline/sessions (see useTimelineEventDetail/useSessionDetail). */
export function useEntityDetail<T = EntityRow>(campaignId: string, entityType: EventedEntityType, id: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, entityType, id],
        queryFn: () => apiFetch<T>(`/campaigns/${campaignId}/${entityType}/${id}`),
        enabled: !!campaignId && !!id,
    });
}

export function useQuestLifecycleSuggestions(campaignId: string, enabled = true) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'quests', 'lifecycle-suggestions'],
        queryFn: () =>
            apiFetch<QuestLifecycleSuggestion[]>(
                `/campaigns/${campaignId}/quests/lifecycle-suggestions?status=PENDING`,
            ),
        enabled: enabled && !!campaignId,
    });
}

export function useEntityEvents(campaignId: string, entityType: EventedEntityType, id: string, params: EntityListParams = {}) {
    const query = new URLSearchParams();
    if (params.limit) query.set('limit', String(params.limit));
    if (params.offset) query.set('offset', String(params.offset));
    const qs = query.toString();

    return useQuery({
        queryKey: ['campaigns', campaignId, entityType, id, 'events', params],
        queryFn: () =>
            apiFetch<Page<HistoryEvent>>(`/campaigns/${campaignId}/${entityType}/${id}/events${qs ? `?${qs}` : ''}`),
        enabled: !!campaignId && !!id,
    });
}

export function useTimelineEventDetail(campaignId: string, shortId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'timeline', shortId],
        queryFn: () => apiFetch<EntityRow>(`/campaigns/${campaignId}/timeline/${shortId}`),
        enabled: !!campaignId && !!shortId,
    });
}

/**
 * The memory fragments linked to an entity.
 *
 * `gcTime: 0` as for the session transcript: this is the raw text the Bardo
 * remembers, often long, and there is no point keeping it cached once the panel
 * has been closed.
 */
export function useEntityFragments(
    campaignId: string,
    entityType: CrudEntityType,
    id: string,
    enabled: boolean,
) {
    return useQuery({
        queryKey: ['campaigns', campaignId, entityType, id, 'fragments'],
        queryFn: () =>
            apiFetch<Page<EntityFragment>>(
                `/campaigns/${campaignId}/${entityType}/${id}/fragments?limit=100`,
            ),
        enabled: enabled && !!campaignId && !!id,
        gcTime: 0,
    });
}

/**
 * Writes to an entity: create, update, delete, plus corrections to the history
 * and pruning of the fragments.
 *
 * Follows the convention already used for merge — imperative apiFetch with
 * busy/error state and `invalidateQueries` afterwards, no useMutation — so
 * every mutation in the SPA behaves the same way.
 */
export function useEntityMutations(campaignId: string, entityType: EventEditableType) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const refresh = useCallback(
        () =>
            Promise.all([
                queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId], exact: true }),
                queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, entityType] }),
            ]).catch(() => undefined),
        [campaignId, entityType, queryClient],
    );

    const run = useCallback(
        async <T,>(path: string, method: string, body?: unknown): Promise<T | null> => {
            setBusy(true);
            setError(null);
            try {
                const result = await apiFetch<T>(`/campaigns/${campaignId}${path}`, {
                    method,
                    ...(body === undefined
                        ? {}
                        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
                });
                await refresh();
                return result;
            } catch (reason) {
                setError(reason instanceof Error ? reason.message : 'Request failed');
                return null;
            } finally {
                setBusy(false);
            }
        },
        [campaignId, refresh],
    );

    const createEntity = useCallback(
        (fields: Record<string, unknown>) =>
            run<EntityRow>(`/${entityType}`, 'POST', fields),
        [entityType, run],
    );

    const updateEntity = useCallback(
        (shortId: string, fields: Record<string, unknown>) =>
            run<EntityRow>(`/${entityType}/${encodeURIComponent(shortId)}`, 'PATCH', fields),
        [entityType, run],
    );

    const deleteEntity = useCallback(
        (shortId: string) =>
            run<EntityDeleteResult>(`/${entityType}/${encodeURIComponent(shortId)}`, 'DELETE'),
        [entityType, run],
    );

    const updateEvent = useCallback(
        (shortId: string, eventId: number, mutation: EventMutation) =>
            run<void>(`/${entityType}/${encodeURIComponent(shortId)}/events/${eventId}`, 'PATCH', mutation),
        [entityType, run],
    );

    const deleteEvent = useCallback(
        (shortId: string, eventId: number) =>
            run<void>(`/${entityType}/${encodeURIComponent(shortId)}/events/${eventId}`, 'DELETE'),
        [entityType, run],
    );

    const deleteFragment = useCallback(
        (shortId: string, fragmentId: number) =>
            run<void>(
                `/${entityType}/${encodeURIComponent(shortId)}/fragments/${fragmentId}`,
                'DELETE',
            ),
        [entityType, run],
    );

    return {
        busy,
        error,
        setError,
        createEntity,
        updateEntity,
        deleteEntity,
        updateEvent,
        deleteEvent,
        deleteFragment,
    };
}

// --- Merge duplicates ---

/** Detect duplicate clusters for a campaign + entity type. `semantic=1` enables
 *  embedding-based semantic dup detection (slower, reuses stored RAG vectors). */
export function useDuplicateClusters(campaignId: string, entityType: MergeableEntityType, semantic = false, enabled = true) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'merge', entityType, 'duplicates', { semantic }],
        queryFn: () =>
            apiFetch<DuplicatesResult>(
                `/campaigns/${campaignId}/merge/${entityType}/duplicates${semantic ? '?semantic=1' : ''}`,
            ),
        enabled: !!campaignId && enabled,
    });
}

/** Imperative merge (N→1). Follows the codebase convention: manual apiFetch in a
 *  handler with busy/error state, then invalidateQueries — no useMutation. */
export function useMergeDuplicates(campaignId: string, entityType: MergeableEntityType) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const merge = useCallback(
        async (args: {
            keepShortId: string;
            dropShortIds: string[];
            description?: string;
            autoMergeDescription?: boolean;
            confirmManualMerge?: boolean;
            finalName?: string;
        }): Promise<MergeResult | null> => {
            setBusy(true);
            setError(null);
            try {
                const result = await apiFetch<MergeResult>(
                    `/campaigns/${campaignId}/merge/${entityType}`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            keep_short_id: args.keepShortId,
                            drop_short_ids: args.dropShortIds,
                            description: args.description,
                            auto_merge_description: args.autoMergeDescription,
                            confirm_manual_merge: args.confirmManualMerge,
                            final_name: args.finalName,
                        }),
                    },
                );
                // The mutation is already over by the time we get `result`: an error
                // during the refresh must not turn a successful merge into "failed".
                // We only invalidate overview + the family involved, in the background.
                void Promise.all([
                    queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId], exact: true }),
                    queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, entityType] }),
                    // Or the duplicate finder goes on proposing the group just merged.
                    queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'merge', entityType] }),
                ]).catch(() => undefined);
                return result;
            } catch (reason) {
                setError(reason instanceof Error ? reason.message : 'Merge failed');
                return null;
            } finally {
                setBusy(false);
            }
        },
        [campaignId, entityType, queryClient],
    );

    return { merge, busy, error };
}

/** Preview (read-only diff) of a merge: what survives / what is lost across record
 *  fields, history events, and RAG fragments, given a survivor + selected drops +
 *  optional final name. Used by the confirm step to show the consequences before
 *  the two-step confirm. */
export function useMergePreview(campaignId: string, entityType: MergeableEntityType) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [preview, setPreview] = useState<MergePreview | null>(null);

    const fetchPreview = useCallback(
        async (args: {
            keepShortId: string;
            dropShortIds: string[];
            finalName?: string;
            description?: string;
        }): Promise<void> => {
            setBusy(true);
            setError(null);
            try {
                const result = await apiFetch<MergePreview>(
                    `/campaigns/${campaignId}/merge/${entityType}/preview`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            keep_short_id: args.keepShortId,
                            drop_short_ids: args.dropShortIds,
                            final_name: args.finalName,
                            description: args.description,
                        }),
                    },
                );
                setPreview(result);
            } catch (reason) {
                setError(reason instanceof Error ? reason.message : 'Preview failed');
                setPreview(null);
            } finally {
                setBusy(false);
            }
        },
        [campaignId, entityType],
    );

    return { preview, busy, error, fetchPreview, setPreview };
}

/** Fetch member details (history, RAG, manual) for a set of entities the user
 *  selected manually from the list — no detection. Used by the merge modal when
 *  driven by explicit list selection. */
export function useMergeMembers(campaignId: string, entityType: MergeableEntityType) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [members, setMembers] = useState<DuplicateMember[] | null>(null);

    const fetchMembers = useCallback(
        async (shortIds: string[]): Promise<void> => {
            setBusy(true);
            setError(null);
            try {
                const result = await apiFetch<DuplicateMember[]>(
                    `/campaigns/${campaignId}/merge/${entityType}/members`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ short_ids: shortIds }),
                    },
                );
                setMembers(result);
            } catch (reason) {
                setError(reason instanceof Error ? reason.message : 'Failed to load members');
                setMembers(null);
            } finally {
                setBusy(false);
            }
        },
        [campaignId, entityType],
    );

    return { members, busy, error, fetchMembers, setMembers };
}

// --- Table, world and character sheet ------------------------------------

/**
 * Who is in voice right now, and whether the Bard could name them.
 *
 * Polled, because it is the one thing on the setup page that changes while
 * somebody is looking at it: people join the channel as the session gathers.
 */
export function useVoiceTable(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'voice'],
        queryFn: () => apiFetch<VoiceTable>(`/campaigns/${campaignId}/voice`),
        enabled: !!campaignId,
        refetchInterval: 15_000,
    });
}

export function useCampaignMembers(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'members'],
        queryFn: () => apiFetch<CampaignMember[]>(`/campaigns/${campaignId}/members`),
        enabled: !!campaignId,
    });
}

export function useCampaignMembership(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'members', 'me'],
        queryFn: () => apiFetch<CampaignMembership>(`/campaigns/${campaignId}/members/me`),
        enabled: !!campaignId,
    });
}

export function useCampaignSettings(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'settings'],
        queryFn: () => apiFetch<CampaignSettings>(`/campaigns/${campaignId}/settings`),
        enabled: !!campaignId,
    });
}

export function useCampaignAdminActions(campaignId: string) {
    const queryClient = useQueryClient();

    const invalidate = useCallback(() => Promise.all([
        queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'settings'] }),
        queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'members'] }),
        // The name and year also appear in the header and in the campaign list.
        queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId] }),
        queryClient.invalidateQueries({ queryKey: ['guilds'] }),
    ]), [campaignId, queryClient]);

    const { busy, error, setError, run } = useApiRunner(invalidate);

    return {
        busy,
        error,
        setError,
        // `year_zero` is written but never read back: it restarts the calendar
        // and records the event the count starts from, so it belongs to the
        // patch and not to the settings.
        updateSettings: (patch: Partial<Omit<CampaignSettings, 'id'>> & { year_zero?: string }) =>
            run<CampaignSettings>(`/campaigns/${campaignId}/settings`, 'PATCH', patch),
        setMemberRole: (userId: string, role: 'MASTER' | 'PLAYER') =>
            run<void>(`/campaigns/${campaignId}/members/${encodeURIComponent(userId)}`, 'PATCH', { role }),
        removeMember: (userId: string) =>
            run<void>(`/campaigns/${campaignId}/members/${encodeURIComponent(userId)}`, 'DELETE'),
        // Which campaign the next recording belongs to. Any member may say it,
        // like `/selectcampaign` in chat: it is the choice of what you are
        // about to play, not an administrative act.
        activate: () => run<CampaignSettings>(`/campaigns/${campaignId}/activate`, 'POST'),
    };
}

export function useCreateCampaign(guildId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const create = useCallback(async (input: CreateCampaignInput): Promise<CampaignSummary | null> => {
        setBusy(true);
        setError(null);
        try {
            const created = await apiFetch<CampaignSummary>(`/guilds/${guildId}/campaigns`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(input),
            });
            await queryClient.invalidateQueries({ queryKey: ['guilds', guildId, 'campaigns'] });
            return created;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [guildId, queryClient]);

    return { create, busy, error, setError };
}

/**
 * Every character you have had at this table, the one you play now first.
 *
 * One request rather than two: the panel needs the active sheet to edit and the
 * rest to show, and asking for «mine» by name spares the caller from having to
 * know its own public id before it has one.
 */
export function useMyCharacters(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'characters', 'mine'],
        queryFn: () => apiFetch<CharacterSheet[]>(`/campaigns/${campaignId}/characters/me/all`),
        enabled: !!campaignId,
        retry: false,
    });
}

/** The link a master hands to somebody joining a table already under way. */
export function useCampaignInvite(campaignId: string, enabled: boolean) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'invite'],
        queryFn: () => apiFetch<CampaignInvite>(`/campaigns/${campaignId}/invite`),
        enabled: !!campaignId && enabled,
        retry: false,
    });
}

export function useCharacterActions(campaignId: string) {
    const queryClient = useQueryClient();

    const invalidate = useCallback(() => Promise.all([
        queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'characters'] }),
        queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'party'] }),
        queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'members'] }),
        queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId] }),
    ]), [campaignId, queryClient]);

    const { busy, error, setError, run } = useApiRunner(invalidate);

    return {
        busy,
        error,
        setError,
        saveOwnSheet: (patch: Partial<CharacterSheetPatch>) =>
            run<CharacterSheet>(`/campaigns/${campaignId}/characters/me`, 'PUT', patch),
        createOwn: (patch: Partial<CharacterSheetPatch>) =>
            run<CharacterSheet>(`/campaigns/${campaignId}/characters/me`, 'POST', patch),
        saveSheet: (shortId: string, patch: Partial<CharacterSheetPatch>) =>
            run<CharacterSheet>(`/campaigns/${campaignId}/characters/${encodeURIComponent(shortId)}/sheet`, 'PATCH', patch),
        /**
         * Ends the character you are playing without manufacturing a successor.
         *
         * Yours alone, and it spends nothing: whether your character died is not
         * somebody else's call, and no model is asked anything about it.
         */
        succeedOwn: (previousStatus: 'DEAD' | 'RETIRED') =>
            run<CharacterSheet>(`/campaigns/${campaignId}/characters/me/succeed`, 'POST', {
                previous_status: previousStatus,
            }),
        activateOwn: (shortId: string) =>
            run<CharacterSheet>(`/campaigns/${campaignId}/characters/${encodeURIComponent(shortId)}/activate`, 'POST'),
        estimateBio: (shortId: string) => apiFetch<BioRegenEstimate>(
            `/campaigns/${campaignId}/characters/${encodeURIComponent(shortId)}/bio/estimate`,
        ),
        regenerateBio: (shortId: string) =>
            run<BioRegenStart>(`/campaigns/${campaignId}/characters/${encodeURIComponent(shortId)}/bio`, 'POST'),
    };
}

export function useMembershipActions(campaignId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const run = useCallback(async <T,>(path: string, body?: unknown): Promise<T | null> => {
        setBusy(true);
        setError(null);
        try {
            const result = await apiFetch<T>(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body ?? {}),
            });
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId] }),
                queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'members'] }),
                queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'party'] }),
                queryClient.invalidateQueries({ queryKey: ['guilds'] }),
            ]);
            return result;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [campaignId, queryClient]);

    return {
        busy,
        error,
        setError,
        join: async (recapEmail?: string | null) => {
            setBusy(true);
            setError(null);
            try {
                const result = await apiFetch<CampaignMembership>(`/campaigns/${campaignId}/members/me`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(recapEmail === undefined ? {} : { recap_email: recapEmail }),
                });
                await Promise.all([
                    queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId] }),
                    queryClient.invalidateQueries({ queryKey: ['guilds'] }),
                ]);
                return result;
            } catch (reason) {
                setError(reason instanceof Error ? reason.message : 'Request failed');
                return null;
            } finally {
                setBusy(false);
            }
        },
        nominateDm: (userId: string) => run<CampaignMember>(`/campaigns/${campaignId}/dm`, { user_id: userId }),
    };
}

export * from './aiSettingsHooks';

export * from './mediaHooks';

export * from './sessionHooks';

export * from './chatHooks';
