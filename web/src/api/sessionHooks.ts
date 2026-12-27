import { useCallback, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from './client';
import type {
    Page,
    SessionDetail,
    SessionProcessingStatus,
    SessionSummary,
    SessionTranscript,
} from './types';

export function useSessionDetail(campaignId: string, sessionId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'sessions', sessionId],
        queryFn: () => apiFetch<SessionDetail>(`/campaigns/${campaignId}/sessions/${sessionId}`),
        enabled: !!campaignId && !!sessionId,
    });
}

/** For a session still mid-pipeline. Polled while mounted — there is no push for this. */
export function useSessionProcessingStatus(campaignId: string, sessionId: string, enabled = true) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'sessions', sessionId, 'processing-status'],
        queryFn: () => apiFetch<SessionProcessingStatus>(`/campaigns/${campaignId}/sessions/${sessionId}/processing-status`),
        enabled: enabled && !!campaignId && !!sessionId,
        refetchInterval: 15_000,
    });
}

export function useRetrySessionBatch(campaignId: string, sessionId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const retry = useCallback(async (): Promise<SessionProcessingStatus | null> => {
        setBusy(true);
        setError(null);
        try {
            const result = await apiFetch<SessionProcessingStatus>(
                `/campaigns/${campaignId}/sessions/${sessionId}/retry-batch`,
                { method: 'POST' },
            );
            await queryClient.invalidateQueries({
                queryKey: ['campaigns', campaignId, 'sessions', sessionId],
            });
            return result;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [campaignId, sessionId, queryClient]);

    return { retry, busy, error };
}

export function useCampaignSessions(campaignId: string, limit = 100, offset = 0) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'sessions', { limit, offset }],
        queryFn: () =>
            apiFetch<Page<SessionSummary>>(`/campaigns/${campaignId}/sessions?limit=${limit}&offset=${offset}`),
        enabled: !!campaignId,
    });
}

export function useSessionTranscript(campaignId: string, sessionId: string, enabled: boolean) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'sessions', sessionId, 'transcript'],
        queryFn: () => apiFetch<SessionTranscript>(`/campaigns/${campaignId}/sessions/${sessionId}/transcript`),
        enabled: enabled && !!campaignId && !!sessionId,
        gcTime: 0,
    });
}

/** Mutations available to a person reviewing one session's transcript. */
export function useTranscriptMutations(campaignId: string, sessionId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const run = useCallback(
        async (path: string): Promise<boolean> => {
            setBusy(true);
            setError(null);
            try {
                await apiFetch(`/campaigns/${campaignId}/sessions/${sessionId}${path}`, { method: 'DELETE' });
                await queryClient.invalidateQueries({
                    queryKey: ['campaigns', campaignId, 'sessions', sessionId, 'transcript'],
                });
                return true;
            } catch (reason) {
                setError(reason instanceof Error ? reason.message : 'Request failed');
                return false;
            } finally {
                setBusy(false);
            }
        },
        [campaignId, sessionId, queryClient],
    );

    return {
        busy,
        error,
        deleteFragment: useCallback(
            (filename: string) => run(`/recordings/${encodeURIComponent(filename)}`),
            [run],
        ),
        deleteSuspectFragments: useCallback(() => run('/suspect-recordings'), [run]),
        clearMark: useCallback(
            (filename: string) => run(`/recordings/${encodeURIComponent(filename)}/hallucination-mark`),
            [run],
        ),
        undoVerdict: useCallback(
            (filename: string) => run(`/recordings/${encodeURIComponent(filename)}/verdict`),
            [run],
        ),
        saveManualTranscription: useCallback(
            async (filename: string, text: string, offsetStart?: number | null): Promise<boolean> => {
                setBusy(true);
                setError(null);
                try {
                    await apiFetch(
                        `/campaigns/${campaignId}/sessions/${sessionId}/recordings/${encodeURIComponent(filename)}/transcription`,
                        { method: 'PUT', body: JSON.stringify({ text, offsetStart: offsetStart ?? null }) },
                    );
                    await queryClient.invalidateQueries({
                        queryKey: ['campaigns', campaignId, 'sessions', sessionId, 'transcript'],
                    });
                    return true;
                } catch (reason) {
                    setError(reason instanceof Error ? reason.message : 'Request failed');
                    return false;
                } finally {
                    setBusy(false);
                }
            },
            [campaignId, sessionId, queryClient],
        ),
    };
}
