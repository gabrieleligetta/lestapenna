import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from './client';
import type {
    AiJob,
    EntityImage,
    EntityProfile,
    MediaEntityType,
    MentionOption,
    MyAiJobs,
    ReferenceCandidate,
    ReferenceImage,
    ReferencePreset,
    ReferenceScope,
    Scene,
} from './types';
import { TERMINAL_AI_JOB_STATUSES } from './types';

/** The campaign's own pictures, newest first; optionally only those showing one subject. */
export function useScenes(campaignId: string, subject?: { type: string; key: string } | null) {
    const query = subject ? `?subjectType=${subject.type}&subjectKey=${encodeURIComponent(subject.key)}` : '';
    return useQuery({
        queryKey: ['campaigns', campaignId, 'scenes', subject?.type ?? '', subject?.key ?? ''],
        queryFn: () => apiFetch<Scene[]>(`/campaigns/${campaignId}/scenes${query}`),
        enabled: !!campaignId,
    });
}
/** The named reference selections this campaign keeps. */
export function useReferencePresets(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'reference-presets'],
        queryFn: () => apiFetch<ReferencePreset[]>(`/campaigns/${campaignId}/reference-presets`),
        enabled: !!campaignId,
    });
}

/**
 * Every name a description can point at, fetched once and filtered here.
 *
 * A campaign's register is small — hundreds of rows, not millions — and a list
 * that is already in the browser is the difference between a suggestion that
 * appears as the `@` is typed and one that arrives a request later. The server
 * accepts a `q` for the day a table proves otherwise.
 */
export function useMentionOptions(campaignId: string, enabled = true) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'mentions'],
        queryFn: () => apiFetch<MentionOption[]>(`/campaigns/${campaignId}/mentions`),
        enabled: !!campaignId && enabled,
        staleTime: 60_000,
    });
}

/**
 * The pictures a generation could draw from.
 *
 * Listed, never pre-chosen: each one is input tokens on the table's own
 * provider account, so they travel because somebody ticked them.
 */
export function useGenerationReferences(
    campaignId: string,
    entityType: MediaEntityType,
    entityId: string,
) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'reference-candidates', entityType, entityId],
        queryFn: () => apiFetch<ReferenceCandidate[]>(
            `/campaigns/${campaignId}/${entityType}/${encodeURIComponent(entityId)}/image/generate/references`,
        ),
        enabled: !!campaignId && !!entityId,
    });
}

/**
 * The picture on a campaign's card, and the two ways to change it.
 *
 * There is no query: the cover already travels with the campaign list, so a
 * second request per card would fetch what the shelf is holding. What the
 * component needs from here is the pair of mutations, and the invalidation that
 * makes the card redraw itself afterwards.
 */
export function useCampaignCover(campaignId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);

    // The campaign list is the shelf; the settings row is where the cover is
    // chosen. Both hold a copy of it, so both are told.
    const invalidate = async () => {
        await queryClient.invalidateQueries({ queryKey: ['guilds'] });
        await queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId] });
    };

    async function upload(file: File) {
        const body = new FormData();
        body.append('file', file);
        setBusy(true);
        try {
            const saved = await apiFetch<{ coverUrl: string; updatedAt: number }>(
                `/campaigns/${campaignId}/cover`,
                { method: 'PUT', body },
            );
            await invalidate();
            return saved;
        } finally {
            setBusy(false);
        }
    }

    async function remove() {
        setBusy(true);
        try {
            await apiFetch<void>(`/campaigns/${campaignId}/cover`, { method: 'DELETE' });
            await invalidate();
        } finally {
            setBusy(false);
        }
    }

    return { upload, remove, busy };
}

/** Every picture of one entity, the main one first. */
export function useEntityImages(campaignId: string, entityType: MediaEntityType, entityId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'images', entityType, entityId],
        queryFn: () => apiFetch<EntityImage[]>(
            `/campaigns/${campaignId}/${entityType}/${encodeURIComponent(entityId)}/images`,
        ),
        enabled: !!campaignId && !!entityId,
    });
}

/**
 * The appearance dossier of one entity.
 *
 * A 204 comes back as null rather than an error: a subject nobody has analysed
 * yet is the ordinary state of a campaign, not a failure.
 */
export function useEntityProfile(campaignId: string, entityType: MediaEntityType, entityId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'profile', entityType, entityId],
        queryFn: () => apiFetch<EntityProfile | null>(
            `/campaigns/${campaignId}/${entityType}/${encodeURIComponent(entityId)}/profile`,
        ),
        enabled: !!campaignId && !!entityId,
    });
}

/** The reference pictures of one scope, and the two ways to change that set. */
export function useReferenceImages(
    campaignId: string,
    scope: ReferenceScope,
    key: string,
    enabled = true,
) {
    const queryClient = useQueryClient();
    const params = new URLSearchParams({ scope });
    if (key) params.set('key', key);

    const query = useQuery({
        queryKey: ['campaigns', campaignId, 'references', scope, key],
        queryFn: () => apiFetch<ReferenceImage[]>(`/campaigns/${campaignId}/references?${params.toString()}`),
        enabled: enabled && !!campaignId,
    });

    const invalidate = () => queryClient.invalidateQueries({
        queryKey: ['campaigns', campaignId, 'references', scope, key],
    });

    async function add(
        file: File,
        label: string | null,
        roles: ReferenceImage['roles'],
        instruction: string | null,
        autoSelect: boolean,
    ) {
        const body = new FormData();
        body.append('file', file);
        body.append('scope', scope);
        if (key) body.append('key', key);
        if (label) body.append('label', label);
        body.append('roles', JSON.stringify(roles));
        if (instruction) body.append('instruction', instruction);
        body.append('autoSelect', String(autoSelect));
        const saved = await apiFetch<ReferenceImage>(`/campaigns/${campaignId}/references`, {
            method: 'POST',
            body,
        });
        await invalidate();
        return saved;
    }

    async function update(
        id: string,
        metadata: Pick<ReferenceImage, 'label' | 'roles' | 'instruction' | 'auto_select'>,
    ) {
        const saved = await apiFetch<ReferenceImage>(
            `/campaigns/${campaignId}/references/${encodeURIComponent(id)}`,
            {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(metadata),
            },
        );
        await invalidate();
        return saved;
    }

    async function remove(id: string) {
        await apiFetch<void>(`/campaigns/${campaignId}/references/${encodeURIComponent(id)}`, {
            method: 'DELETE',
        });
        await invalidate();
    }

    return { ...query, add, update, remove };
}

