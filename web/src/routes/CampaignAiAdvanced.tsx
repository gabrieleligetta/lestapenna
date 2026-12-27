import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useCampaignAiPhaseActions, usePhaseCostEstimate, useProviderModels } from '../api/hooks';
import type { AiPhaseConfig, AiPhaseOverride, AiProvider, ReasoningEffort } from '../api/types';
import { REASONING_CONFIGURABLE_PROVIDERS } from '../api/types';
import { ModelSelect } from '../components/ModelSelect';
import { phaseName, providerName } from '../components/aiLabels';
import { IMAGE_PROVIDERS, OFFERED_PROVIDERS } from '../components/aiProviders';
import { formatAiMoney } from '../components/aiCostFormatting';
import { useLocale, useT } from '../i18n';
import { FormFeedback } from '../components/FormFeedback';
import { TabPanel, Tabs } from '../components/Tabs';

/**
 * The two halves of this section, and they are two errands.
 *
 * «How it is written» is five radio groups that depend on one another — the tool
 * interface exists only for the agentic flow, the speed only for the new Google
 * API — and they save together. «Which model» is a table of phases that saves
 * separately. Under one heading they were one column of nine things with two
 * save buttons in it, and the second was a screen away from anything it saved.
 */
const ADVANCED_TABS = ['flow', 'models'] as const;
type AdvancedTab = (typeof ADVANCED_TABS)[number];

/** The phases that share one Gemini cache when the explicit cache is active. */
const CACHED_PHASE_IDS: readonly string[] = ['analyst', 'summary'];
const LOCAL_TEXT_DEFAULTS = {
    reasoning_effort: 'medium' as const,
    temperature: 0.5,
    context_tokens: 262_144,
};

/**
 * Advanced settings: how the chronicle is written, and with which model.
 *
 * Collapsed by default, and for a reason: the normal choice is two selects, and
 * someone who does not know the pipeline should not be faced with nine rows to
 * decide — nor with linear versus agentic, the tool interface, the cached
 * transcript, which Google API and how fast it answers. Every one of those is a
 * real decision with a real price, and every one of them has a default that is
 * right for a table that has never heard of them. Anyone who opens this knows
 * what they are after.
 *
 * What moves here is **how** and **which model**, never who pays: the keys
 * belong to the Discord server and cannot even be named from this section.
 */
