import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
    useProviderModels,
    useRemotePcStatus,
    useRemoteWhisperModels,
    useTranscriptionActions,
    useTranscriptionSettings,
} from '../api/hooks';
import type { AiCredentialStatus, AiModelOption } from '../api/types';
import { ModelSelect } from '../components/ModelSelect';
import { NodeHardwareLine, nodeVramFreeMb } from '../components/NodeHardware';
import { useT } from '../i18n';
import { Badge } from '../components/Badge';
import { FormFeedback } from '../components/FormFeedback';
import { verifiedProviders } from '../components/aiProviders';
import { ErrorState, Loading } from '../components/StateViews';

/** Hours of speech in a typical session, for the estimate. */
const TYPICAL_SESSION_HOURS = 4;

/**
 * Where this table's audio goes to become text.
 *
 * Two questions, in the order they actually depend on each other: first **who**
 * transcribes — a machine of yours, Gemini, OpenAI — and only then how that
 * one does it. They used to be one flat list of three, which put "a Gemini
 * batch job" beside "my own computer" as if they were comparable choices, and
 * offered a Gemini-only mode to a table that had chosen OpenAI.
 *
 * The stored shape is unchanged: `engine` plus `cloud.provider` already say all
 * of this, so the two steps are read back out of them rather than stored twice.
 *
 * The two routes never cross on their own: falling back from a switched-off
 * machine to a paid model would spend money nobody authorized, over a fault
 * that is often solved by switching a computer on.
 */
type Destination = 'remote' | 'gemini' | 'openai' | '';