/**
 * A person's own AI work, kept live.
 *
 * **Server-sent events, with a poll underneath.** The stream is what makes the
 * corner card turn green the instant a picture is ready, and it costs one idle
 * connection instead of a request every few seconds. But a stream is a courtesy
 * and not the record: a proxy that closes idle connections, a laptop that slept,
 * a browser that never opened it — all of them have to end up with the truth
 * anyway. So the query stays the source, the stream only tells it to refetch,
 * and a slow interval runs while something is actually in flight.
 *
 * The list is scoped to the caller by the server (`requested_by = me`), which is
 * why this needs no campaign in its key: you cannot see work you did not start.
 */
export function useMyAiJobs() {
    const queryClient = useQueryClient();
    const query = useQuery({
        queryKey: ['me', 'ai-jobs'],
        queryFn: () => apiFetch<MyAiJobs>('/me/ai-jobs?limit=20'),
        // The global 30s staleness would make a 20-second job look stuck.
        staleTime: 0,
        // Only while something is moving: an idle table generates no traffic.
        refetchInterval: (query) => (query.state.data?.active_count ? 15_000 : false),
        refetchOnWindowFocus: true,
    });

    useEffect(() => {
        // `EventSource` reconnects on its own, so there is no retry loop here to
        // get wrong; if it never connects at all, the poll above still runs.
        const stream = new EventSource('/api/v1/me/ai-jobs/stream', { withCredentials: true });
        const refresh = () => {
            void queryClient.invalidateQueries({ queryKey: ['me', 'ai-jobs'] });
        };
        stream.addEventListener('job', refresh);
        return () => {
            stream.removeEventListener('job', refresh);
            stream.close();
        };
    }, [queryClient]);

    async function markSeen(ids?: string[]) {
        await apiFetch<void>('/me/ai-jobs/seen', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids }),
        });
        await queryClient.invalidateQueries({ queryKey: ['me', 'ai-jobs'] });
    }

    async function cancel(job: AiJob) {
        await apiFetch<void>(`/campaigns/${job.campaign_id}/ai-jobs/${job.id}/cancel`, {
            method: 'POST',
        });
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: ['me', 'ai-jobs'] }),
            queryClient.invalidateQueries({
                queryKey: ['campaigns', String(job.campaign_id), 'ai-jobs', job.id],
            }),
        ]);
    }

    async function retry(job: AiJob) {
        await apiFetch<void>(`/campaigns/${job.campaign_id}/ai-jobs/${job.id}/retry`, {
            method: 'POST',
        });
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: ['me', 'ai-jobs'] }),
            queryClient.invalidateQueries({
                queryKey: ['campaigns', String(job.campaign_id), 'ai-jobs', job.id],
            }),
        ]);
    }

    return { ...query, markSeen, cancel, retry };
}

/**
 * One job, followed until it stops moving.
 *
 * The panel that started the work uses this to show its own progress; the
 * interval stops the moment the job reaches a state nothing will change on its
 * own, so a finished job costs nothing to keep on screen.
 */
export function useAiJob(campaignId: string, jobId: string | null) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'ai-jobs', jobId],
        queryFn: () => apiFetch<AiJob>(`/campaigns/${campaignId}/ai-jobs/${jobId}`),
        enabled: !!campaignId && !!jobId,
        staleTime: 0,
        refetchInterval: (query) => {
            const status = query.state.data?.status;
            return status && TERMINAL_AI_JOB_STATUSES.includes(status) ? false : 2_000;
        },
        refetchOnWindowFocus: true,
    });
}

/**
 * The scene this campaign has in flight, or waiting to be kept.
 *
 * The page used to know only about the job it had started itself, in local
 * state — so a picture that finished after the tab was closed had nowhere to
 * be accepted from: the bell led here and here showed nothing. An entity sheet
 * solved the same problem with a `/pending` endpoint of its own; a scene needs
 * no new route, because the register already answers a filtered list.
 *
 * Newest first, and the list is already narrowed to what this person may see.
 */
export function usePendingSceneJob(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'scene-pending'],
        queryFn: async () => {
            const jobs = await apiFetch<AiJob[]>(
                `/campaigns/${campaignId}/ai-jobs`
                + '?status=awaiting_review&status=queued&status=running&limit=20',
            );
            return jobs.find((job) => job.kind === 'scene') ?? null;
        },
        enabled: !!campaignId,
        staleTime: 0,
    });
}

/** The generation this entity already has in flight, if any. */
export function usePendingImageJob(
    campaignId: string,
    entityType: MediaEntityType,
    entityId: string,
) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'image-pending', entityType, entityId],
        queryFn: () => apiFetch<AiJob | null>(
            `/campaigns/${campaignId}/${entityType}/${encodeURIComponent(entityId)}/image/generate/pending`,
        ),
        enabled: !!campaignId && !!entityId,
        staleTime: 0,
    });
}
