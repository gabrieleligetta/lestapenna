import { useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
    useGuild,
    useGuildAiSettings,
    useGuildAiSettingsActions,
    useStorageSettings,
} from '../api/hooks';
import type {
    AiCredentialTestResult,
    AiProvider,
    GuildAiSettings,
    TierChoice,
} from '../api/types';
import { useT } from '../i18n';
import { ConfirmModal } from '../components/ConfirmModal';
import { ErrorState, Loading } from '../components/StateViews';
import { FormFeedback } from '../components/FormFeedback';
import { Stepper } from '../components/Stepper';
import { PROVIDER_CONSOLE, providerName } from '../components/aiLabels';
import { OFFERED_PROVIDERS, verifiedProviders } from '../components/aiProviders';
import { TierPicker } from './GuildAiSettingsPage';
import { TranscriptionSettings } from './TranscriptionSettings';
import { StorageSettings } from './StorageSettings';
import { ReadOnlyNotice } from '../components/ReadOnlyNotice';


/**
 * What a table can connect at the first step.
 *
 * Cloud keys only, deliberately. The table's own Ollama is not a starting
 * point: no local machine covers every phase of the pipeline today, so a table
 * that picked it here would finish the wizard and still not record. It stays a
 * second configuration, chosen per phase at the step below once a key exists —
 * and only when the machine actually answers, which `TierPicker` asks it.
 */
const KEY_PROVIDERS: AiProvider[] = OFFERED_PROVIDERS.filter((provider) => provider !== 'ollama');

/** What the model step may point a phase at, the table's own machine included. */
const MODEL_PROVIDERS = OFFERED_PROVIDERS;

/**
 * The guided first configuration of a server.
 *
 * A table cannot record without a key and a transcription engine — `$listen`
 * refuses, and rightly, because a session recorded without them is hours of
 * audio nobody can read. What was missing was any path to that state: a new
 * server showed an empty campaign list with two small links, and the settings
 * page opened on six sections and one red line.
 *
 * **Not a gate.** Every step writes as it goes, through the same endpoints the
 * settings page uses, so leaving halfway leaves a table half configured rather
 * than nothing — and coming back resumes where the data says it stopped. There
 * is also no review step: the secrets never come back from any GET, so a
 * «check your answers» screen could only lie about them.
 */
export function GuildSetupWizard() {
    const { guildId = '' } = useParams();
    const [params, setParams] = useSearchParams();

    const settings = useGuildAiSettings(guildId);

    if (settings.isLoading) return <Loading />;
    if (settings.isError && !settings.data) return <ErrorState error={settings.error} />;
    if (!settings.data) return null;

    const data = settings.data;
    const readOnly = !data.can_manage;

    // Both halves out of the one response the gate is computed from. They used
    // to read the transcription state from a second query, which meant the card
    // said «to do» while that query was in flight and kept saying it if the
    // query failed — a page whose whole job is naming what is missing, naming
    // the wrong thing. `can_transcribe` is the same `checkAiReadiness` field
    // `needsKeys` is built from, so the hub and the gate cannot disagree.
    const keysDone = data.missing_providers.length === 0 && data.can_transcribe && data.embedding !== null;
    const storageDone = data.can_store;

    const which = params.get('w');
    const open = (w: string | null) => setParams(w ? { w } : {}, { replace: true });

    if (which === 'keys') {
        return <KeysWizard
            guildId={guildId}
            readOnly={readOnly}
            settings={data}
            done={keysDone}
            onClose={() => open(null)}
        />;
    }
    if (which === 'storage') {
        return <StorageWizard guildId={guildId} readOnly={readOnly} done={storageDone} onClose={() => open(null)} />;
    }

    return (
        <SetupHub
            guildId={guildId}
            readOnly={readOnly}
            keysDone={keysDone}
            storageDone={storageDone}
            onOpen={open}
        />
    );
}

/**
 * The two wizards, side by side, and what is still owed.
 *
 * Two rather than one long stepper because they fail for different reasons and
 * are fixed in different places: a key is fetched from a provider console, a
 * bucket is opened at a storage company. Mixing them into one queue means
 * somebody who has done half of it comes back to a form that starts from the
 * beginning and does not say which half.
 */
