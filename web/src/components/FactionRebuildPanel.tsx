import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { actionErrorMessage } from '../api/errors';
import type { FactionRebuildEstimate, FactionRebuildSuggestion } from '../api/types';
import { useT } from '../i18n';
import { AiCostConfirmationModal } from './AiCostConfirmationModal';
import { AiCostIndicator } from './AiCostIndicator';
import { Badge } from './Badge';

/** Each entity supplies its endpoint and the content of one proposal. */
export interface HistoricalRebuildUi<TProposal extends { id: number; fragment_id: number; quote: string }> {
    path: string;
    queryKey: readonly unknown[];
    title: string;
    action: string;
    started: string;
    running: string;
    noSources: string;
    scope: (count: number) => string;
    sourceLabel: string;
    proposal: (item: TProposal) => ReactNode;
}

export function HistoricalRebuildPanel<TProposal extends { id: number; fragment_id: number; quote: string }>({
    adapter, canWrite,
}: { adapter: HistoricalRebuildUi<TProposal>; canWrite: boolean }) {
    const t = useT();
    const queryClient = useQueryClient();
    const path = adapter.path;
    const { data = [] } = useQuery({
        queryKey: [...adapter.queryKey, 'rebuild-suggestions'],
        queryFn: () => apiFetch<TProposal[]>(`${path}/rebuild-suggestions`),
        refetchInterval: 20_000,
    });
    const [estimate, setEstimate] = useState<FactionRebuildEstimate | null>(null);
    const [estimating, setEstimating] = useState(false);
    const [starting, setStarting] = useState(false);
    const [busyId, setBusyId] = useState<number | null>(null);
    const [message, setMessage] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    async function requestEstimate() {
        setEstimating(true); setError(null); setMessage(null);
        try {
            const quote = await apiFetch<FactionRebuildEstimate>(`${path}/rebuild-estimate`);
            if (quote.status === 'READY') setEstimate(quote);
            else setMessage(quote.status === 'RUNNING' ? adapter.running : adapter.noSources);
        } catch (reason) { setError(actionErrorMessage(reason, t)); }
        finally { setEstimating(false); }
    }

    async function start() {
        setStarting(true); setError(null);
        try {
            await apiFetch(`${path}/rebuild`, { method: 'POST' });
            await queryClient.invalidateQueries({ queryKey: ['me', 'ai-jobs'] });
            setMessage(adapter.started);
        } catch (reason) { setError(actionErrorMessage(reason, t)); }
        finally { setStarting(false); setEstimate(null); }
    }

    async function resolve(id: number, action: 'apply' | 'dismiss') {
        setBusyId(id); setError(null);
        try {
            await apiFetch(`${path}/rebuild-suggestions/${id}/${action}`, { method: 'POST' });
            await queryClient.invalidateQueries({ queryKey: [...adapter.queryKey] });
        } catch (reason) { setError(actionErrorMessage(reason, t)); }
        finally { setBusyId(null); }
    }

    if (!canWrite && data.length === 0) return null;
    return (
        <section className={`quest-suggestions${data.length === 0 ? ' quest-suggestions--action-only' : ''}`} aria-label={adapter.title}>
            <div className="quest-suggestions__header">
                <div className="quest-suggestions__tools">
                    {data.length > 0 && <Badge tone="neutral">{data.length}</Badge>}
                    {canWrite && (
                        <span className="ai-cost-action">
                            <button type="button" disabled={estimating || starting} onClick={() => void requestEstimate()}>
                                {estimating ? t.aiCost.loadingEstimate : adapter.action}
                            </button>
                            <AiCostIndicator label={t.aiCost.indicatorLabel} description={t.aiCost.indicatorDescription} />
                        </span>
                    )}
                </div>
            </div>
            {message && <p className="quest-suggestions__feedback" role="status">{message}</p>}
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="quest-suggestions__list">
                {data.map((proposal) => (
                    <article className="quest-suggestion" key={proposal.id}>
                        {adapter.proposal(proposal)}
                        <p className="quest-suggestion__evidence">
                            <strong>{adapter.sourceLabel} #{proposal.fragment_id}:</strong> «{proposal.quote}»
                        </p>
                        {canWrite && (
                            <div className="quest-editor__actions">
                                <button type="button" disabled={busyId !== null} onClick={() => void resolve(proposal.id, 'dismiss')}>{t.quests.dismiss}</button>
                                <button type="button" disabled={busyId !== null} onClick={() => void resolve(proposal.id, 'apply')}>
                                    {busyId === proposal.id ? t.quests.saving : t.quests.apply}
                                </button>
                            </div>
                        )}
                    </article>
                ))}
            </div>
            <AiCostConfirmationModal
                open={estimate !== null}
                estimate={estimate && {
                    action: adapter.action,
                    scope: adapter.scope(estimate.fragment_count),
                    provider: estimate.provider, model: estimate.model,
                    tokens: estimate.estimated_tokens,
                    billable: estimate.billable,
                    estimatedCostUsd: estimate.estimated_cost_usd,
                    estimatedCostEur: estimate.estimated_cost_eur,
                }}
                busy={starting}
                onClose={() => setEstimate(null)}
                onConfirm={() => void start()}
            />
        </section>
    );
}

export function FactionRebuildPanel({ campaignId, shortId, canWrite }: {
    campaignId: string; shortId: string; canWrite: boolean;
}) {
    const t = useT();
    const path = `/campaigns/${campaignId}/factions/${encodeURIComponent(shortId)}`;
    const adapter: HistoricalRebuildUi<FactionRebuildSuggestion> = {
        path, queryKey: ['campaigns', campaignId, 'factions', shortId],
        title: t.factionRebuild.title, action: t.factionRebuild.action,
        started: t.factionRebuild.started, running: t.factionRebuild.running,
        noSources: t.factionRebuild.noFragments, scope: t.factionRebuild.scope,
        sourceLabel: t.factionRebuild.fragment,
        proposal: (item) => <>
            <div className="quest-suggestion__title">
                <strong>{item.kind === 'MEMBER' ? item.entity_name : t.factionRebuild.reputation}</strong>
                <Badge tone="neutral">{item.kind === 'MEMBER' ? t.factionRebuild.member : item.session_id}</Badge>
                {item.role && <Badge tone="neutral">{t.factionRoles[item.role as keyof typeof t.factionRoles] ?? item.role}</Badge>}
                {item.reputation_change != null && <Badge tone={item.reputation_change > 0 ? 'success' : 'danger'}>
                    {item.reputation_change > 0 ? '+' : ''}{item.reputation_change}
                </Badge>}
            </div>
            {item.reason && <p>{item.reason}</p>}
        </>,
    };
    return <HistoricalRebuildPanel adapter={adapter} canWrite={canWrite} />;
}