export function CampaignAiAdvanced({
    campaignId, guildId, effective, overrides, explicitCache, explicitCacheSupported, readOnly,
    children,
}: {
    campaignId: string;
    guildId: string;
    effective: AiPhaseConfig[];
    overrides: AiPhaseOverride[];
    explicitCache: boolean;
    explicitCacheSupported: boolean;
    readOnly: boolean;
    /** The pipeline itself, shown above the per-phase rows once this is open. */
    children?: React.ReactNode;
}) {
    const t = useT();
    const actions = useCampaignAiPhaseActions(campaignId);
    const [open, setOpen] = useState(false);
    /*
     * The open tab lives in the URL, like the campaign settings ones: a link
     * into the model table lands on the model table, and coming back from a
     * modal does not throw the reader to the first tab.
     */
    const [params, setParams] = useSearchParams();
    const requested = params.get('advanced') ?? '';
    const tab: AdvancedTab = (ADVANCED_TABS as readonly string[]).includes(requested)
        ? requested as AdvancedTab
        : 'flow';
    const openTab = (id: string) => setParams(
        id === 'flow' ? {} : { advanced: id },
        { replace: true },
    );
    const [draft, setDraft] = useState<AiPhaseOverride[]>(overrides);
    const [saved, setSaved] = useState(false);

    // The draft used to be seeded once at mount and never again, so a refetch —
    // saving elsewhere on the page, a window regaining focus — left these rows
    // showing values the server no longer held.
    useEffect(() => { setDraft(overrides); }, [overrides]);

    // Embedding is not overridable: it is pinned to the campaign and changed
    // through the reindex flow, which is the only place that can price making
    // the existing fragments unreadable. The server refuses it too.
    const overridablePhases = effective.filter((phase) => phase.phase !== 'embedding');

    // When the explicit cache is active the Analyst and the Writer share one Gemini cache, and a
    // cache is bound to one model — so the two phases are offered as a single row that writes the
    // same model to both. `explicit_cache_supported` already encodes "agentic flow on AND both
    // phases on Gemini", which is exactly when the cache (and therefore the coupling) exists; the
    // resolver enforces the same on the read side, so the `effective` table stays consistent.
    const cacheActive = explicitCache && explicitCacheSupported;
    const cachedPhases = overridablePhases.filter((phase) => CACHED_PHASE_IDS.includes(phase.phase));
    const restPhases = overridablePhases.filter((phase) => !CACHED_PHASE_IDS.includes(phase.phase));
    const phaseGroups: AiPhaseConfig[][] = cacheActive && cachedPhases.length === CACHED_PHASE_IDS.length
        ? [cachedPhases, ...restPhases.map((phase) => [phase])]
        : overridablePhases.map((phase) => [phase]);

    function setOverride(phase: string, next: AiPhaseOverride | null) {
        setSaved(false);
        setDraft((current) => {
            const without = current.filter((entry) => entry.phase !== phase);
            return next ? [...without, next] : without;
        });
    }

    async function save() {
        // Only overrides with a model written in are sent: a half-filled row
        // would save a phase pointed at nothing. Embedding is dropped rather
        // than sent to be refused: a legacy value could still be sitting in a
        // draft seeded before this page stopped offering it.
        const complete = draft
            .filter((entry) => entry.model.trim() !== '' && entry.phase !== 'embedding')
            .map((entry) => entry.provider === 'ollama' && entry.phase !== 'image'
                ? {
                    ...entry,
                    reasoning_effort: entry.reasoning_effort ?? LOCAL_TEXT_DEFAULTS.reasoning_effort,
                    temperature: entry.temperature ?? LOCAL_TEXT_DEFAULTS.temperature,
                    context_tokens: entry.context_tokens ?? LOCAL_TEXT_DEFAULTS.context_tokens,
                }
                : entry);
        const result = await actions.save(complete);
        if (result) {
            setDraft(result);
            setSaved(true);
        }
    }

    return (
        <details
            className="settings-section"
            open={open}
            onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}
        >
            <summary><h2>{t.aiSettings.advancedTitle}</h2></summary>
            <p className="settings-hint">{t.aiSettings.advancedIntro}</p>

            {/* Mounted only while open: these are five radio groups with their
                own prices to explain, and a closed section should cost a reader
                nothing at all. */}
            {open && (
                <>
                    <Tabs
                        tabs={ADVANCED_TABS.map((id) => ({ id, label: t.aiSettings.advancedTabs[id] }))}
                        current={tab}
                        label={t.aiSettings.advancedTitle}
                        onChange={openTab}
                    />

                    {tab === 'flow' && <TabPanel id="flow">{children}</TabPanel>}

                    {tab === 'models' && <TabPanel id="models">
                        <section className="settings-section">
                            {/*
                              * Indexing is not here, and the row that used to be
                              * was worse than missing: it offered the text
                              * catalogue — models that cannot embed — and wrote a
                              * setting nothing reads, because embedding resolves
                              * from the model pinned to the campaign, not from
                              * the per-phase overrides. Changing it also makes
                              * every fragment already indexed invisible to
                              * search, which is why its real control prices the
                              * recalculation before doing it.
                              */}
                            <p className="settings-hint">{t.aiSettings.embeddingElsewhere}</p>

                            <div className="ai-phase-overrides">
                                {phaseGroups.map((phases) => (
                                    <PhaseRow
                                        key={phases.map((p) => p.phase).join('+')}
                                        campaignId={campaignId}
                                        guildId={guildId}
                                        phases={phases}
                                        overrides={draft}
                                        disabled={readOnly || actions.busy}
                                        // Only mount the model select of an open
                                        // section: nine rows would otherwise
                                        // fetch nine catalogues to show nothing.
                                        active={open}
                                        onChange={setOverride}
                                    />
                                ))}
                            </div>

                            <FormFeedback error={actions.error} saved={saved} savedLabel={t.aiSettings.saved} />

                            <button type="button" disabled={readOnly || actions.busy} onClick={save}>
                                {t.aiSettings.save}
                            </button>
                        </section>
                    </TabPanel>}
                </>
            )}
        </details>
    );
}