function SetupHub({
    guildId, readOnly, keysDone, storageDone, onOpen,
}: {
    guildId: string;
    readOnly: boolean;
    keysDone: boolean;
    storageDone: boolean;
    onOpen: (w: string | null) => void;
}) {
    const t = useT();
    // The half of the setup that happens in Discord: the browser cannot see a
    // channel, so the server reports it as three booleans.
    const guild = useGuild(guildId);
    const discord = guild.data?.discord;
    // Both are cache reads: the page above already asks for them. They say
    // whether a wizard has been *begun*, which is a different question from
    // whether it is finished and needs a different word on its button.
    const settings = useGuildAiSettings(guildId);
    const storage = useStorageSettings(guildId);

    /**
     * The storage wizard is finished when its last step has been answered.
     *
     * `can_store` is the server's question — «could this table write a
     * recording» — and it is true as soon as bucket and key are there. The
     * cleanup step comes after that and is a decision somebody has to take:
     * until they have, the wizard is not done, whatever the bot could manage.
     */
    const cleanupDecided = (storage.data?.janitor.decided_at ?? null) !== null;
    const storageFinished = storageDone && cleanupDecided;
    const bothDone = keysDone && storageFinished;
    const channelsDone = !!discord?.commandChannel && !!discord?.summaryChannel;
    const serverDone = channelsDone && bothDone;

    return (
        <div className="settings-page">
            <h1>{t.setup.hubTitle}</h1>
            <p className="settings-intro">{t.setup.hubIntro}</p>

            {/* A brand-new server has done nothing yet — that is the whole
                starting state, not a failure — so "not ready" reads in the
                same neutral tone as "ready" and reserves .form-error for a
                step that was actually attempted and failed. */}
            <p className="status" role="status">
                {serverDone ? t.setup.hubReady : t.setup.hubBlocked}
            </p>

            {/* Reading the settings only requires being a member of the server;
                changing them does not. Someone who cannot act is told so once,
                and loudly, instead of meeting a disabled control per step. */}
            {readOnly && <ReadOnlyNotice />}

            {/* The first two of the four steps the bot lists when it joins. The
                other two are a campaign's and are asked on the campaign's own
                page: they used to be here too, which meant this page had to
                guess which campaign it was talking about. */}
            <SetupStep index={1} title={t.setup.hubStepChannels} what={t.setup.hubStepChannelsWhat} done={channelsDone} />

            <SetupStep index={2} title={t.setup.hubStepKeys} what={t.setup.hubStepKeysWhat} done={bothDone}>
                <WizardCard
                    title={t.setup.wizardKeys}
                    what={t.setup.wizardKeysWhat}
                    done={keysDone}
                    started={(settings.data?.credentials ?? []).some((entry) => entry.configured)}
                    onOpen={() => onOpen('keys')}
                />
                <WizardCard
                    title={t.setup.wizardStorage}
                    what={t.setup.wizardStorageWhat}
                    done={storageFinished}
                    started={!!storage.data?.provider}
                    onOpen={() => onOpen('storage')}
                />
            </SetupStep>

            {/* Where the setup goes on. The last two steps belong to a campaign,
                so they are asked once there is one to ask them about — and the
                deck is where a campaign is made. */}
            {serverDone && (
                <section className="settings-section">
                    <p className="settings-hint">{t.setup.serverDoneNext}</p>
                    <Link className="arcane-button" to={`/guilds/${guildId}/campaigns`}>
                        {t.setup.serverDoneGo}
                    </Link>
                </section>
            )}
        </div>
    );
}

/**
 * One of the four steps, with what it is and whether it is done.
 *
 * The number is on screen because the same four are numbered in the welcome
 * message: somebody who read that one and came here has to be able to see that
 * this is the same list, not another one.
 */