export function TranscriptionSettings({
    guildId, readOnly, credentials, inWizard = false,
}: {
    guildId: string;
    readOnly: boolean;
    /** What the table has a key for. Decides which cloud providers are offered. */
    credentials: AiCredentialStatus[];
    /**
     * Whether this is the setup wizard, which changes two things.
     *
     * It heads its own step, so the section does not repeat the title and the
     * same sentence underneath it. It starts with direct transcription;
     * Batch needs a paid Gemini project confirmed in the settings page.
     *
     * Same shape as `StorageSettings`, which takes the wizard's `step` and
     * drops its own heading for it.
     */
    inWizard?: boolean;
}) {
    const t = useT();
    const settings = useTranscriptionSettings(guildId);
    const actions = useTranscriptionActions(guildId);

    const [destination, setDestination] = useState<Destination>('');
    /**
     * Gemini's second question, and only Gemini's: it is the one with a Batch API.
     */
    const [geminiMode, setGeminiMode] = useState<'cloud' | 'batch'>('cloud');
    const [batchPaidConfirmed, setBatchPaidConfirmed] = useState(false);
    const [cloudModel, setCloudModel] = useState('');
    const [cloudConcurrency, setCloudConcurrency] = useState(2);
    const [batchModel, setBatchModel] = useState('');
    const [remoteModel, setRemoteModel] = useState('');
    const [saved, setSaved] = useState(false);

    useEffect(() => {
        const data = settings.data;
        if (!data) return;
        // Read the two steps back out of the one stored engine.
        if (data.engine === 'remote') setDestination('remote');
        else if (data.engine === 'batch') { setDestination('gemini'); setGeminiMode('batch'); }
        else if (data.engine === 'cloud') { setDestination(data.cloud.provider === 'gemini' ? 'gemini' : 'openai'); setGeminiMode('cloud'); }
        else setDestination('');
        setBatchPaidConfirmed(data.batch_paid_confirmed);
        setCloudModel(data.cloud.model);
        setCloudConcurrency(data.cloud.concurrency);
        setBatchModel(data.batch.model);
        setRemoteModel(data.remote.model ?? '');
    }, [settings.data]);

    const openaiModels = useProviderModels(guildId, 'openai');
    const geminiModels = useProviderModels(guildId, 'gemini');
    const remoteModels = useRemoteWhisperModels(guildId, destination === 'remote');
    // A table can run the companion app for Ollama alone and never install a
    // speech model. Offering it as a place to transcribe would be offering
    // sessions that quietly never get transcribed.
    const machine = useRemotePcStatus(guildId, true);
    const machineCanTranscribe = machine.data?.capabilities?.asr !== false;

    // Only what this table has a key for: a cloud model on a provider it cannot
    // authenticate against is audio nobody will transcribe, discovered after the
    // session rather than here.
    const usableProviders = new Set(verifiedProviders(credentials, ['openai', 'gemini']));
    const geminiOptions = geminiModels.data?.transcription ?? [];
    const openaiOptions = openaiModels.data?.transcription ?? [];
    const cloudOptions = destination === 'openai' ? openaiOptions : geminiOptions;

    const installedModels: AiModelOption[] = (remoteModels.data?.models ?? []).map((model) => ({
        id: model.id,
        label: null,
        recommended: model.id === remoteModels.data?.current,
        input_per_million: null,
        output_per_million: null,
        per_minute_usd: null,
        per_image_usd: null,
        context_tokens: null,
        runs_on_your_hardware: true,
        included_in_subscription: false,
        size_on_disk_mb: model.size_on_disk_mb,
    }));

    if (settings.isLoading) return <Loading />;
    if (settings.isError && !settings.data) {
        return <ErrorState error={settings.error} onRetry={() => settings.refetch()} />;
    }
    if (!settings.data) return <ErrorState onRetry={() => settings.refetch()} />;
    const data = settings.data;
    const disabled = readOnly || actions.busy;

    /** Moving to another provider carries a model that provider does not have. */
    function chooseDestination(next: Destination) {
        setDestination(next);
        if (next === 'openai' || next === 'gemini') {
            const options = next === 'openai' ? openaiOptions : geminiOptions;
            if (options.length > 0 && !options.some((option) => option.id === cloudModel)) {
                setCloudModel(options[0].id);
            }
        }
    }

    async function save() {
        setSaved(false);
        const engine = destination === 'remote'
            ? 'remote'
            : destination === 'gemini' && geminiMode === 'batch'
                ? 'batch'
                : destination === '' ? null : 'cloud';
        const result = await actions.save({
            engine,
            batch_paid_confirmed: batchPaidConfirmed,
            ...(engine === 'cloud' && cloudModel.trim()
                ? { cloud_model: cloudModel.trim(), cloud_concurrency: cloudConcurrency }
                : {}),
            ...(engine === 'batch' && batchModel.trim() ? { batch_model: batchModel.trim() } : {}),
            ...(engine === 'remote' ? { remote_model: remoteModel.trim() || null } : {}),
        });
        if (result) setSaved(true);
    }

    // The price of the model on screen; the server's figure is about the saved one,
    // and before the first save there is none.
    const perMinute = cloudOptions.find((option) => option.id === cloudModel)?.per_minute_usd
        ?? data.cloud_usd_per_minute;

    // The `id` is named so a campaign — which can only *report* the engine —
    // can send whoever wants to change it to the exact place where it changes.
    return (
        <section className="settings-section" id="transcription">
            {/* The wizard heads its own step, and says the same thing there. */}
            {!inWizard && (
                <>
                    <h2>{t.transcription.title}</h2>
                    <p className="settings-hint">{t.transcription.intro}</p>
                </>
            )}

            {!data.usable && (
                <p className="form-error" role="alert">
                    {data.reason === 'NO_CLOUD_KEY' ? t.transcription.noCloudKey : t.transcription.notUsable}
                </p>
            )}

            <fieldset className="ai-tier">
                <legend>{t.transcription.destinationTitle}</legend>

                <label className="settings-form__check">
                    <input
                        type="radio"
                        name="transcription-destination"
                        checked={destination === 'remote'}
                        disabled={disabled || !machineCanTranscribe}
                        onChange={() => chooseDestination('remote')}
                    />
                    <span>
                        {t.transcription.destRemote}{' '}
                        <Badge tone="warning">{t.transcription.experimental}</Badge>
                        <small>
                            {machineCanTranscribe ? t.transcription.destRemoteHint : (
                                <>
                                    {/* Saying why it cannot be picked and stopping
                                        there leaves the reader to find the page
                                        that fixes it. A model is installed from
                                        the machine's own page. */}
                                    {data.remote.url ? t.transcription.destRemoteNoAsr : t.transcription.destRemoteHint}{' '}
                                    <Link to={`/guilds/${guildId}/remote`}>
                                        {t.transcription.configureRemote}
                                    </Link>
                                </>
                            )}
                        </small>
                    </span>
                </label>

                {/* A provider without a key is not a choice, it is a session
                    nobody transcribes — found out afterwards. */}
                {usableProviders.has('gemini') && (
                    <label className="settings-form__check">
                        <input
                            type="radio"
                            name="transcription-destination"
                            checked={destination === 'gemini'}
                            disabled={disabled}
                            onChange={() => chooseDestination('gemini')}
                        />
                        <span>
                            {t.transcription.destGemini}
                            <small>{t.transcription.destGeminiHint}</small>
                        </span>
                    </label>
                )}

                {usableProviders.has('openai') && (
                    <label className="settings-form__check">
                        <input
                            type="radio"
                            name="transcription-destination"
                            checked={destination === 'openai'}
                            disabled={disabled}
                            onChange={() => chooseDestination('openai')}
                        />
                        <span>
                            {t.transcription.destOpenai}
                            <small>{t.transcription.destOpenaiHint}</small>
                        </span>
                    </label>
                )}
            </fieldset>

            {/* The machine itself is configured on its own page: here a table
                only decides whether to send its audio there. */}
            {destination === 'remote' && (
                <>
                    {remoteModels.isError && !remoteModels.data && (
                        <ErrorState error={remoteModels.error} onRetry={() => remoteModels.refetch()} />
                    )}
                    <label>
                        <span>{t.transcription.model}</span>
                        <ModelSelect
                            value={remoteModel}
                            options={installedModels}
                            disabled={disabled}
                            // Read off the machine itself, so the list is the
                            // whole truth: a name typed here could only be one
                            // that is not installed.
                            allowCustom={false}
                            allowEmpty
                            emptyLabel={t.transcription.machineModelDefault}
                            onChange={setRemoteModel}
                            vramFreeMb={nodeVramFreeMb(machine.data)}
                        />
                        <NodeHardwareLine status={machine.data} />
                        {/* The machine being off is its normal state, not an
                            error: a choice made now still saves. */}
                        {remoteModels.data?.reason === 'UNREACHABLE' && (
                            <small>{t.transcription.pcOff}</small>
                        )}
                        {remoteModels.data?.reason === 'UNAUTHORIZED' && (
                            <small className="form-error">{t.transcription.pcUnauthorized}</small>
                        )}
                        {/* The one reason that used to render nothing, leaving an
                            empty select with no account of itself. */}
                        {remoteModels.data?.reason === 'NOT_CONFIGURED' && (
                            <small>{t.transcription.machineNotConfigured}</small>
                        )}
                    </label>
                    <p className="settings-hint">{t.transcription.freeOnOwnMachine}</p>
                    <p>
                        <Link to={`/guilds/${guildId}/remote`}>{t.transcription.configureRemote}</Link>
                    </p>
                </>
            )}

            {/* Only Gemini has a Batch API, so only Gemini gets asked this —
                and only where the question belongs. */}
            {destination === 'gemini' && !inWizard && (
                <fieldset className="ai-tier">
                    <legend>{t.transcription.geminiModeTitle}</legend>

                    <p className="settings-hint">{t.transcription.batchTierHint}</p>

                    <label className="settings-form__check">
                        <input
                            type="checkbox"
                            checked={batchPaidConfirmed}
                            disabled={disabled}
                            onChange={(event) => {
                                setBatchPaidConfirmed(event.target.checked);
                                if (!event.target.checked) setGeminiMode('cloud');
                            }}
                        />
                        <span>{t.transcription.batchPaidConfirm}</span>
                    </label>

                    <label className="settings-form__check">
                        <input
                            type="radio"
                            name="gemini-mode"
                            checked={geminiMode === 'cloud'}
                            disabled={disabled}
                            onChange={() => setGeminiMode('cloud')}
                        />
                        <span>
                            {t.transcription.engineCloud}
                            <small>{t.transcription.engineCloudHint}</small>
                        </span>
                    </label>

                    <label className="settings-form__check">
                        <input
                            type="radio"
                            name="gemini-mode"
                            checked={geminiMode === 'batch'}
                            disabled={disabled || !batchPaidConfirmed}
                            onChange={() => setGeminiMode('batch')}
                        />
                        <span>
                            {t.transcription.engineBatch}
                            <small>{t.transcription.engineBatchHint}</small>
                        </span>
                    </label>
                </fieldset>
            )}

            {destination === 'gemini' && geminiMode === 'batch' && (
                geminiModels.isError && !geminiModels.data ? (
                    <ErrorState error={geminiModels.error} onRetry={() => geminiModels.refetch()} />
                ) : <label>
                    <span>{t.transcription.batchModel}</span>
                    <ModelSelect
                        value={batchModel}
                        options={geminiOptions}
                        disabled={disabled}
                        onChange={setBatchModel}
                    />
                    <small>{t.transcription.batchModelHint}</small>
                </label>
            )}

            {((destination === 'gemini' && geminiMode === 'cloud') || destination === 'openai') && (
                <>
                    {destination === 'gemini' && geminiModels.isError && !geminiModels.data && (
                        <ErrorState error={geminiModels.error} onRetry={() => geminiModels.refetch()} />
                    )}
                    {destination === 'openai' && openaiModels.isError && !openaiModels.data && (
                        <ErrorState error={openaiModels.error} onRetry={() => openaiModels.refetch()} />
                    )}
                    <label>
                        <span>{t.transcription.cloudModel}</span>
                        <ModelSelect
                            value={cloudModel}
                            options={cloudOptions}
                            disabled={disabled}
                            onChange={setCloudModel}
                        />
                        <small>{t.transcription.cloudModelHint}</small>
                    </label>

                    <label>
                        <span>{t.transcription.cloudConcurrency}</span>
                        <input
                            type="number"
                            min={1}
                            max={10}
                            value={cloudConcurrency}
                            disabled={disabled}
                            onChange={(event) => {
                                const parsed = Number.parseInt(event.target.value, 10);
                                setCloudConcurrency(Number.isFinite(parsed) ? Math.min(10, Math.max(1, parsed)) : 1);
                            }}
                        />
                        <small>{t.transcription.cloudConcurrencyHint}</small>
                    </label>

                    {/* The price is shown before choosing, not after the fact. */}
                    {perMinute === null ? (
                        <p className="settings-hint">{t.transcription.priceUnknown}</p>
                    ) : (
                        <p className="settings-hint">
                            {t.transcription.pricePerMinute(perMinute.toFixed(4))}
                            {' '}
                            {t.transcription.sessionEstimate(
                                String(TYPICAL_SESSION_HOURS),
                                (perMinute * 60 * TYPICAL_SESSION_HOURS).toFixed(2),
                            )}
                            {destination === 'gemini' && <> {t.transcription.geminiFreePriceHint}</>}
                        </p>
                    )}
                </>
            )}

            <FormFeedback error={actions.error} saved={saved} savedLabel={t.transcription.saved} />

            <button type="button" disabled={disabled} onClick={save}>{t.transcription.save}</button>
        </section>
    );
}