function PhaseRow({
    campaignId, guildId, phases, overrides, disabled, active, onChange,
}: {
    campaignId: string;
    guildId: string;
    /** One or more phases this row edits. More than one means they are coupled (the shared cache)
     *  and the same `{ provider, model }` is written to all of them. The first is the driver: its
     *  override and effective config feed the selects. */
    phases: AiPhaseConfig[];
    overrides: AiPhaseOverride[];
    disabled: boolean;
    active: boolean;
    onChange: (phase: string, next: AiPhaseOverride | null) => void;
}) {
    const t = useT();
    const driver = phases[0];
    const override = overrides.find((entry) => entry.phase === driver.phase);
    const provider = override?.provider ?? null;
    const models = useProviderModels(guildId, active ? provider : null);

    // Which half of the catalogue this phase belongs to. The transcript
    // correction is in neither group but is still a text phase, so the full
    // list is the honest answer rather than an arbitrary half. Embedding used
    // to land here too and got the same text catalogue — models that cannot
    // embed at all; it is no longer among the rows.
    const options = driver.phase === 'image'
        // Not a tier and not a text model: offering the text catalogue here
        // would fill the select with models that cannot draw.
        ? models.data?.image ?? []
        : driver.tier === 'quality'
            ? models.data?.quality ?? []
            : driver.tier === 'fast'
                ? models.data?.fast ?? []
                : [...(models.data?.quality ?? []), ...(models.data?.fast ?? [])];
    const providers = driver.phase === 'image' ? IMAGE_PROVIDERS : OFFERED_PROVIDERS;
    const localTextModel = override?.provider === 'ollama' && driver.phase !== 'image';

    // For a coupled group the same choice goes to every phase; for a single phase this is the
    // one call it was before. The phase id on the override is set per target, not copied.
    const apply = (next: AiPhaseOverride | null): void => {
        for (const phase of phases) {
            onChange(phase.phase, next ? { ...next, phase: phase.phase } : null);
        }
    };

    return (
        <div className="ai-phase-override">
            <span className="ai-phase-override__name">
                {phases.map((p) => phaseName(t, p.phase)).join(', ')}
            </span>

            <select
                className="model-select__control"
                aria-label={t.aiSettings.provider}
                value={provider ?? ''}
                disabled={disabled}
                onChange={(event) => {
                    const chosen = event.target.value as AiProvider | '';
                    if (chosen === '') return apply(null);
                    const model = chosen === override?.provider ? override.model : '';
                    apply(chosen === 'ollama' && driver.phase !== 'image'
                        ? { phase: driver.phase, provider: chosen, model, ...LOCAL_TEXT_DEFAULTS }
                        : { phase: driver.phase, provider: chosen, model });
                }}
            >
                {/* Empty = no override: the phase follows the guild's group.
                    What that resolves to is shown beside it, not crammed into
                    this option — it never fitted, and every unconfigured row
                    read as a truncated "Usa il default dell'ista…". */}
                <option value="">{t.campaignTranscription.followGuild}</option>
                {providers.map((candidate) => (
                    <option key={candidate} value={candidate}>{providerName(t, candidate)}</option>
                ))}
            </select>

            {override ? (
                <div className="ai-phase-override__model">
                    <ModelSelect
                        value={override.model}
                        options={options}
                        disabled={disabled}
                        ariaLabel={t.aiSettings.model}
                        onChange={(model) => apply({ ...override, model })}
                    />
                    {/* Only where it is actually a choice. On a local node the
                        thinking level is the difference between a turn of 688
                        tokens and one of 18.332, paid in minutes of the table's
                        own machine; on the cloud providers the level is a cost
                        decision the pipeline makes, and offering it here would
                        promise a control over somebody else's bill. */}
                    {localTextModel && REASONING_CONFIGURABLE_PROVIDERS.includes(override.provider) && (
                        <fieldset className="ai-local-tuning">
                            <legend>{t.aiSettings.localTuning}</legend>
                            <p className="ai-local-tuning__hint">{t.aiSettings.localTuningHint}</p>
                            <div className="ai-local-tuning__fields">
                                <label className="form-field">
                                    <span>{t.aiSettings.reasoningEffort}</span>
                                    <select
                                        className="model-select__control"
                                        aria-label={t.aiSettings.reasoningEffort}
                                        value={override.reasoning_effort ?? LOCAL_TEXT_DEFAULTS.reasoning_effort}
                                        disabled={disabled}
                                        onChange={(event) => apply({
                                            ...override,
                                            reasoning_effort: event.target.value as ReasoningEffort,
                                        })}
                                    >
                                        <option value="low">{t.aiSettings.reasoningLow}</option>
                                        <option value="medium">{t.aiSettings.reasoningMedium}</option>
                                        <option value="high">{t.aiSettings.reasoningHigh}</option>
                                        <option value="max">{t.aiSettings.reasoningMax}</option>
                                    </select>
                                </label>
                                <label className="form-field">
                                    <span>{t.aiSettings.temperature}</span>
                                    <input
                                        className="model-select__control"
                                        type="number"
                                        min="0"
                                        max="2"
                                        step="0.1"
                                        inputMode="decimal"
                                        value={override.temperature ?? LOCAL_TEXT_DEFAULTS.temperature}
                                        disabled={disabled}
                                        onChange={(event) => {
                                            const value = event.target.valueAsNumber;
                                            apply({ ...override, temperature: Number.isFinite(value) ? value : LOCAL_TEXT_DEFAULTS.temperature });
                                        }}
                                    />
                                </label>
                                <label className="form-field">
                                    <span>{t.aiSettings.contextTokens}</span>
                                    <input
                                        className="model-select__control"
                                        type="number"
                                        min="512"
                                        max="262144"
                                        step="512"
                                        inputMode="numeric"
                                        value={override.context_tokens ?? LOCAL_TEXT_DEFAULTS.context_tokens}
                                        disabled={disabled}
                                        onChange={(event) => {
                                            const value = event.target.valueAsNumber;
                                            apply({ ...override, context_tokens: Number.isFinite(value) ? value : LOCAL_TEXT_DEFAULTS.context_tokens });
                                        }}
                                    />
                                </label>
                            </div>
                        </fieldset>
                    )}
                    <PhaseEstimate
                        campaignId={campaignId}
                        phase={driver.phase}
                        provider={override.provider}
                        model={override.model}
                    />
                </div>
            ) : (
                // The column would otherwise be dead space on eight rows out of
                // nine, while the one thing worth reading there — what this
                // phase actually uses right now — was hidden inside the select.
                <span className="ai-phase-override__inherited">
                    {providerName(t, driver.provider)} · <code>{driver.model}</code>
                    {driver.reasoning_effort && ` · ${t.aiSettings.reasoningInForce(driver.reasoning_effort)}`}
                    {driver.temperature !== null && ` · ${t.aiSettings.temperatureInForce(driver.temperature)}`}
                    {driver.context_tokens !== null && ` · ${t.aiSettings.contextInForce(driver.context_tokens)}`}
                </span>
            )}

            {/* Spans the row: as a plain grid child it fell into the first
                column of the next implicit row — an eight-rem column with a
                two-line sentence in it. */}
            {phases.length > 1 && (
                <p className="settings-hint ai-phase-override__note">{t.aiSettings.cacheSharedNote}</p>
            )}
        </div>
    );
}