export function SetupStep({
    index, title, what, done, children,
}: {
    index: number;
    title: string;
    what: string;
    done: boolean;
    children?: React.ReactNode;
}) {
    const t = useT();

    return (
        <section className="settings-section">
            <div className="ai-credential__head">
                {/* A heading, not a <strong>: this label and WizardCard's below
                    it are the only navigational skeleton this page has — a
                    screen reader jumping by heading level found nothing here
                    before. .setup-step__title resets the visual weight back to
                    what a bold inline label looked like; only the semantics
                    changed. */}
                <h2 className="setup-step__title">{index}. {title}</h2>
                {/* Not-done-yet is the default state of a fresh step, not an
                    error: plain .inline-feedback is already the neutral tone,
                    red stays for a step that was tried and actually failed. */}
                <span className={done ? 'inline-feedback inline-feedback--success' : 'inline-feedback'}>
                    {done ? t.setup.wizardDone : t.setup.wizardTodo}
                </span>
            </div>
            <p className="settings-hint">{what}</p>
            {children}
        </section>
    );
}

function WizardCard({
    title, what, done, started, onOpen,
}: {
    title: string;
    what: string;
    done: boolean;
    /**
     * Whether anything has been filled in yet.
     *
     * «Start» said to somebody who has already chosen a provider and named a
     * bucket reads as an offer to throw that away and begin again — and since
     * the draft is now saved a step at a time, that is exactly the state a table
     * comes back to.
     */
    started: boolean;
    onOpen: () => void;
}) {
    const t = useT();

    return (
        <section className="settings-section">
            <div className="ai-credential__head">
                <strong>{title}</strong>
                {/* Not-done-yet is the default state of a fresh step, not an
                    error: plain .inline-feedback is already the neutral tone,
                    red stays for a step that was tried and actually failed. */}
                <span className={done ? 'inline-feedback inline-feedback--success' : 'inline-feedback'}>
                    {done ? t.setup.wizardDone : t.setup.wizardTodo}
                </span>
            </div>
            <p className="settings-hint">{what}</p>
            <button type="button" className={done ? undefined : 'primary'} onClick={onOpen}>
                {done ? t.setup.wizardReview : started ? t.setup.wizardResume : t.setup.wizardOpen}
            </button>
        </section>
    );
}

/**
 * Wizard one: who does the work, and whose key pays for it.
 *
 * Three steps because they depend on each other in this order — a provider,
 * then the models it offers, then what turns speech into text — and every one
 * writes as it goes through the same endpoints the settings page uses. Leaving
 * halfway leaves a table half configured rather than nothing.
 */
function KeysWizard({
    guildId, readOnly, settings, done, onClose,
}: {
    guildId: string;
    readOnly: boolean;
    settings: GuildAiSettings;
    done: boolean;
    onClose: () => void;
}) {
    const t = useT();
    const [step, setStep] = useState(() => firstUnfinishedStep(settings));
    const steps = [t.setup.stepKey, t.setup.stepModels, t.setup.stepTranscription, t.embedding.title];

    return (
        <div className="settings-page">
            <h1>{t.setup.wizardKeys}</h1>
            <p className="settings-intro">{t.setup.wizardKeysWhat}</p>
            {readOnly && <ReadOnlyNotice />}

            <Stepper steps={steps} current={step} label={t.setup.wizardKeys} />

            {step === 0 && <KeyStep guildId={guildId} readOnly={readOnly} />}
            {step === 1 && <ModelsStep guildId={guildId} readOnly={readOnly} />}
            {step === 2 && (
                <section className="settings-section">
                    <h2>{t.setup.transcriptionTitle}</h2>
                    <p className="settings-hint">{t.setup.transcriptionIntro}</p>
                    <TranscriptionSettings
                        guildId={guildId}
                        readOnly={readOnly}
                        credentials={settings.credentials}
                        // The step above is the heading, and here a table picks
                        // the model, not the machinery: with a Gemini key that
                        // means the batch model.
                        inWizard
                    />
                </section>
            )}
            {step === 3 && <EmbeddingStep guildId={guildId} readOnly={readOnly} settings={settings} />}

            <SetupStepNav
                step={step}
                total={steps.length}
                done={done}
                onBack={() => setStep((value) => value - 1)}
                onNext={() => setStep((value) => value + 1)}
                onClose={onClose}
            />
        </div>
    );
}

/**
 * Wizard two: where this table's own bytes go.
 *
 * Three steps, like the keys wizard, and for the same reason: they are done in
 * different places and at different moments — a bucket is opened at a storage
 * company, its two halves of a key pair are fetched from a page that shows the
 * secret once, and what may be deleted is a decision nobody should be making
 * while hunting for a key. It is the same form as the settings page, shown a
 * part at a time, so both save through exactly one piece of code.
 */
