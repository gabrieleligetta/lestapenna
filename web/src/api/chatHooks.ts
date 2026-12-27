import { useCallback, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from './client';
import type {
    AiJobAccepted,
    AskConversation,
    AskConversationDetail,
    AskEstimate,
    Page,
} from './types';

/** The current estimate shown above the question composer. */
export function useAskEstimate(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'ask', 'estimate'],
        queryFn: () => apiFetch<AskEstimate>(`/campaigns/${campaignId}/ask/estimate`),
        enabled: !!campaignId,
        staleTime: 0,
    });
}

export function useAskConversations(campaignId: string) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'ask', 'conversations'],
        queryFn: () => apiFetch<Page<AskConversation>>(`/campaigns/${campaignId}/ask/conversations?limit=100`),
        enabled: !!campaignId,
    });
}

export function useAskConversation(campaignId: string, conversationId: number | null) {
    return useQuery({
        queryKey: ['campaigns', campaignId, 'ask', 'conversations', conversationId],
        queryFn: () => apiFetch<AskConversationDetail>(
            `/campaigns/${campaignId}/ask/conversations/${conversationId}`,
        ),
        enabled: !!campaignId && conversationId !== null,
    });
}

export function useAskActions(campaignId: string) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const base = `/campaigns/${campaignId}/ask/conversations`;
    const invalidate = useCallback(
        (conversationId?: number) => Promise.all([
            queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'ask', 'conversations'] }),
            queryClient.invalidateQueries({ queryKey: ['campaigns', campaignId, 'ask', 'estimate'] }),
            conversationId === undefined
                ? Promise.resolve()
                : queryClient.invalidateQueries({
                    queryKey: ['campaigns', campaignId, 'ask', 'conversations', conversationId],
                }),
        ]),
        [campaignId, queryClient],
    );

    const run = useCallback(async <T,>(
        path: string,
        method: string,
        body?: unknown,
        conversationId?: number,
    ): Promise<T | null> => {
        setBusy(true);
        setError(null);
        try {
            const result = await apiFetch<T>(path, {
                method,
                ...(body === undefined ? {} : {
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                }),
            });
            await invalidate(conversationId);
            return result;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Request failed');
            return null;
        } finally {
            setBusy(false);
        }
    }, [invalidate]);

    return {
        busy,
        error,
        setError,
        createConversation: () => run<AskConversation>(base, 'POST'),
        ask: (conversationId: number, question: string) =>
            run<AiJobAccepted>(`${base}/${conversationId}/messages`, 'POST', { question }, conversationId),
        rename: (conversationId: number, title: string) =>
            run<void>(`${base}/${conversationId}`, 'PATCH', { title }, conversationId),
        setShared: (conversationId: number, shared: boolean) =>
            run<void>(`${base}/${conversationId}`, 'PATCH', { shared }, conversationId),
        remove: (conversationId: number) =>
            run<void>(`${base}/${conversationId}`, 'DELETE', undefined, conversationId),
    };
}