/**
 * What this phase would cost with the model currently selected.
 *
 * The whole point of the figure being here: the session estimate prices what is
 * already configured, so by the time it moves the choice has been made. This is
 * the number someone needs *while* the select is open.
 */
function PhaseEstimate({
    campaignId, phase, provider, model,
}: {
    campaignId: string;
    phase: string;
    provider: AiProvider;
    model: string;
}) {
    const t = useT();
    const { locale } = useLocale();
    const estimate = usePhaseCostEstimate(campaignId, phase, provider, model);

    if (!estimate.data) return null;
    const { cost_eur: costEur, pricing_source: source, calibrated, audio_minutes: minutes } = estimate.data;

    if (source === 'free') {
        return <p className="model-select__estimate">{t.aiSettings.estimateFree}</p>;
    }
    // Unknown is not zero. Saying so is the whole reason `pricing_source` exists.
    if (costEur === null) {
        return (
            <p className="model-select__estimate model-select__estimate--unknown">
                {t.aiSettings.estimateUnknown}
            </p>
        );
    }

    return (
        <p className="model-select__estimate">
            <strong>
                {t.aiSettings.estimateFor(
                    formatAiMoney(costEur, 'EUR', locale),
                    String(Math.round(minutes / 60)),
                )}
            </strong>
            {' '}
            {calibrated ? t.aiSettings.estimateFromHistory : t.aiSettings.estimateFromDefaults}
        </p>
    );
}