function StorageWizard({
    guildId, readOnly, done, onClose,
}: {
    guildId: string;
    readOnly: boolean;
    done: boolean;
    onClose: () => void;
}) {
    const t = useT();
    const stored = useStorageSettings(guildId);
    const [step, setStep] = useState(0);
    const steps = [t.setup.storageStepBucket, t.setup.storageStepKeys, t.setup.storageStepCleanup];

    /**
     * Opens where the table stopped, like the keys wizard next to it.
     *
     * Since the draft is saved a step at a time, coming back meant reading the
     * bucket you had already chosen, on the step you had already done, with the
     * page telling you the thing that was missing lived on the next one.
     *
     * Positioned once, and only when the answer arrives: the settings are not
     * there on the first render, and moving somebody who has already started
     * clicking would be worse than starting them at the beginning.
     */
    const positioned = useRef(false);
    useEffect(() => {
        if (positioned.current || !stored.data) return;
        positioned.current = true;
        if (!stored.data.provider || !stored.data.bucket) setStep(0);
        // Not «is there a key»: one the provider refused is still this step's business.
        else if (!stored.data.usable) setStep(1);
        else setStep(2);
    }, [stored.data]);

    return (
        <div className="settings-page">
            <h1>{t.setup.wizardStorage}</h1>
            <p className="settings-intro">{t.setup.storageIntro}</p>
            {readOnly && <ReadOnlyNotice />}

            <Stepper steps={steps} current={step} label={t.setup.wizardStorage} />

            <StorageSettings guildId={guildId} readOnly={readOnly} step={step} />

            <SetupStepNav
                step={step}
                total={steps.length}
                done={done}
                onBack={() => setStep((value) => value - 1)}
                onNext={() => setStep((value) => value + 1)}
                onClose={onClose}
            />
        </div>
    );
}

/**
 * The bar at the foot of a wizard.
 *
 * «Done» is not a button that marks anything: it goes back to the hub, which
 * reads the same state the server does. A wizard that let somebody declare
 * itself finished would be a second opinion about whether a key works.
 */
/**
 * The foot of a setup step: back, next, and «back to the hub» on the last one.
 *
 * Not `components/WizardNav`, which it used to share a name with: that one is
 * the foot of a wizard that *performs* something at the end (an action label, a
 * `blocked` reason, a disabled state while a field is empty). This one only
 * walks through what is already done, so the last button leaves rather than acts.
 */
function SetupStepNav({
    step, total, done, onBack, onNext, onClose,
}: {
    step: number;
    total: number;
    done: boolean;
    onBack?: () => void;
    onNext?: () => void;
    onClose: () => void;
}) {
    const t = useT();

    return (
        <div className="ai-credential__row">
            {total > 1 && (
                <button type="button" disabled={step === 0} onClick={onBack}>
                    {t.setup.back}
                </button>
            )}
            {step < total - 1 ? (
                <button type="button" className="primary" onClick={onNext}>
                    {t.setup.next}
                </button>
            ) : (
                <button type="button" className={done ? 'primary' : undefined} onClick={onClose}>
                    {t.setup.backToHub}
                </button>
            )}
        </div>
    );
}

/**
 * Where to open the keys wizard: on the first thing still missing.
 *
 * Somebody who pasted a key yesterday and came back for the models was made to
 * walk past the key step again, which reads as «it did not take». The steps are
 * ordered by dependency, so the first unfinished one is also the only one that
 * can be worked on.
 */
function firstUnfinishedStep(settings: GuildAiSettings): number {
    const hasKey = settings.credentials.some(
        (entry) => entry.configured && entry.verify_status === 'OK',
    );
    if (!hasKey) return 0;
    if (!settings.quality || !settings.fast) return 1;
    if (!settings.can_transcribe) return 2;
    if (!settings.embedding) return 3;
    return 2;
}

