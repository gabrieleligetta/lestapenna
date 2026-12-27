import { useState } from 'react';
import { useCampaignEmbedding, useCampaignEmbeddingActions } from '../api/hooks';
import type { AiProvider, EmbeddingModelOption, ReindexEstimate } from '../api/types';
import { useT } from '../i18n';
import { FormFeedback } from '../components/FormFeedback';
import { InfoTooltip } from '../components/InfoTooltip';
import { providerName } from '../components/aiLabels';
import { AiCostIndicator } from '../components/AiCostIndicator';
import { AiCostConfirmationModal } from '../components/AiCostConfirmationModal';

/** The options, in provider order, keeping the order the server sent within each. */
function byProvider(options: EmbeddingModelOption[]): Map<AiProvider, EmbeddingModelOption[]> {
    const groups = new Map<AiProvider, EmbeddingModelOption[]>();
    for (const option of options) {
        const group = groups.get(option.provider);
        if (group) group.push(option);
        else groups.set(option.provider, [option]);
    }
    return groups;
}

/**
 * The campaign's memory, and which model it is written with.
 *
 * Changing model is the only action in the pipeline that **makes work already
 * done invisible**: the old vectors stay in the database but search no longer
 * finds them. That is why there is no select that saves here, but an estimate —
 * how many fragments, how much it costs — and then an explicit action.
 *
 * Before the first indexing none of that applies, and the page used to pretend
 * it did: an untouched campaign was offered «switch to another model», priced
 * «recalculating 0 fragments» and warned that the Bard would forget everything
 * it knew. There is nothing to forget yet. So the same section has two shapes —
 * a first choice, which is free and needs no estimate, and a change, which is
 * neither. Both end in the reindex endpoint, because that is what writes the
 * pin; with no fragments it does nothing else.
 */
