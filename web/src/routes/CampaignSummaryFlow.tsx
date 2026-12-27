import { useState } from 'react';
import { useCampaignFlowActions } from '../api/hooks';
import type { GeminiTransport, ServiceTier, ToolCallingMode } from '../api/types';
import { useT } from '../i18n';
import { Badge } from '../components/Badge';
import { FormFeedback } from '../components/FormFeedback';

/**
 * Which pipeline the Bardo writes this campaign's chronicle with.
 *
 * It lives in the **campaign** settings rather than the guild's because two
 * tables on the same server may want different things, and usually do: a long
 * campaign with a populated world gains from the agentic flow, a one-shot does
 * not.
 *
 * The cost difference has to be stated here, before the choice, and not
 * discovered in the end-of-session recap: it is the user's money on their own
 * provider account.
 */
export function CampaignSummaryFlow({
    campaignId, agentic, toolCalling, explicitCache, explicitCacheSupported,
    geminiTransport, serviceTier, geminiTransportSupported, ragSweep, readOnly,
}: {
    campaignId: string;
    agentic: boolean;
    toolCalling: ToolCallingMode;
    explicitCache: boolean;
    explicitCacheSupported: boolean;
    geminiTransport: GeminiTransport;
    serviceTier: ServiceTier;
    geminiTransportSupported: boolean;
    ragSweep: boolean;
    readOnly: boolean;
}) {
    const t = useT();
    const actions = useCampaignFlowActions(campaignId);
    const [choice, setChoice] = useState(agentic);
    const [tools, setTools] = useState<ToolCallingMode>(toolCalling);
    const [cache, setCache] = useState(explicitCache);
    const [tier, setTier] = useState<ServiceTier>(serviceTier);
    const [sweep, setSweep] = useState(ragSweep);
    const [saved, setSaved] = useState(false);

    const disabled = readOnly || actions.busy;
    // The linear pipeline calls no tools at all, so offering the choice there would be offering a
    // setting that does nothing.
    const toolsDisabled = disabled || !choice;
    // Same rule, one step further: only Gemini has the caching API, and only the agentic flow
    // resends the transcript often enough for a cache to be worth its creation charge. When
    // either is missing the box is disabled and the reason is written next to it, rather than
    // left as a switch that quietly does nothing.
    // …and one step further still: the new transport has no `cached_content` at all,
    // so the run inlines the block every turn there. Left enabled, the box saved a
    // `true` the runtime never reads and promised a tenfold discount that never
    // arrived — a switch that quietly does nothing is exactly what the rule above
    // exists to prevent.
    const cacheUnavailable = !explicitCacheSupported || geminiTransport !== 'chats';
    const cacheDisabled = disabled || !choice || cacheUnavailable;
    // A weaker condition than the cache's, and deliberately so: the tier governs every
    // Gemini call, not only the two agentic phases, so one phase on Gemini is enough.
    const tierDisabled = disabled || !geminiTransportSupported;

    return (
        <section className="settings-section">
            <p className="settings-hint">{t.summaryFlow.intro}</p>

            <fieldset className="ai-tier">
                <legend>{t.summaryFlow.title}</legend>

                <label className="settings-form__check">
                    <input
                        type="radio"
                        name="summary-flow"
                        checked={!choice}
                        disabled={disabled}
                        onChange={() => { setChoice(false); setSaved(false); }}
                    />
                    <span>
                        {t.summaryFlow.legacy}
                        <small>{t.summaryFlow.legacyHint}</small>
                    </span>
                </label>

                <label className="settings-form__check">
                    <input
                        type="radio"
                        name="summary-flow"
                        checked={choice}
                        disabled={disabled}
                        onChange={() => { setChoice(true); setSaved(false); }}
                    />
                    <span>
                        {t.summaryFlow.agentic}
                        <small>{t.summaryFlow.agenticHint}</small>
                    </span>
                </label>
                {/* Always visible, not only when the agentic path is
                    chosen: the comparison is needed before the
                    decision, not after it. */}
                <p className="settings-hint">{t.summaryFlow.costWarning}</p>
            </fieldset>

            <fieldset className="ai-tier" disabled={toolsDisabled}>
                <legend>{t.summaryFlow.toolsTitle}</legend>

                <label className="settings-form__check">
                    <input
                        type="radio"
                        name="tool-calling"
                        checked={tools === 'json'}
                        disabled={toolsDisabled}
                        onChange={() => { setTools('json'); setSaved(false); }}
                    />
                    <span>
                        {t.summaryFlow.toolsJson}
                        <small>{t.summaryFlow.toolsJsonHint}</small>
                    </span>
                </label>

                <label className="settings-form__check">
                    <input
                        type="radio"
                        name="tool-calling"
                        checked={tools === 'code'}
                        disabled={toolsDisabled}
                        onChange={() => { setTools('code'); setSaved(false); }}
                    />
                    <span>
                        {t.summaryFlow.toolsCode} <Badge tone="warning">{t.common.experimental}</Badge>
                        <small>{t.summaryFlow.toolsCodeHint}</small>
                    </span>
                </label>
                <p className="settings-hint">{t.summaryFlow.toolsOnlyAgentic}</p>
            </fieldset>

            <fieldset className="ai-tier" disabled={cacheDisabled}>
                <legend>{t.summaryFlow.cacheTitle}</legend>

                <label className="settings-form__check">
                    <input
                        type="checkbox"
                        name="explicit-cache"
                        checked={cache}
                        disabled={cacheDisabled}
                        onChange={event => { setCache(event.target.checked); setSaved(false); }}
                    />
                    <span>
                        {t.summaryFlow.cacheLabel}
                        <small>{t.summaryFlow.cacheHint}</small>
                    </span>
                </label>
                <p className="settings-hint">
                    {geminiTransport !== 'chats'
                        ? t.summaryFlow.cacheNotOnInteractions
                        : !explicitCacheSupported
                            ? t.summaryFlow.cacheUnsupported
                            : t.summaryFlow.cacheNote}
                </p>
            </fieldset>

            {/* Unlike the three above, this one is never unavailable: it does not depend on a
                provider or on the agentic flow, only on whether the table wants its memory
                kept in step for the price of an embedding. */}
            <fieldset className="ai-tier" disabled={disabled}>
                <legend>{t.summaryFlow.sweepTitle}</legend>

                <label className="settings-form__check">
                    <input
                        type="checkbox"
                        name="rag-sweep"
                        checked={sweep}
                        disabled={disabled}
                        onChange={event => { setSweep(event.target.checked); setSaved(false); }}
                    />
                    <span>
                        {t.summaryFlow.sweepLabel}
                        <small>{t.summaryFlow.sweepHint}</small>
                    </span>
                </label>
                <p className="settings-hint">{t.summaryFlow.sweepNote}</p>
            </fieldset>

            {/* The tier is a field only the new interface can carry — on the current one
                it is rejected outright — so it is not shown at all there: greyed out, it
                still read as a choice the table had to make. */}
            {geminiTransport === 'interactions' && (
            <fieldset className="ai-tier" disabled={tierDisabled}>
                <legend>{t.summaryFlow.tierTitle}</legend>

                {/* The multiplier is in the label, not in a tooltip: it is the one
                    number that decides this, and it is the table's own bill. */}
                {(['flex', 'standard', 'priority'] as const).map(option => (
                    <label className="settings-form__check" key={option}>
                        <input
                            type="radio"
                            name="service-tier"
                            checked={tier === option}
                            disabled={tierDisabled}
                            onChange={() => { setTier(option); setSaved(false); }}
                        />
                        <span>
                            {option === 'flex' && t.summaryFlow.tierFlex}
                            {option === 'standard' && t.summaryFlow.tierStandard}
                            {option === 'priority' && t.summaryFlow.tierPriority}
                        </span>
                    </label>
                ))}
                <p className="settings-hint">{t.summaryFlow.tierNote}</p>
            </fieldset>
            )}

            <FormFeedback error={actions.error} saved={saved} savedLabel={t.summaryFlow.saved} />

            <button
                type="button"
                disabled={disabled}
                onClick={async () => {
                    const result = await actions.save(choice, tools, cache, geminiTransport, tier, sweep);
                    if (result) setSaved(true);
                }}
            >
                {t.summaryFlow.save}
            </button>
        </section>
    );
}
