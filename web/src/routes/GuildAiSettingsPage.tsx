import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import {
    useGuildAiSettings,
    useGuildAiSettingsActions,
    useGuildCampaigns,
    useProviderModels,
    useRemotePcStatus,
    useTranscriptionSettings,
} from '../api/hooks';
import type {
    AiCredentialStatus,
    AiCredentialTestResult,
    AiProvider,
    AiTier,
    SecretVerifyStatus,
    TierChoice,
} from '../api/types';
import { useLocale, useT } from '../i18n';
import { ConfirmModal } from '../components/ConfirmModal';
import { ErrorState, Loading } from '../components/StateViews';
import { TranscriptionSettings } from './TranscriptionSettings';
import { StorageSettings } from './StorageSettings';
import { ModelSelect } from '../components/ModelSelect';
import { NodeHardwareLine, nodeVramFreeMb } from '../components/NodeHardware';
import { InfoTooltip } from '../components/InfoTooltip';
import { AiCostIndicator } from '../components/AiCostIndicator';
import { PROVIDER_CONSOLE, phaseName, phaseUse, providerName } from '../components/aiLabels';
import {
    credentialFieldId,
    IMAGE_PROVIDERS,
    OFFERED_PROVIDERS,
    verifiedProviders,
} from '../components/aiProviders';
import { PricingOverrides, SessionEstimatePanel } from './SessionCostPanel';
import { FormFeedback } from '../components/FormFeedback';
import { ResourceChangePanel } from '../components/ResourceChangePanel';
import { SetupChecklist } from '../components/SetupChecklist';
import { buildChecklist } from '../components/setupChecklistModel';
import { ReadOnlyNotice } from '../components/ReadOnlyNotice';
import { CredentialChangeWizard } from '../components/CredentialChangeWizard';
import { TabPanel, Tabs } from '../components/Tabs';

/** The order of the tabs is the order a server is configured in. */
const TAB_IDS = ['keys', 'models', 'transcription', 'storage', 'costs', 'phases'];

/**
 * The table's keys and models.
 *
 * Two selects, not nine: the pipeline has nine phases, but anyone who does not
 * know it has no way of choosing phase by phase, and the difference that really
 * matters is the economic one between the group that runs a few times on long
 * prompts and the group that runs hundreds of times on mechanical tasks.
 *
 * The key fields are **never** pre-filled: the value never comes back from any
 * route. Of a stored credential we only show the `hint`.
 */