/** Server default only: each campaign may pin a different vector space explicitly. */
function EmbeddingStep({
    guildId, readOnly, settings,
}: {
    guildId: string;
    readOnly: boolean;
    settings: GuildAiSettings;
}) {
    const t = useT();
    const actions = useGuildAiSettingsActions(guildId);
    const recommended = settings.embedding_options.find(
        option => option.model === settings.embedding_recommended_model,
    );
    const initial = settings.embedding
        ? `${settings.embedding.provider}\0${settings.embedding.model}`
        : recommended
            ? `${recommended.provider}\0${recommended.model}`
            : '';
    const [choice, setChoice] = useState(initial);
    const [saved, setSaved] = useState(false);

    return (
        <section className="settings-section">
            <h2>{t.embedding.title}</h2>
            <p className="settings-hint">{t.embedding.intro}</p>
            <p className="settings-hint">{t.setup.embeddingServerHint}</p>
            {settings.embedding_options.length === 0 ? (
                <p className="form-error">{t.embedding.noOptions}</p>
            ) : (
                <label>
                    <span>{t.embedding.chooseFirst}</span>
                    <select
                        value={choice}
                        disabled={readOnly || actions.busy}
                        onChange={(event) => { setChoice(event.target.value); setSaved(false); }}
                    >
                        <option value="">—</option>
                        {settings.embedding_options.map(option => (
                            <option
                                key={`${option.provider}:${option.model}`}
                                value={`${option.provider}\0${option.model}`}
                            >
                                {option.model === settings.embedding_recommended_model ? '★ ' : ''}
                                {providerName(t, option.provider)} · {option.model}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            <button
                type="button"
                className="primary"
                disabled={readOnly || actions.busy || !choice}
                onClick={async () => {
                    const [provider, model] = choice.split('\0') as [AiProvider, string];
                    const result = await actions.saveTiers({ embedding: { provider, model } });
                    setSaved(result !== null);
                }}
            >
                {t.aiSettings.save}
            </button>
            <FormFeedback
                error={actions.error}
                saved={saved}
                savedLabel={t.aiSettings.saved}
            />
        </section>
    );
}

/**
 * Step one: where the AI runs, and the key that pays for it.
 *
 * Saving and verifying are one button here, unlike the settings page: someone
 * pasting a key for the first time has no way to tell a typo from a provider
 * being down, and the answer to both arrives from the same round trip.
 */
function KeyStep({ guildId, readOnly }: { guildId: string; readOnly: boolean }) {
    const t = useT();
    const settings = useGuildAiSettings(guildId);
    const actions = useGuildAiSettingsActions(guildId);

    const [chosen, setChosen] = useState<AiProvider | null>(null);
    const [draft, setDraft] = useState('');
    const [result, setResult] = useState<AiCredentialTestResult | null>(null);
    const [removing, setRemoving] = useState(false);

    /**
     * The provider the table already uses, when there is exactly one.
     *
     * The step always opened on Gemini, so somebody who had pasted an OpenAI key
     * came back to a radio on the other provider and an empty key field — which
     * reads as «it did not take», about a key that is stored and working. With one
     * key there is only one sensible answer, and with two or none the old default
     * stands. Derived rather than pushed into state by an effect: the settings
     * arrive after the first render, and an effect would fight whatever the reader
     * had already clicked.
     */
    const configured = (settings.data?.credentials ?? [])
        .filter((entry) => entry.configured && KEY_PROVIDERS.includes(entry.provider))
        .map((entry) => entry.provider);
    const provider = chosen ?? (configured.length === 1 ? configured[0] : 'gemini');

    const credential = settings.data?.credentials.find((entry) => entry.provider === provider);

    async function saveAndVerify() {
        setResult(null);
        const saved = await actions.saveKey(provider, draft.trim());
        if (saved === null) return;
        setDraft(''); // not kept in the page a moment longer than needed
        setResult(await actions.testKey(provider));
    }

    return (
        <section className="settings-section">
            <h2>{t.setup.keyTitle}</h2>
            <p className="settings-hint">{t.setup.keyIntro}</p>

            <fieldset className="ai-tier">
                <legend>{t.aiSettings.provider}</legend>
                {KEY_PROVIDERS.map((candidate) => (
                    <label key={candidate} className="settings-form__check">
                        <input
                            type="radio"
                            name="setup-provider"
                            checked={provider === candidate}
                            disabled={readOnly}
                            onChange={() => { setChosen(candidate); setResult(null); }}
                        />
                        <span>{providerName(t, candidate)}</span>
                    </label>
                ))}
            </fieldset>

            <label>
                <span>{t.aiSettings.keysTitle}</span>
                <div className="ai-credential__row">
                    <input
                        type="password"
                        value={draft}
                        autoComplete="off"
                        placeholder={t.aiSettings.keyPlaceholder}
                        disabled={readOnly || actions.busy}
                        onChange={(event) => setDraft(event.target.value)}
                    />
                    <button
                        type="button"
                        className="primary"
                        disabled={readOnly || actions.busy || draft.trim() === ''}
                        onClick={saveAndVerify}
                    >
                        {t.setup.keySaveAndVerify}
                    </button>
                </div>
                {PROVIDER_CONSOLE[provider] && (
                    <small>
                        <a href={PROVIDER_CONSOLE[provider]!} target="_blank" rel="noreferrer noopener">
                            {PROVIDER_CONSOLE[provider]}
                        </a>
                    </small>
                )}
                {credential?.configured && credential.hint && (
                    <small className="inline-feedback inline-feedback--success">{t.setup.keyStored(credential.hint)}</small>
                )}
            </label>

            {/* Outside the label on purpose — a button inside one is a click the
                label forwards to the field. A stored key was a dead end here: it
                was named and could not be taken back, so a table that had pasted
                the wrong one had to go and find the settings page. */}
            {credential?.configured && (
                <button
                    type="button"
                    className="danger-button"
                    disabled={readOnly || actions.busy}
                    onClick={() => setRemoving(true)}
                >
                    {t.aiSettings.removeKey}
                </button>
            )}

            {result && (
                <p className={result.status === 'OK' ? 'inline-feedback inline-feedback--success' : 'form-error'} role="status">
                    {result.status === 'OK' ? t.setup.keyVerified : t.aiSettings.testAuthFailed}
                </p>
            )}

            {/*
              * Google's free AI Studio tier uses what it is sent to improve its
              * own products, models included. We never train on anything, but
              * under BYOK the key is the table's — so this is said at the moment
              * the key is pasted, not in a policy page nobody opens.
              */}
            {provider === 'gemini' && (
                <p className="settings-hint settings-hint--warn">{t.aiSettings.freeTierTrainingWarning}</p>
            )}

            <FormFeedback error={actions.error} saved={false} savedLabel="" />

            <ConfirmModal
                open={removing}
                title={t.aiSettings.removeKey}
                question={t.aiSettings.removeKeyConfirm(providerName(t, provider))}
                busy={actions.busy}
                error={actions.error}
                confirmLabel={t.aiSettings.removeKey}
                busyLabel={t.common.loading}
                onClose={() => setRemoving(false)}
                onConfirm={async () => {
                    await actions.removeKey(provider);
                    setResult(null);
                    setRemoving(false);
                }}
            />
        </section>
    );
}

/**
 * Step two: the two groups, already filtered by what step one configured.
 *
 * The table's own machine is in the list but is not admitted without a key:
 * `TierPicker` offers it only when the machine answers that it serves Ollama,
 * which is the same proof a verified credential is. A server with no computer
 * of its own attached was being shown «the table's computer» as a choice, and
 * choosing it pointed a phase at nothing.
 */
function ModelsStep({ guildId, readOnly }: {
    guildId: string;
    readOnly: boolean;
}) {
    const t = useT();
    const settings = useGuildAiSettings(guildId);
    const actions = useGuildAiSettingsActions(guildId);

    const [quality, setQuality] = useState<TierChoice | null>(null);
    const [fast, setFast] = useState<TierChoice | null>(null);
    const [image, setImage] = useState<TierChoice | null>(null);
    const [saved, setSaved] = useState(false);

    /**
     * Fill the form from the server once, and never again while somebody works.
     *
     * `settings.data` is a React Query object whose identity changes on every
     * refetch, and a window regaining focus is enough to cause one. Re-running
     * this on each of those wrote the STORED value — still empty, because nothing
     * is saved until the button at the foot of the step — over the model already
     * chosen. TierPicker then filled the gap with its recommendation, so a table
     * that had deliberately picked a different model watched it turn back into
     * the recommended one on its own. That is what «the model select does not
     * work» looks like from the outside.
     */
    const hydrated = useRef(false);
    useEffect(() => {
        if (!settings.data || hydrated.current) return;
        hydrated.current = true;
        /**
         * With exactly one verified service, pick it.
         *
         * Reported from a real table (#000002): one key, and this step came up on
         * «choose a verified service» whose list, once opened, had a single entry.
         * A question with one possible answer should not be asked — and TierPicker
         * then fills in the model, so the pair is complete without a click.
         *
         * Chosen HERE, where the value lives, and not inside the picker: a child's
         * effect runs before its parent's, so a default set down there would be
         * overwritten by this very hydration in the same commit, and its own
         * dependencies would not have changed enough to try again.
         */
        const verified = verifiedProviders(settings.data.credentials, MODEL_PROVIDERS);
        const sole = (): TierChoice | null =>
            (verified.length === 1 ? { provider: verified[0], model: '' } : null);
        setQuality(settings.data.quality ?? sole());
        setFast(settings.data.fast ?? sole());
        // Not portraits: they are opt-in, and a service filled in here would be
        // a half-choice — a provider with no model — standing between the table
        // and a Save it never asked to make.
        setImage(settings.data.image);
    }, [settings.data]);

    if (!settings.data) return null;

    /** A service chosen with no model is not a choice the server would accept. */
    const incomplete = [quality, fast, image].some(
        (choice) => choice !== null && choice.model.trim() === '',
    );

    return (
        <form
            className="settings-section"
            onSubmit={async (event) => {
                event.preventDefault();
                setSaved(false);
                if (await actions.saveTiers({ quality, fast, image })) setSaved(true);
            }}
        >
            <h2>{t.setup.modelsTitle}</h2>
            <p className="settings-hint">{t.setup.modelsIntro}</p>

            <TierPicker
                guildId={guildId}
                kind="quality"
                label={t.aiSettings.tierQuality}
                hint={t.aiSettings.tierQualityHint}
                help={t.aiSettings.tierQualityHelp}
                value={quality}
                disabled={readOnly || actions.busy}
                credentials={settings.data.credentials}
                providers={MODEL_PROVIDERS}
                catalogueOnly
                onChange={setQuality}
            />
            <TierPicker
                guildId={guildId}
                kind="fast"
                label={t.aiSettings.tierFast}
                hint={t.aiSettings.tierFastHint}
                help={t.aiSettings.tierFastHelp}
                value={fast}
                disabled={readOnly || actions.busy}
                credentials={settings.data.credentials}
                providers={MODEL_PROVIDERS}
                catalogueOnly
                onChange={setFast}
            />
            {/* Portraits are the third choice, and asking for it here is the
                only way somebody finds out it exists: the wizard is where a new
                table configures models, and it used to end without it. */}
            <TierPicker
                guildId={guildId}
                kind="image"
                label={t.aiSettings.imageTitle}
                hint={t.aiSettings.imageIntro}
                help={t.aiSettings.imageHelp}
                value={image}
                disabled={readOnly || actions.busy}
                credentials={settings.data.credentials}
                emptyHint={t.aiSettings.imageNone}
                catalogueOnly
                onChange={setImage}
            />

            {/* The memory model used to be asked here, as a third pick. It is
                not the server's: these two run on every campaign of this table,
                that one writes the memory of ONE of them. Asking it here made
                this step report itself as owed because a campaign — sometimes a
                campaign the reader had never opened — had not chosen one. It is
                asked on that campaign's own page. */}

            <FormFeedback error={actions.error} saved={saved} savedLabel={t.aiSettings.saved} />
            {/* The service is preselected when there is only one; the model is
                not, because these two groups are the one decision this step
                exists to take. So say what is still owed rather than let the
                press come back as «a model is required for the quality group». */}
            {incomplete && <p className="settings-hint" role="status">{t.setup.modelStillNeeded}</p>}
            <button type="submit" className="primary" disabled={readOnly || actions.busy || incomplete}>
                {t.aiSettings.save}
            </button>
        </form>
    );
}