export function CampaignEmbedding({ campaignId, readOnly }: { campaignId: string; readOnly: boolean }) {
    const t = useT();
    const embedding = useCampaignEmbedding(campaignId);
    const actions = useCampaignEmbeddingActions(campaignId);

    const [target, setTarget] = useState('');
    const [estimate, setEstimate] = useState<ReindexEstimate | null>(null);
    // The priced path used to fire the spend on the same click that read the
    // warning; this gates it behind the shared confirmation modal every other
    // paid AI action in the app already uses.
    const [confirming, setConfirming] = useState(false);

    if (!embedding.data) return null;
    const data = embedding.data;
    // The pass is on the server, so this is what a reload, a second tab and a
    // restart all read. `busy` only covers the instant between the click and the
    // job existing.
    const job = data.reindex_job ?? null;
    const running = job?.status === 'queued' || job?.status === 'running';
    const disabled = readOnly || actions.busy || running;

    // Nothing pinned yet: whoever is reading is picking for the first time, not
    // replacing anything.
    const firstChoice = data.model === null;
    const confirmExisting = data.model !== null && !data.confirmed;
    const needsChoice = firstChoice || confirmExisting;
    const selectedTarget = target || (confirmExisting
        ? data.model ?? ''
        : firstChoice
            ? data.recommended_model ?? ''
            : '');
    // A legacy pin offers two genuinely different actions. Keeping the
    // selected current model only records the missing human confirmation;
    // choosing any other model is a migration and must take the estimate +
    // warning path before the vectors are rewritten.
    const confirmsCurrent = confirmExisting && selectedTarget === data.model;
    const directChoice = firstChoice || confirmsCurrent;
    const alternatives = needsChoice
        ? data.options
        : data.options.filter((option) => option.model !== data.model);
    const chosen = data.options.find((option) => option.model === selectedTarget);
    const current = data.options.find((option) => option.model === data.model);

    return (
        <section className="settings-section">
            <div className="settings-heading-with-help">
                <h2>{t.embedding.title}</h2>
                <InfoTooltip label={t.aiSettings.explain(t.embedding.title)}>
                    {t.embedding.help}
                </InfoTooltip>
            </div>
            <p className="settings-hint">{t.embedding.intro}</p>

            <p className="settings-hint" role="status">
                {data.model
                    // Named by its provider, because that is the part that decides
                    // whose account pays and whose machine has to be reachable —
                    // and a bare `nomic-embed-text` says neither.
                    ? t.embedding.currentModel(
                        current ? `${providerName(t, current.provider)} · ${data.model}` : data.model,
                        String(data.fragments),
                    )
                    : t.embedding.notIndexed}
            </p>
            {confirmExisting && (
                <p className="form-error">{t.embedding.confirmExistingHint}</p>
            )}

            {data.options.length === 0 ? (
                <p className="form-error">{t.embedding.noOptions}</p>
            ) : alternatives.length > 0 && (
                <>
                    <label>
                        <span>{needsChoice ? t.embedding.chooseFirst : t.embedding.change}</span>
                        <select
                            value={selectedTarget}
                            disabled={disabled}
                            onChange={async (event) => {
                                const model = event.target.value;
                                setTarget(model);
                                // The estimate is asked of the server: only it knows
                                // how many fragments there really are. On a first
                                // choice there are none, so the round trip is skipped
                                // rather than made to answer «0 fragments, $0».
                                if (firstChoice || (confirmExisting && model === data.model)) {
                                    setEstimate(null);
                                    return;
                                }
                                setEstimate(model ? await actions.estimate(model) : null);
                            }}
                        >
                            <option value="">—</option>
                            {/* Grouped by provider, which the payload has always
                                carried and this select used to drop. A flat list
                                of ids asks whoever reads it to already know that
                                `nomic-embed-text` is the one running at home and
                                `gemini-embedding-001` the one billed to a key. */}
                            {[...byProvider(alternatives)].map(([provider, options]) => (
                                <optgroup key={provider} label={providerName(t, provider)}>
                                    {options.map((option) => (
                                        <option key={option.model} value={option.model}>
                                            {option.model === data.recommended_model ? '★ ' : ''}
                                            {option.model}
                                            {option.usd_per_million_tokens === 0
                                                ? ` — ${t.embedding.free}`
                                                : ` — $${option.usd_per_million_tokens}/1M token`}
                                        </option>
                                    ))}
                                </optgroup>
                            ))}
                        </select>
                    </label>

                    {directChoice ? selectedTarget !== '' && (
                        <>
                            {/* Said before the click, not after: from here on
                                changing model has a price, and that is the part
                                worth knowing while the select is still open. */}
                            {!confirmExisting && (
                                <p className="settings-hint">{t.embedding.chooseFirstHint}</p>
                            )}
                            {chosen?.provider === 'ollama' && (
                                <p className="settings-hint">{t.setup.embeddingServerHint}</p>
                            )}

                            <button
                                type="button"
                                disabled={disabled}
                                onClick={async () => {
                                    await actions.reindex(selectedTarget);
                                    // The pin lands, the query refetches, and this
                                    // section becomes the «change model» one — in
                                    // which the model just chosen is no longer an
                                    // alternative, so a stale target would leave
                                    // the select showing nothing.
                                    setTarget('');
                                }}
                            >
                                {actions.busy ? t.embedding.choosing : t.embedding.chooseFirstCta}
                            </button>
                        </>
                    ) : estimate && (
                        <>
                            <p className="settings-hint">
                                {/* free, unknown and priced are three different answers: an unknown
                                    rate rendered as $0.0000 would read as free, which is the one
                                    thing it is not. */}
                                {chosen?.usd_per_million_tokens === 0 || estimate.estimated_usd === 0
                                    ? t.embedding.estimateFree(String(estimate.fragments))
                                    : estimate.estimated_usd == null
                                        ? t.embedding.estimateUnknown(String(estimate.fragments))
                                        : t.embedding.estimate(
                                            String(estimate.fragments),
                                            estimate.estimated_usd.toFixed(4),
                                        )}
                            </p>
                            {/* The warning belongs here and not later: this is
                                the moment the person decides. */}
                            <p className="form-error">{t.embedding.warning}</p>

                            <span className="ai-cost-action">
                                <button
                                    type="button"
                                    disabled={disabled}
                                    onClick={() => setConfirming(true)}
                                >
                                    {actions.busy ? t.embedding.reindexing : t.embedding.reindex}
                                </button>
                                <AiCostIndicator label={t.aiCost.indicatorLabel} description={t.aiCost.indicatorDescription} />
                            </span>
                        </>
                    )}
                </>
            )}

            <FormFeedback error={actions.error} />
            {job && (
                <>
                    {job.status === 'queued' && (
                        <p className="settings-hint" role="status">{t.embedding.jobQueued}</p>
                    )}
                    {job.status === 'running' && (
                        <p className="settings-hint" role="status">
                            {/* Said while it happens rather than only at the end:
                                the fragments are rewritten a batch at a time, and
                                until now the only trace of that was a spinner in
                                the tab that started it. */}
                            {t.embedding.jobRunning(String(job.done), String(job.total))}
                        </p>
                    )}
                    {job.status === 'succeeded' && (
                        <p className="settings-hint" role="status">
                            {/* «Done: 0 fragments reindexed» is a true sentence about
                                the wrong event: a first choice pinned a model and
                                recalculated nothing because there was nothing. Read
                                from the job rather than from `firstChoice`, which
                                by now has flipped — the refetch that follows the pin
                                is what makes this campaign a pinned one. */}
                            {job.done === 0
                                ? t.embedding.chosen(job.model)
                                : t.embedding.done(String(job.done))}
                        </p>
                    )}
                    {job.next_attempt_at !== null && running && (
                        <p className="settings-hint">{t.embedding.jobWaiting(String(job.attempts))}</p>
                    )}
                    {job.failed > 0 && job.status === 'succeeded' && (
                        <p className="form-error">{t.embedding.partial(String(job.failed))}</p>
                    )}
                    {job.status === 'failed' && (
                        <>
                            <p className="form-error">
                                {t.embedding.jobFailed(job.error_message ?? '—')}
                            </p>
                            {!readOnly && (
                                <button
                                    type="button"
                                    disabled={actions.busy}
                                    onClick={() => void actions.reindex(job.model)}
                                >
                                    {t.embedding.retry}
                                </button>
                            )}
                        </>
                    )}
                </>
            )}

            <AiCostConfirmationModal
                open={confirming}
                estimate={estimate && chosen ? {
                    action: t.embedding.reindex,
                    provider: providerName(t, chosen.provider),
                    model: chosen.model,
                    billable: chosen.provider !== 'ollama',
                    estimatedCostUsd: estimate.estimated_usd !== null
                        ? { min: estimate.estimated_usd, max: estimate.estimated_usd }
                        : null,
                } : null}
                busy={actions.busy}
                onClose={() => setConfirming(false)}
                onConfirm={async () => {
                    await actions.reindex(selectedTarget);
                    setConfirming(false);
                    setTarget('');
                }}
            />
        </section>
    );
}