export function GuildAiSettingsPage() {
    const { guildId = '' } = useParams();
    /**
     * Which tab is open, kept in the URL.
     *
     * So that a link into this page can point at the storage rather than at the
     * keys — the bot's refusals do exactly that — and so that coming back from a
     * modal does not throw the reader to the first tab. An unknown value falls
     * back to the keys, which is where a table that has configured nothing has
     * to start anyway.
     */
    const [params, setParams] = useSearchParams();
    const requested = params.get('tab') ?? '';
    const tab = TAB_IDS.includes(requested) ? requested : 'keys';
    const openTab = (id: string) => setParams(id === 'keys' ? {} : { tab: id }, { replace: true });
    // A bad or stale `?tab=` value rendered "keys" but left the wrong value
    // sitting in the address bar, so a reload or a copied link repeated the
    // same disagreement between what's shown and what's typed.
    useEffect(() => {
        if (requested && !TAB_IDS.includes(requested)) openTab('keys');
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [requested]);
    const t = useT();
    const settings = useGuildAiSettings(guildId);
    const actions = useGuildAiSettingsActions(guildId);
    // Both already fetched by the sections below; the checklist reads the same
    // cached answers rather than adding an endpoint of its own.
    const transcription = useTranscriptionSettings(guildId);
    const campaigns = useGuildCampaigns(guildId);

    const [quality, setQuality] = useState<TierChoice | null>(null);
    const [fast, setFast] = useState<TierChoice | null>(null);
    const [imageModel, setImageModel] = useState<TierChoice | null>(null);
    const [saved, setSaved] = useState(false);
    const [pendingRemoval, setPendingRemoval] = useState<AiProvider | null>(null);
    const [changingKey, setChangingKey] = useState(false);
    // Transcription has an explicit Save button and owns a sizeable draft.
    // Mount it lazily, then keep it mounted while the user consults another
    // tab so those unsaved choices do not disappear on a tab switch.
    const [transcriptionMounted, setTranscriptionMounted] = useState(tab === 'transcription');
    const [testResults, setTestResults] = useState<Partial<Record<AiProvider, AiCredentialTestResult>>>({});
    const credentialRevision = JSON.stringify(settings.data?.credentials.map(credential => [
        credential.provider, credential.configured, credential.hint, credential.updated_at,
        credential.verify_status, credential.last_verified_at,
    ]));

    useEffect(() => {
        setTestResults({});
    }, [credentialRevision]);

    useEffect(() => {
        if (tab === 'transcription') setTranscriptionMounted(true);
    }, [tab]);

    useEffect(() => {
        if (!settings.data) return;
        setQuality(settings.data.quality);
        setFast(settings.data.fast);
        setImageModel(settings.data.image);
    }, [settings.data]);

    if (settings.isLoading) return <Loading />;
    if (settings.isError && !settings.data) {
        return <ErrorState error={settings.error} onRetry={() => settings.refetch()} />;
    }
    if (!settings.data) return null;

    const data = settings.data;
    // Reading only requires being a server member; changing keys and models does
    // not: they belong to the server, and a campaign master is not its administrator.
    const readOnly = !data.can_manage;

    async function saveTiers(event: React.FormEvent) {
        event.preventDefault();
        setSaved(false);
        const result = await actions.saveTiers({ quality, fast, image: imageModel });
        if (result) setSaved(true);
    }

    async function test(provider: AiProvider) {
        const result = await actions.testKey(provider);
        if (result) setTestResults((prev) => ({ ...prev, [provider]: result }));
    }

    const activeTextProviders = verifiedProviders(data.credentials);
    const choiceIsActive = (choice: TierChoice | null, providers: AiProvider[]) =>
        choice !== null && providers.includes(choice.provider) && choice.model.trim() !== '';
    const requiredModelsChosen = choiceIsActive(quality, activeTextProviders)
        && choiceIsActive(fast, activeTextProviders);
    const activeImageProviders = verifiedProviders(data.credentials, IMAGE_PROVIDERS);
    const imageChoiceValid = imageModel === null || choiceIsActive(imageModel, activeImageProviders);
    const tiersDirty = JSON.stringify({ quality, fast, image: imageModel }) !== JSON.stringify({
        quality: data.quality,
        fast: data.fast,
        image: data.image,
    });
    const changeTier = (setter: (choice: TierChoice | null) => void) => (choice: TierChoice | null) => {
        setter(choice);
        setSaved(false);
    };

    const checklist = (
        <SetupChecklist
            items={buildChecklist(t, data, transcription.data, campaigns.data?.length)}
            guildId={guildId}
            canManage={!readOnly}
        />
    );

    return (
        <div className="settings-page">
            <header className="settings-page__head">
                <h1>{t.aiSettings.title}</h1>
                <p className="settings-intro">{t.aiSettings.intro}</p>
                <p className={data.ready ? 'inline-feedback inline-feedback--success' : 'form-error'} role="status">
                    {data.ready ? t.aiSettings.ready : t.aiSettings.notReady}
                </p>
            </header>
            {readOnly && <ReadOnlyNotice />}
            <ResourceChangePanel guildId={guildId} canManage={!readOnly} />

            {data.ready ? (
                <details className="settings-details">
                    <summary>{t.setup.checklistTitle}</summary>
                    {checklist}
                </details>
            ) : checklist}

            {/* Four settings that have nothing to do with each other, and two
                things to consult. Stacked, they were a column to scroll looking
                for the one you came for — and each of them is a form, so the
                save button of the third sat a screen below its own heading. */}
            <Tabs
                tabs={TAB_IDS.map((id) => ({ id, label: t.aiSettings.tabs[id as keyof typeof t.aiSettings.tabs] }))}
                current={tab}
                label={t.aiSettings.title}
                onChange={openTab}
            />

            {tab === 'keys' && <TabPanel id="keys">
            <section className="settings-section">
                <h2>{t.aiSettings.keysTitle}</h2>
                <p className="settings-hint">{t.aiSettings.keysIntro}</p>

                {data.credentials.map((credential) => (
                    <CredentialRow
                        key={credential.provider}
                        credential={credential}
                        busy={actions.busy || readOnly}
                        result={testResults[credential.provider]}
                        onSave={(key) => actions.saveKey(credential.provider, key)}
                        onTest={() => test(credential.provider)}
                        onRemove={() => setPendingRemoval(credential.provider)}
                    />
                ))}

                <p className="settings-hint">{t.aiSettings.localNoKey}</p>
                <FormFeedback error={actions.error} errorLabel={t.common.error} />
            </section>

            {/*
              * Replacing a key that works, as its own thing with its own words.
              *
              * The same reasoning as the archive box on the storage tab: this
              * used to be the paste field with a different label, so the press
              * that spends money on a probe and swaps a live credential looked
              * exactly like the one that saves a first key. Only shown when
              * there is a stored key to replace.
              */}
            {!readOnly && data.credentials.some((credential) => credential.configured) && (
                changingKey ? (
                    <CredentialChangeWizard
                        guildId={guildId}
                        credentials={data.credentials}
                        onClose={() => setChangingKey(false)}
                    />
                ) : (
                    <section className="settings-section">
                        <h2>{t.changeWizard.keyTitle}</h2>
                        <p className="settings-hint">{t.changeWizard.keyBody}</p>
                        <button type="button" className="primary" onClick={() => setChangingKey(true)}>
                            {t.changeWizard.keyCta}
                        </button>
                    </section>
                )
            )}
            </TabPanel>}

            {tab === 'models' && <TabPanel id="models">
            <form className="settings-section" onSubmit={saveTiers}>
                <div className="settings-heading-with-help">
                    <h2>{t.aiSettings.modelsTitle}</h2>
                    <InfoTooltip label={t.aiSettings.explain(t.aiSettings.modelsTitle)}>
                        {t.aiSettings.modelsHelp}
                    </InfoTooltip>
                </div>
                <p className="settings-hint">{t.aiSettings.modelsIntro}</p>

                {/* Preselected below from `data.*`, but the selects alone do not
                    say what a brand-new campaign inherits — this states it in
                    plain language before anyone has to guess from the form. */}
                {quality && fast && (
                    <div className="ai-defaults-summary">
                        <strong>{t.aiSettings.defaultsTitle}</strong>
                        <ul>
                            <li>{t.aiSettings.defaultsQuality(providerName(t, quality.provider), quality.model)}</li>
                            <li>{t.aiSettings.defaultsFast(providerName(t, fast.provider), fast.model)}</li>
                            <li>
                                {imageModel
                                    ? t.aiSettings.defaultsImage(providerName(t, imageModel.provider), imageModel.model)
                                    : t.aiSettings.defaultsImageNone}
                            </li>
                        </ul>
                        <p className="settings-hint">{t.aiSettings.defaultsIntro}</p>
                    </div>
                )}

                <TierPicker
                    guildId={guildId}
                    kind="quality"
                    label={t.aiSettings.tierQuality}
                    hint={t.aiSettings.tierQualityHint}
                    help={t.aiSettings.tierQualityHelp}
                    value={quality}
                    disabled={actions.busy || readOnly}
                    credentials={data.credentials}
                    onChange={changeTier(setQuality)}
                />
                <TierPicker
                    guildId={guildId}
                    kind="fast"
                    label={t.aiSettings.tierFast}
                    hint={t.aiSettings.tierFastHint}
                    help={t.aiSettings.tierFastHelp}
                    value={fast}
                    disabled={actions.busy || readOnly}
                    credentials={data.credentials}
                    onChange={changeTier(setFast)}
                />

                <TierPicker
                    guildId={guildId}
                    kind="image"
                    label={t.aiSettings.imageTitle}
                    hint={t.aiSettings.imageIntro}
                    help={t.aiSettings.imageHelp}
                    value={imageModel}
                    disabled={actions.busy || readOnly}
                    credentials={data.credentials}
                    emptyHint={t.aiSettings.imageNone}
                    onChange={changeTier(setImageModel)}
                />

                {/* Splitting the two groups across providers loses no prompt cache
                    — the phases of one share no prefix with the other's — but it
                    does mean two accounts to keep in credit, which is worth
                    knowing before the evening the second one runs dry. */}
                {quality && fast && quality.provider !== fast.provider && (
                    <p className="settings-hint">
                        {t.aiSettings.mixedProviders(
                            providerName(t, quality.provider),
                            providerName(t, fast.provider),
                        )}
                    </p>
                )}


                <FormFeedback
                    error={actions.error}
                    errorLabel={t.common.error}
                    saved={saved}
                    savedLabel={t.aiSettings.saved}
                />

                <button
                    type="submit"
                    disabled={actions.busy || readOnly || !tiersDirty || !requiredModelsChosen || !imageChoiceValid}
                >
                    {t.aiSettings.save}
                </button>
            </form>
            </TabPanel>}

            {transcriptionMounted && <TabPanel id="transcription" active={tab === 'transcription'}>
                <TranscriptionSettings guildId={guildId} readOnly={readOnly} credentials={data.credentials} />
            </TabPanel>}

            {tab === 'storage' && <TabPanel id="storage">
                <StorageSettings guildId={guildId} readOnly={readOnly} />
            </TabPanel>}

            {/* The last two tabs configure nothing: they are consulted. What a
                session would cost and what each phase resolves to are answers,
                and they used to triple the page while the three sections that
                decide whether a table can record scrolled off the bottom. */}
            {tab === 'costs' && <TabPanel id="costs">
                <SessionEstimatePanel guildId={guildId} />
                <details className="settings-details">
                    <summary>{t.costs.pricingTitle}</summary>
                    <PricingOverrides guildId={guildId} readOnly={readOnly} />
                </details>
            </TabPanel>}

            {tab === 'phases' && <TabPanel id="phases">
                <section className="settings-section">
                    <h2>{t.aiSettings.effectiveTitle}</h2>
                    <p className="settings-hint">{t.aiSettings.effectiveIntro}</p>
                    <EffectiveTable phases={data.effective} phaseLabel={t.aiSettings.phase} />
                </section>
            </TabPanel>}

            <ConfirmModal
                open={pendingRemoval !== null}
                title={t.aiSettings.removeKey}
                question={pendingRemoval ? t.aiSettings.removeKeyConfirm(providerName(t, pendingRemoval)) : ''}
                busy={actions.busy}
                error={actions.error}
                confirmLabel={t.aiSettings.removeKey}
                busyLabel={t.common.loading}
                onClose={() => setPendingRemoval(null)}
                onConfirm={async () => {
                    if (!pendingRemoval) return;
                    const provider = pendingRemoval;
                    const result = await actions.removeKey(provider);
                    if (result !== null) {
                        setTestResults((prev) => ({ ...prev, [provider]: undefined }));
                        setPendingRemoval(null);
                    }
                }}
            />
        </div>
    );
}

function CredentialRow({
    credential, busy, result, onSave, onTest, onRemove,
}: {
    credential: AiCredentialStatus;
    busy: boolean;
    result?: AiCredentialTestResult;
    onSave: (key: string) => Promise<unknown>;
    onTest: () => void;
    onRemove: () => void;
}) {
    const t = useT();
    const [draft, setDraft] = useState('');
    const console_ = PROVIDER_CONSOLE[credential.provider];

    // The stored state counts as much as the last test's: a key that ran out of
    // credit during a session was marked by the system, not by a click, and that
    // signal has to stay visible after a reload.
    const status: SecretVerifyStatus | null = result?.status ?? credential.verify_status;

    return (
        <div className="ai-credential">
            <div className="ai-credential__head">
                <strong>{providerName(t, credential.provider)}</strong>
                <span className={credential.configured ? 'inline-feedback inline-feedback--success' : 'settings-hint'}>
                    {credential.configured && credential.hint
                        ? t.aiSettings.keyConfigured(credential.hint)
                        : t.aiSettings.keyMissing}
                </span>
            </div>

            <div className="ai-credential__row">
                {/* Only while there is no key here. Replacing one that works is
                    a managed change — the box below — and the server refuses
                    this route for it, so leaving the field would be offering a
                    press that can only fail. */}
                {!credential.configured && (
                    <>
                        <input
                            id={credentialFieldId(credential.provider)}
                            type="password"
                            value={draft}
                            autoComplete="off"
                            placeholder={t.aiSettings.keyPlaceholder}
                            disabled={busy}
                            onChange={(event) => setDraft(event.target.value)}
                        />
                        <button
                            type="button"
                            disabled={busy || draft.trim() === ''}
                            onClick={async () => {
                                await onSave(draft.trim());
                                setDraft(''); // not kept in the page longer than needed
                            }}
                        >
                            {t.aiSettings.saveKey}
                        </button>
                    </>
                )}
                {credential.configured && (
                    <>
                        <span className="ai-cost-action">
                            <button type="button" disabled={busy} onClick={onTest}>{t.aiSettings.testKey}</button>
                            <AiCostIndicator label={t.aiCost.indicatorLabel} description={t.aiSettings.testKeyCostNote} />
                        </span>
                        <button type="button" className="danger-button" disabled={busy} onClick={onRemove}>
                            {t.aiSettings.removeKey}
                        </button>
                    </>
                )}
            </div>

            {status && <StatusLine status={status} console={console_} />}
            {credential.configured && status === null && (
                <p className="settings-hint settings-hint--warn" role="status">
                    {t.aiSettings.keyVerificationRequired}
                </p>
            )}


            {/*
              * Free tiers that train on what you send them.
              *
              * Discord's Developer Policy (#21) forbids using message content
              * obtained through the APIs to train AI models. We never do — but
              * under BYOK the key is the table's, and Google's free AI Studio
              * tier explicitly uses submitted content to improve its products,
              * models included. We cannot prevent that; the least we owe is to
              * say so at the moment the key is pasted, not in a policy page
              * nobody opens.
              */}
            {credential.provider === 'gemini' && (
                <p className="settings-hint settings-hint--warn">{t.aiSettings.freeTierTrainingWarning}</p>
            )}
        </div>
    );
}

function StatusLine({ status, console }: { status: SecretVerifyStatus; console: string | null }) {
    const t = useT();
    const message = {
        OK: t.aiSettings.testOk,
        AUTH_FAILED: t.aiSettings.testAuthFailed,
        QUOTA_EXHAUSTED: t.aiSettings.testQuotaExhausted,
        UNREACHABLE: t.aiSettings.testUnreachable,
        UNDECRYPTABLE: t.aiSettings.testUndecryptable,
        // Shared union: only a storage credential is ever checked against a
        // bucket, but leaving the entry out renders an empty line instead.
        BUCKET_INVALID: t.storage.testBucketInvalid,
    }[status];

    return (
        <p className={status === 'OK' ? 'inline-feedback inline-feedback--success' : 'form-error'} role="status">
            {message}
            {/* No provider exposes the remaining balance: the most we
                can do is take the user where they can actually see it.
                Worded, not the bare URL it used to print: a screen reader reads
                a link by its text, and «https://platform.openai.com/settings/
                organization/billing» is an address, not a destination. */}
            {status === 'QUOTA_EXHAUSTED' && console && (
                <> <a href={console} target="_blank" rel="noreferrer noopener">{t.aiSettings.openBillingConsole}</a></>
            )}
        </p>
    );
}

/**
 * One provider-and-model choice.
 *
 * `kind` is not always one of the two groups: portraits are a third selection,
 * drawn from a list of image models rather than text ones. Everything else about
 * the control is identical, so it is the same component with a different list —
 * a second picker would have been this one with one line changed.
 */
export function TierPicker({
    guildId, kind, label, hint, help, value, disabled, credentials, providers,
    allowKeyless = false, catalogueOnly = false, onChange, emptyHint,
}: {
    guildId: string;
    kind: AiTier | 'image';
    label: string;
    hint: string;
    help: string;
    value: TierChoice | null;
    disabled: boolean;
    /** What the table has a key for. Decides which providers can be picked. */
    credentials: AiCredentialStatus[];
    /** Restricts a reused picker, notably the self-contained setup wizard. */
    providers?: AiProvider[];
    /** The setup wizard may deliberately offer the table's own Ollama machine. */
    allowKeyless?: boolean;
    /**
     * The catalogue is the whole offer: no id typed by hand, and a stored id
     * the list does not carry is replaced by the recommendation.
     *
     * For the guided setup, where a model belonging to a provider that is no
     * longer chosen was surviving as «another model…» — an Ollama id sitting
     * under Google Gemini, which reads as a select that was never refreshed.
     * The settings page keeps the opposite behaviour on purpose: there an
     * unlisted id may be a perfectly valid model the nightly catalogue lags.
     */
    catalogueOnly?: boolean;
    onChange: (choice: TierChoice | null) => void;
    /** Shown when the chosen provider offers nothing of this kind. */
    emptyHint?: string;
}) {
    const t = useT();
    const { locale } = useLocale();
    const compatibleProviders = providers ?? (kind === 'image' ? IMAGE_PROVIDERS : OFFERED_PROVIDERS);

    // A keyless provider has no key to verify, so this page — which offers only
    // verified ones — never offered it at all, and a table with a machine full
    // of models could not point a single phase at it. What stands in for the
    // key is the machine answering: `capabilities.ollama` is the same proof a
    // verified credential is, obtained the same way, by asking.
    const machine = useRemotePcStatus(guildId, true);
    const ollamaServed = machine.data?.capabilities?.ollama === true;
    const activeProviders = verifiedProviders(credentials, compatibleProviders, allowKeyless || ollamaServed);
    const selectedProvider = value && activeProviders.includes(value.provider) ? value.provider : null;
    const models = useProviderModels(guildId, selectedProvider);
    const options = kind === 'quality'
        ? models.data?.quality
        : kind === 'fast'
            ? models.data?.fast
            : models.data?.image;

    /**
     * A stored model the catalogue no longer carries is replaced; an empty one
     * is left empty.
     *
     * The recommendation used to be filled in the moment a provider was chosen,
     * so that the visible value and the value about to be saved could not
     * disagree. That is now the select's own job — it carries an explicit «no
     * model chosen» entry — because filling it made the choice for the table:
     * the two groups are the one decision this page exists to take, and a model
     * already there is one nobody reads. Which is a different thing from a saved
     * id that has since vanished from the catalogue: that one is replaced, on the
     * guided path, rather than shown as a choice that cannot be made.
     */
    useEffect(() => {
        if (!value || !selectedProvider || !options?.length || !catalogueOnly) return;
        const chosen = value.model.trim();
        if (chosen === '' || options.some((option) => option.id === chosen)) return;
        const first = options.find((option) => option.recommended) ?? options[0];
        onChange({ ...value, model: first.id });
    }, [catalogueOnly, onChange, options, selectedProvider, value]);

    return (
        <fieldset className="ai-tier">
            <legend>
                <span className="ai-tier__legend">
                    {label}
                    <InfoTooltip label={t.aiSettings.explain(label)}>{help}</InfoTooltip>
                </span>
            </legend>
            <p className="settings-hint">{hint}</p>

            <label>
                <span className="ai-field-label">
                    {t.aiSettings.provider}
                    <InfoTooltip label={t.aiSettings.explain(t.aiSettings.provider)}>
                        {t.aiSettings.providerHelp}
                    </InfoTooltip>
                </span>
                <select
                    aria-label={t.aiSettings.provider}
                    value={selectedProvider ?? ''}
                    disabled={disabled || activeProviders.length === 0}
                    onChange={(event) => {
                        onChange({ provider: event.target.value as AiProvider, model: '' });
                    }}
                >
                    <option value="" disabled>
                        {activeProviders.length > 0
                            ? t.aiSettings.chooseVerifiedProvider
                            : t.aiSettings.noVerifiedProvider}
                    </option>
                    {activeProviders.map((provider) => (
                        <option key={provider} value={provider}>
                            {providerName(t, provider)}
                        </option>
                    ))}
                </select>
                <small className={activeProviders.length > 0 ? 'settings-hint' : 'form-error'}>
                    {t.aiSettings.verifiedProvidersOnly}
                    {/* Otherwise the line above is read as a contradiction:
                        Ollama sits in the list and has no key to verify. */}
                    {ollamaServed && ` ${t.aiSettings.ollamaNeedsNoKey}`}
                </small>
            </label>

            {value && selectedProvider && (
                <label>
                    <span className="ai-field-label">
                        {t.aiSettings.model}
                        <InfoTooltip label={t.aiSettings.explain(t.aiSettings.model)}>
                            {t.aiSettings.modelHelp}
                        </InfoTooltip>
                    </span>
                    <ModelSelect
                        value={value.model}
                        options={options ?? []}
                        disabled={disabled}
                        // Empty is a real state here — «you have not chosen yet» —
                        // and it needs an entry of its own, or a native select
                        // would show the first model while holding no value.
                        allowEmpty
                        emptyLabel={t.aiSettings.chooseModel}
                        // A live list is the machine's own inventory; a cached
                        // or built-in one lags what the provider announced
                        // yesterday, and there typing an id is the only way in.
                        allowCustom={!catalogueOnly && models.data?.source !== 'live'}
                        ariaLabel={t.aiSettings.model}
                        onChange={(model) => onChange({ ...value, model })}
                        vramFreeMb={selectedProvider === 'ollama' ? nodeVramFreeMb(machine.data) : null}
                    />
                    {/* The provider is picked but the model select still holds its
                        empty "choose a model" entry: say so right here too, not
                        only in the one summary line at the foot of a form that may
                        hold three of these pickers at once. */}
                    {value.model.trim() === '' && (
                        <small className="settings-hint">{t.aiSettings.chooseModel}</small>
                    )}
                    {/* The memory budget belongs next to the choice, and only
                        where the choice is made against it: a cloud model does
                        not run on the table's card. */}
                    {selectedProvider === 'ollama' && <NodeHardwareLine status={machine.data} />}
                    {/* A provider with no model of this kind is a real state —
                        Ollama has no image endpoint — and saying so beats an
                        empty select the reader has to interpret. */}
                    {emptyHint && models.data && (options ?? []).length === 0 && (
                        <small className="form-error">{emptyHint}</small>
                    )}
                    {/* Where the list came from. A curated fallback and a real
                        read from the table's own machine look identical in a
                        select, so the one case that has to be said out loud is
                        "this is a guess, your node never answered". */}
                    {models.data?.source === 'live' ? (
                        <small>{t.aiSettings.modelsLive}</small>
                    ) : models.data?.source === 'cached' ? (
                        <small className="form-error">{t.aiSettings.modelsCached}</small>
                    ) : models.data?.source === 'unreachable' ? (
                        <small className="form-error">{t.aiSettings.modelsUnreachable}</small>
                    ) : models.data?.refreshed_at ? (
                        <small>{t.aiSettings.catalogRefreshed(
                            new Date(models.data.refreshed_at).toLocaleDateString(locale),
                        )}</small>
                    ) : (
                        <small>{t.aiSettings.catalogCurated}</small>
                    )}
                </label>
            )}
        </fieldset>
    );
}

export function EffectiveTable({
    phases, phaseLabel,
}: {
    phases: Array<{ phase: string; provider: AiProvider; model: string; reasoning_effort?: string | null }>;
    phaseLabel: string;
}) {
    const t = useT();
    return (
        <div className="table-scroll">
            <table className="ai-effective">
                <thead>
                    <tr>
                        <th>{phaseLabel}</th>
                        <th>{t.aiSettings.provider}</th>
                        <th>{t.aiSettings.model}</th>
                        {/* The third thing that decides what a phase costs, and
                            until now the only one this table did not name: the
                            model and the provider were here, the thinking level
                            was only inside the advanced section that sets it. */}
                        <th>{t.aiSettings.reasoningEffort}</th>
                    </tr>
                </thead>
                <tbody>
                    {phases.map((phase) => {
                        const use = phaseUse(t, phase.phase);
                        return (
                        <tr key={phase.phase}>
                            {/* The raw ids — `narrativeFilter`, `reconcile` — ask
                                the reader to know the pipeline to read the table.
                                And the name alone still does not say who spends
                                on it: pressing "Scena" bills the analyst, which
                                is the one thing worth knowing before changing a
                                model here. Behind the tooltip rather than under
                                the name — four extra lines in a nine-row table
                                is not a clarification, it is a second table. */}
                            <td>
                                <span className="ai-field-label">
                                    {phaseName(t, phase.phase)}
                                    {use && (
                                        <InfoTooltip label={t.aiSettings.explain(phaseName(t, phase.phase))}>
                                            {use}
                                        </InfoTooltip>
                                    )}
                                </span>
                            </td>
                            <td>{providerName(t, phase.provider)}</td>
                            <td><code>{phase.model}</code></td>
                            {/* A dash is «left to the pipeline», not «no
                                thinking»: the two are different answers and the
                                second one is a level somebody chose. */}
                            <td title={phase.reasoning_effort ? undefined : t.aiSettings.reasoningDefault}>
                                {phase.reasoning_effort
                                    ? t.aiSettings.reasoningShort(phase.reasoning_effort)
                                    : '—'}
                            </td>
                        </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}
