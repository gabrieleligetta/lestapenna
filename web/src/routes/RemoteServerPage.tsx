import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import {
    useGuild,
    useTranscriptionActions,
    useTranscriptionSettings,
    useWakeMethods,
} from '../api/hooks';
import type { WakeMethod } from '../api/types';
import { useT } from '../i18n';
import { Badge } from '../components/Badge';
import { FormFeedback } from '../components/FormFeedback';
import { ErrorState, Loading } from '../components/StateViews';
import { InfoTooltip } from '../components/InfoTooltip';
import { RemotePcPanel } from '../components/RemotePcPanel';
import { WakeFieldInput } from '../components/WakeFieldInput';

/**
 * The table's own machine: one page for one computer.
 *
 * All of this used to live inside the transcription section, behind
 * `engine === 'remote'` — so the moment a table sent its audio to the cloud or
 * to a batch, the address, the tokens and the wake settings disappeared from
 * the web entirely, as if the machine had stopped existing because it had
 * stopped transcribing. It had not: the same computer still answers for Ollama,
 * from the very address that had become invisible.
 *
 * So the machine is configured here, always, and transcription is left to
 * decide only whether it wants to *use* it.
 */
export function RemoteServerPage() {
    const { guildId = '' } = useParams();
    const t = useT();
    const { data: guild } = useGuild(guildId);
    const settings = useTranscriptionSettings(guildId);
    const methods = useWakeMethods(guildId);
    const actions = useTranscriptionActions(guildId);

    const [url, setUrl] = useState('');
    const [mac, setMac] = useState('');
    const [wakeMethodId, setWakeMethodId] = useState('udp');
    const [wakeOptions, setWakeOptions] = useState<Record<string, string>>({});
    const [shutdown, setShutdown] = useState(false);
    const [tokenDraft, setTokenDraft] = useState('');
    const [shutdownTokenDraft, setShutdownTokenDraft] = useState('');
    const [saved, setSaved] = useState(false);

    useEffect(() => {
        const data = settings.data;
        if (!data) return;
        setUrl(data.remote.url ?? '');
        setShutdown(data.remote.shutdown_enabled);
        setMac(data.remote.wake.mac_address ?? '');
        setWakeMethodId(data.remote.wake.method);
        // Values arrive typed as the method declared them; the inputs are text.
        setWakeOptions(Object.fromEntries(
            Object.entries(data.remote.wake.options).map(([key, value]) => [key, String(value ?? '')]),
        ));
    }, [settings.data]);

    if (settings.isLoading) return <Loading />;
    if (settings.isError && !settings.data) {
        return <ErrorState error={settings.error} onRetry={() => settings.refetch()} />;
    }
    if (!settings.data) return <ErrorState onRetry={() => settings.refetch()} />;
    const data = settings.data;
    const readOnly = guild?.canManage !== true;
    const disabled = readOnly || actions.busy;
    const method: WakeMethod | undefined = methods.data?.find((entry) => entry.id === wakeMethodId);

    async function save() {
        setSaved(false);
        const result = await actions.save({
            remote_url: url.trim() || null,
            shutdown_enabled: shutdown,
            wake: {
                mac_address: mac.trim() || null,
                method: wakeMethodId,
                options: wakeOptions,
            },
        });
        if (result) setSaved(true);
    }

    return (
        <div className="settings-page">
            <h1>
                {t.remoteServer.title}{' '}
                <Badge tone="warning">{t.transcription.experimental}</Badge>
            </h1>
            <p className="settings-hint">{t.remoteServer.intro}</p>
            <p>
                <a
                    href="https://github.com/gabrieleligetta/lestapenna/blob/main/docs/SELF-HOSTING.md"
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    {t.remoteServer.companionLink}
                </a>
            </p>

            <section className="settings-section">
                {/* The long version of "what this needs to work" goes where the
                    other settings pages put theirs: behind the ? beside the
                    heading, out of the reading flow until it is asked for. */}
                <div className="settings-heading-with-help">
                    <h2>{t.remoteServer.machineTitle}</h2>
                    <InfoTooltip label={t.aiSettings.explain(t.remoteServer.machineTitle)}>
                        {t.remoteServer.machineHelp}
                    </InfoTooltip>
                </div>

                <div className="settings-form">
                    <label>
                        <span>{t.transcription.machineUrl}</span>
                        <input
                            value={url}
                            disabled={disabled}
                            placeholder="http://100.x.y.z:3001"
                            onChange={(event) => setUrl(event.target.value)}
                        />
                        <small>{t.transcription.machineUrlHint}</small>
                    </label>

                    <label>
                        {/* Whether a token is stored belongs next to its name,
                            not on a line of its own underneath: the question is
                            "is this one set", and it is asked while reading the
                            title. */}
                        <span>
                            {t.transcription.authToken}
                            {data.remote.auth_token_configured && (
                                <em className="field-saved">{t.transcription.authTokenConfigured}</em>
                            )}
                        </span>
                        <div className="ai-credential__row">
                            <input
                                type="password"
                                value={tokenDraft}
                                autoComplete="off"
                                disabled={disabled}
                                onChange={(event) => setTokenDraft(event.target.value)}
                            />
                            <button
                                type="button"
                                disabled={disabled || tokenDraft.trim() === ''}
                                onClick={async () => {
                                    await actions.saveAuthToken(tokenDraft.trim());
                                    setTokenDraft('');
                                }}
                            >
                                {t.aiSettings.saveKey}
                            </button>
                        </div>
                        <small>{t.transcription.authTokenHint}</small>
                    </label>

                </div>
            </section>

            {/* The state of the machine, and the two buttons that change it. */}
            <RemotePcPanel
                guildId={guildId}
                enabled={url.trim() !== ''}
                disabled={disabled}
                shutdownEnabled={shutdown}
                shutdownTokenConfigured={data.remote.shutdown_token_configured}
                canWake={mac.trim() !== ''}
                // Only when it is not what is stored, and only for someone who
                // could store it: the API refuses an unsaved address to anyone
                // else, and asking anyway would turn this panel into a 403.
                candidateUrl={!readOnly && url.trim() !== (data.remote.url ?? '') ? url.trim() : undefined}
            />

            {/* Both of these are answered once and then never again, so they
                are closed by default — the same treatment the AI page gives its
                cost and pricing panels. */}
            {/* This panel was removed on purpose once, because the only method
                that worked from outside the table's LAN asked for the router's
                admin password — too much to want next to an address field. The
                condition written here for its return was «a way to ask that is
                not this one», and `udp` is it: a magic packet needs a MAC and a
                host to relay it, and no credentials at all. */}
            <details className="settings-details">
                <summary>{t.transcription.wakeTitle}</summary>
                <section className="settings-section">
                    <p className="settings-hint">{t.transcription.wakeIntro}</p>
                    <div className="settings-form">
                        <label>
                            <span>{t.transcription.macAddress}</span>
                            <input
                                value={mac}
                                disabled={disabled}
                                placeholder="AA:BB:CC:DD:EE:FF"
                                onChange={(event) => setMac(event.target.value)}
                            />
                            <small>{t.transcription.macAddressHint}</small>
                        </label>

                        <label>
                            <span>{t.transcription.wakeMethod}</span>
                            <select
                                value={wakeMethodId}
                                disabled={disabled}
                                onChange={(event) => {
                                    // The options belong to the method that declared
                                    // them: keeping them across a change would send
                                    // one method's fields to another.
                                    setWakeMethodId(event.target.value);
                                    setWakeOptions({});
                                }}
                            >
                                {(methods.data ?? []).map((entry) => (
                                    <option key={entry.id} value={entry.id}>{entry.label}</option>
                                ))}
                            </select>
                            {method && <small>{method.description}</small>}
                        </label>

                        {(method?.fields ?? []).map((field) => (
                            <WakeFieldInput
                                key={field.name}
                                field={field}
                                method={wakeMethodId}
                                value={wakeOptions[field.name] ?? ''}
                                configured={data.remote.wake.configured_secrets.includes(field.name)}
                                disabled={disabled}
                                onChange={(value) => setWakeOptions((prev) => ({ ...prev, [field.name]: value }))}
                                onSaveSecret={(value) => actions.saveWakeSecret(wakeMethodId, field.name, value)}
                            />
                        ))}
                    </div>
                </section>
            </details>

            <details className="settings-details">
                <summary>{t.remoteServer.shutdownTitle}</summary>
                <section className="settings-section">
                    <div className="settings-form">
                        <label className="settings-form__check">
                            <input
                                type="checkbox"
                                checked={shutdown}
                                disabled={disabled}
                                onChange={(event) => setShutdown(event.target.checked)}
                            />
                            <span>
                                {t.transcription.shutdown}
                                <small>{t.transcription.shutdownHint}</small>
                            </span>
                        </label>

                        <label>
                            <span>
                                {t.remotePc.shutdownToken}
                                {data.remote.shutdown_token_configured && (
                                    <em className="field-saved">{t.transcription.authTokenConfigured}</em>
                                )}
                            </span>
                            <div className="ai-credential__row">
                                <input
                                    type="password"
                                    value={shutdownTokenDraft}
                                    autoComplete="off"
                                    disabled={disabled}
                                    onChange={(event) => setShutdownTokenDraft(event.target.value)}
                                />
                                <button
                                    type="button"
                                    disabled={disabled || shutdownTokenDraft.trim() === ''}
                                    onClick={async () => {
                                        await actions.saveShutdownToken(shutdownTokenDraft.trim());
                                        setShutdownTokenDraft('');
                                    }}
                                >
                                    {t.aiSettings.saveKey}
                                </button>
                            </div>
                            <small>{t.remotePc.shutdownTokenHint}</small>
                        </label>
                    </div>
                </section>
            </details>

            <FormFeedback error={actions.error} saved={saved} savedLabel={t.remoteServer.saved} />
            <button type="button" disabled={disabled} onClick={save}>{t.remoteServer.save}</button>
        </div>
    );
}
