import { useEffect, useMemo, useRef, useState } from 'react';
import {
    useStorageActions,
    useStorageProviders,
    useStorageSettings,
    useStorageUsage,
} from '../api/hooks';
import type { ArchiveBacklog, SecretVerifyStatus, StorageProvider, StorageTestResult } from '../api/types';
import { useLocale, useT } from '../i18n';
import { ConfirmModal } from '../components/ConfirmModal';
import { Modal } from '../components/Modal';
import { ErrorState, Loading } from '../components/StateViews';
import { FormFeedback } from '../components/FormFeedback';
import { formatSize } from '../components/aiLabels';
import { storageErrorMessage } from '../api/storageErrors';
import { StorageLocationFields } from '../components/StorageLocationFields';
import { StorageMigrationWizard } from '../components/StorageMigrationWizard';
import { StoragePreviousBuckets } from '../components/StoragePreviousBuckets';

/** Long enough to stop typing, short enough that leaving the page keeps the work. */
const AUTOSAVE_DELAY_MS = 800;

/**
 * The table's own object store.
 *
 * Two things here are not the usual settings form. The endpoint is **not** a
 * text field: the provider is picked from a list and the server builds the
 * address from one or two values, which is what keeps a URL a stranger types
 * from becoming a request our server signs. And the cleanup switch asks before
 * it moves in either direction — turning it on authorises this software to
 * delete from an account that is not ours, turning it off hands the retention
 * of other people's voices back to the table. Neither is a preference, so
 * neither flips silently.
 *
 * `step` is what the setup wizard walks through: the same form, one part of it
 * at a time, rather than a second copy of it. Without it — the settings page —
 * every part is on screen at once, which is what somebody coming back to change
 * one number wants.
 */
export function StorageSettings({
    guildId, readOnly, step,
}: {
    guildId: string;
    readOnly: boolean;
    /** 0 provider and bucket · 1 the keys · 2 the cleanup. All of it when absent. */
    step?: number;
}) {
    const t = useT();
    const { locale } = useLocale();
    const settings = useStorageSettings(guildId);
    const providers = useStorageProviders(guildId);
    const actions = useStorageActions(guildId);
    const usage = useStorageUsage(guildId, settings.data?.usable === true);

    const [providerId, setProviderId] = useState('');
    const [fields, setFields] = useState<Record<string, string>>({});
    const [bucket, setBucket] = useState('');
    const [accessKeyId, setAccessKeyId] = useState('');
    const [secretDraft, setSecretDraft] = useState('');
    const [janitorEnabled, setJanitorEnabled] = useState(true);
    const [quotaGb, setQuotaGb] = useState('');
    const [retentionDays, setRetentionDays] = useState('');
    const [pendingJanitor, setPendingJanitor] = useState<boolean | null>(null);
    const [removingSecret, setRemovingSecret] = useState(false);
    const [migrating, setMigrating] = useState(false);
    const [testResult, setTestResult] = useState<StorageTestResult | null>(null);

    const stored = settings.data;
    const managedChange = stored?.managed_change_required ?? stored?.secret_configured ?? false;

    /**
     * Fill the form from the server once, and never again while somebody types.
     *
     * `stored` is a React Query object whose identity changes on every refetch —
     * a window regaining focus is enough. Re-running this on every one of those
     * overwrote whatever was half-typed with the stored (often empty) values,
     * which reads as «the form loses what I write».
     */
    const hydrated = useRef(false);
    const hydratedProfile = useRef<string | undefined>(undefined);
    const profileRevision = stored && JSON.stringify([guildId, stored.active_profile_id, stored.secret_configured]);
    useEffect(() => {
        if (!stored || (hydrated.current && hydratedProfile.current === profileRevision)) return;
        hydrated.current = true;
        hydratedProfile.current = profileRevision;
        setSecretDraft('');
        setTestResult(null);
        setProviderId(stored.provider ?? '');
        setFields(stored.endpoint_fields ?? {});
        setBucket(stored.bucket ?? '');
        setAccessKeyId(stored.access_key_id ?? '');
        setJanitorEnabled(stored.janitor.enabled);
        setQuotaGb(stored.janitor.quota_gb === null ? '' : String(stored.janitor.quota_gb));
        setRetentionDays(
            stored.janitor.raw_audio_retention_days === null
                ? ''
                : String(stored.janitor.raw_audio_retention_days),
        );
    }, [stored, profileRevision]);

    /** Exactly what one PUT carries, so «is this already stored» is one comparison. */
    const draft = useMemo(() => ({
        provider: providerId,
        endpoint_fields: fields,
        bucket: bucket.trim(),
        access_key_id: accessKeyId.trim(),
        janitor: {
            enabled: janitorEnabled,
            quota_gb: quotaGb.trim() === '' ? null : Number(quotaGb),
            raw_audio_retention_days: retentionDays.trim() === '' ? null : Number(retentionDays),
        },
    }), [providerId, fields, bucket, accessKeyId, janitorEnabled, quotaGb, retentionDays]);

    // `stored` is absent until the query lands, and these are hooks: they have to
    // run on every render, including that first one, or React counts a different
    // number of hooks between renders and the page goes blank.
    const savedShape = JSON.stringify({
        provider: stored?.provider ?? '',
        endpoint_fields: stored?.endpoint_fields ?? {},
        bucket: stored?.bucket ?? '',
        access_key_id: stored?.access_key_id ?? '',
        janitor: {
            enabled: stored?.janitor.enabled ?? true,
            quota_gb: stored?.janitor.quota_gb ?? null,
            raw_audio_retention_days: stored?.janitor.raw_audio_retention_days ?? null,
        },
    });
    const changed = JSON.stringify(draft) !== savedShape;
    const locationChanged = providerId !== (stored?.provider ?? '')
        || bucket.trim() !== (stored?.bucket ?? '')
        || accessKeyId.trim() !== (stored?.access_key_id ?? '')
        || JSON.stringify(fields) !== JSON.stringify(stored?.endpoint_fields ?? {});

    /**
     * Saves itself, once there is something the server would accept.
     *
     * There used to be a Save button, and on the wizard's first step it could
     * never work: the server stores a storage config whole or not at all, and the
     * access key it needs is asked for on the *second* step. So the natural path —
     * fill in this page, press Save — met a permanently grey button with no
     * explanation, and the honest conclusion was that the thing was broken.
     *
     * A button that cannot be pressed until you have been somewhere else is not a
     * button, so there is no button. What can be saved is saved, and what is
     * missing is named below.
     *
     * Debounced because this fires per keystroke and each save is a round trip;
     * skipped when nothing changed, so hydration and refetches do not write back
     * what they just read.
     */
    useEffect(() => {
        // No `completeSet`: a half-filled configuration is stored now, exactly as
        // the key wizard stores each key as it is pasted. The server keeps the
        // draft and simply does not count the table as able to record until the
        // whole of it is there — which is what the line below says out loud.
        if (!stored || readOnly || providerId === '' || !changed
            || (managedChange && locationChanged)) return;
        const timer = setTimeout(() => {
            setTestResult(null);
            void actions.save(draft);
        }, AUTOSAVE_DELAY_MS);
        return () => clearTimeout(timer);
        // `actions` is rebuilt each render; depending on it would restart the
        // timer forever and nothing would ever be saved.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [draft, providerId, changed, readOnly, stored]);

    if (settings.isLoading || providers.isLoading) return <Loading />;
    if (settings.error || !stored) return <ErrorState error={settings.error} />;

    // The wizard replaces this section rather than sitting under it: the form
    // says where the archive *is*, and reading both at once is what made the
    // change unfindable in the first place.
    if (migrating) return <StorageMigrationWizard guildId={guildId} onClose={() => setMigrating(false)} />;

    const chosen: StorageProvider | undefined = providers.data?.find((p) => p.id === providerId);
    /**
     * This provider's words in the reader's language.
     *
     * The registry is server-side so that a contributor adds a store without
     * touching the UI, which also means its prose arrives in English. What the
     * site has translated wins; anything it has not — a provider added after
     * this file — still shows the English the server sent rather than nothing.
     */
    const copy = chosen ? t.storage.providers[chosen.id] : undefined;
    const fieldCopy = (name: string) => copy?.fields?.[name];
    /** The server's refusal, said here rather than repeated in English. */
    const failureMessage = storageErrorMessage(
        actions.failure,
        t,
        (name) => fieldCopy(name)?.label
            ?? chosen?.fields.find((field) => field.name === name)?.label
            ?? name,
    );
    const disabled = readOnly || actions.busy;
    /**
     * The one piece still missing, by name.
     *
     * «Incomplete» was the whole message before, and it was shown only on the step
     * that happened to hold the last field — so on the first step there was
     * nothing at all, just a Save that would not press. Naming the field, and the
     * step it lives on, is the difference between a form that is waiting and a
     * form that looks broken.
     */
    const missing: 'provider' | 'bucket' | 'accessKey' | null =
        providerId === '' ? 'provider'
            : bucket.trim() === '' ? 'bucket'
                : accessKeyId.trim() === '' ? 'accessKey'
                    : null;
    const status: SecretVerifyStatus | null = testResult?.status ?? stored.verify_status;
    const shows = (part: number) => step === undefined || step === part;

    /** Picking a provider prefills the quota with what its free plan includes. */
    function chooseProvider(id: string) {
        setProviderId(id);
        setFields({});
        const free = providers.data?.find((p) => p.id === id)?.free_tier_gb;
        if (free && quotaGb.trim() === '') setQuotaGb(String(free));
    }


    return (
        <section className="settings-section" id="storage">
            {/* The wizard heads the page itself, and says the same thing there. */}
            {step === undefined && (
                <>
                    <h2>{t.storage.title}</h2>
                    <p className="settings-hint">{t.storage.intro}</p>
                </>
            )}

            {!stored.usable && shows(0) && (
                <p className="form-error" role="alert">{t.storage.notConfigured}</p>
            )}

            {/* `settings-form`, not bare: the layout rule is `> label`, so
                fields in an unclassed form are reached by nothing and sit
                inline. */}
            <form className="settings-form" onSubmit={(event) => event.preventDefault()}>
                {(shows(0) || shows(1)) && (
                    <StorageLocationFields
                        providers={providers.data ?? []}
                        value={{
                            providerId, fields, bucket, accessKeyId,
                        }}
                        // While an archive is in use its address is not a field:
                        // the bytes already on it would stay where they are and
                        // nothing would say so. Moving it is the wizard below.
                        disabled={disabled || managedChange}
                        show={{ location: shows(0), accessKey: shows(1) }}
                        endpointHint={stored.endpoint}
                        onChange={(next) => {
                            if (next.providerId !== providerId) chooseProvider(next.providerId);
                            else setFields(next.fields);
                            setBucket(next.bucket);
                            setAccessKeyId(next.accessKeyId);
                        }}
                    />
                )}

                {shows(2) && (
                    <JanitorFields
                        enabled={janitorEnabled}
                        quotaGb={quotaGb}
                        retentionDays={retentionDays}
                        decidedBy={stored.janitor.decided_by}
                        decidedAt={stored.janitor.decided_at}
                        locale={locale}
                        disabled={disabled}
                        onToggle={(next) => setPendingJanitor(next)}
                        onQuota={setQuotaGb}
                        onRetention={setRetentionDays}
                    />
                )}

                {/* The one thing on this page that is not saved by typing it.
                    Everything else is a value; this is a decision — who takes on
                    the retention of other people's voices — and it is recorded
                    against a person. So it is pressed, and until it is, the setup
                    page counts this wizard as unfinished. */}
                {shows(2) && !readOnly && (
                    <button
                        type="button"
                        className={stored.janitor.decided_at === null ? 'primary' : undefined}
                        disabled={disabled}
                        onClick={async () => {
                            setTestResult(null);
                            await actions.save({ ...draft, janitor: { ...draft.janitor, decided: true } });
                        }}
                    >
                        {t.storage.janitorDecide}
                    </button>
                )}

                {/* No Save button for the rest: see the autosave above for why one
                    could not work here. What is left to say is what is happening. */}
                {missing !== null && providerId !== '' && (
                    <p className="settings-hint" role="status">{t.storage.stillNeeded[missing]}</p>
                )}
                {missing === null && !readOnly && !(managedChange && locationChanged) && (
                    <p className="settings-hint" role="status">
                        {actions.busy || changed ? t.storage.saving : t.storage.savedAutomatically}
                    </p>
                )}

            </form>

            {/*
              * The secret half has its own write-only route, so it has its own
              * control: it is never part of the settings body, and nothing ever
              * sends it back. Same shape as a provider key one section up.
              */}
            {shows(1) && (
                <div className="ai-credential">
                    <div className="ai-credential__head">
                        <strong>{t.storage.secretLabel}</strong>
                        <span className={stored.secret_configured ? 'inline-feedback inline-feedback--success' : 'settings-hint'}>
                            {stored.secret_configured && stored.secret_hint
                                ? t.storage.secretConfigured(stored.secret_hint)
                                : t.storage.secretMissing}
                        </span>
                    </div>
    
                    {/* The provider's own name for it, and the warning that matters
                        most: most of them show this value once and never again. */}
                    {chosen && (
                        <p className="settings-hint">{copy?.secret ?? chosen.credential_hint.secret}</p>
                    )}
    
                    <div className="ai-credential__row">
                        {/* Only while there is nothing to lose. Once an archive
                            holds files, replacing this value is a managed change
                            — the box below — because a new credential for the
                            same bucket still has to be proved before the old one
                            stops being used. */}
                        {!managedChange && (
                            <>
                                <input
                                    type="password"
                                    value={secretDraft}
                                    autoComplete="off"
                                    placeholder={t.storage.secretPlaceholder}
                                    disabled={disabled}
                                    onChange={(event) => setSecretDraft(event.target.value)}
                                />
                                <button
                                    type="button"
                                    disabled={disabled || secretDraft.trim() === ''}
                                    onClick={async () => {
                                        setTestResult(null);
                                        const saved = await actions.saveSecret(secretDraft.trim());
                                        if (saved === null) return;
                                        setSecretDraft(''); // not kept in the page longer than needed
                                        // Tried at once, like the AI key: the alternative is finding out
                                        // it was wrong from a recording that has nowhere to go.
                                        if (missing === null) setTestResult(await actions.test());
                                    }}
                                >
                                    {t.storage.saveSecret}
                                </button>
                            </>
                        )}
                        {stored.secret_configured && (
                            <>
                                <button
                                    type="button"
                                    disabled={disabled}
                                    onClick={async () => setTestResult(await actions.test())}
                                >
                                    {t.storage.test}
                                </button>
                                <button
                                    type="button"
                                    className="danger-button"
                                    disabled={disabled}
                                    onClick={() => setRemovingSecret(true)}
                                >
                                    {t.storage.removeSecret}
                                </button>
                            </>
                        )}
                    </div>
    
                    {status && <TestLine status={status} detail={testResult?.detail ?? stored.verify_error} />}
                </div>
            )}

            {stored.usable && shows(2) && <UsageLine
                usage={usage.data}
                failed={usage.isError}
            />}

            {shows(2) && <BacklogLine backlog={stored.backlog} />}

            <FormFeedback error={failureMessage} />

            {/*
              * Moving the archive, as its own thing with its own words.
              *
              * It used to be the secret field with a different label on its
              * button, and that is the whole reason it could not be found: the
              * one control that copies a table's recordings to another company
              * looked exactly like the one that saves a password. Only on the
              * settings page — inside the setup wizard there is nothing yet to
              * move — and only for somebody who may act on it.
              */}
            {step === undefined && managedChange && !readOnly && (
                <div className="ai-credential">
                    <div className="ai-credential__head">
                        <strong>{t.changeWizard.storageTitle}</strong>
                    </div>
                    <p className="settings-hint">{t.changeWizard.storageBody}</p>
                    <div className="ai-credential__row">
                        <button type="button" className="primary" onClick={() => setMigrating(true)}>
                            {t.changeWizard.storageCta}
                        </button>
                    </div>
                </div>
            )}

            {/*
              * Only on the settings page: inside the setup wizard there is no
              * «before» yet, and the whole point of this list is what the
              * migration left behind.
              */}
            {step === undefined && <StoragePreviousBuckets guildId={guildId} readOnly={readOnly} />}

            {/*
              * A plain `Modal`, not `ConfirmModal`: that one states «this cannot
              * be undone», and a switch that can be flipped back tomorrow is not
              * that. What has to be said here is what the choice *means*, and
              * saying something false alongside it would spend the warning.
              */}
            <Modal
                open={pendingJanitor !== null}
                onClose={() => setPendingJanitor(null)}
                title={t.storage.janitorTitle}
            >
                <div className="confirm-modal">
                    <h2>{t.storage.janitorTitle}</h2>
                    <p>{pendingJanitor ? t.storage.janitorEnableConfirm : t.storage.janitorDisableConfirm}</p>
                    <div className="modal-actions">
                        <button type="button" onClick={() => setPendingJanitor(null)}>
                            {t.crud.cancel}
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                // Applied to the form, not sent: the commit is the
                                // Save button, and turning it on still needs the
                                // quota beside it.
                                setJanitorEnabled(pendingJanitor === true);
                                setPendingJanitor(null);
                            }}
                        >
                            {t.storage.janitorApply}
                        </button>
                    </div>
                </div>
            </Modal>

            <ConfirmModal
                open={removingSecret}
                title={t.storage.removeSecret}
                question={t.storage.removeSecretConfirm}
                busy={actions.busy}
                error={failureMessage}
                confirmLabel={t.storage.removeSecret}
                busyLabel={t.common.loading}
                onClose={() => setRemovingSecret(false)}
                onConfirm={async () => {
                    await actions.removeSecret();
                    setTestResult(null);
                    setRemovingSecret(false);
                }}
            />
        </section>
    );
}

/**
 * The cleanup switch and the two numbers that go with it.
 *
 * The quota only appears when the switch is on, because that is the only state
 * it means anything in — and asking for it there is what makes «yes, delete for
 * me» a considered answer rather than a checkbox somebody ticked past.
 */
function JanitorFields({
    enabled, quotaGb, retentionDays, decidedBy, decidedAt, locale, disabled,
    onToggle, onQuota, onRetention,
}: {
    enabled: boolean;
    quotaGb: string;
    retentionDays: string;
    decidedBy: string | null;
    decidedAt: number | null;
    locale: string;
    disabled: boolean;
    onToggle: (next: boolean) => void;
    onQuota: (value: string) => void;
    onRetention: (value: string) => void;
}) {
    const t = useT();

    return (
        <fieldset className="ai-tier">
            <legend>{t.storage.janitorTitle}</legend>
            <p className="settings-hint">{t.storage.janitorIntro}</p>

            <label className="settings-form__check">
                <input
                    type="checkbox"
                    checked={enabled}
                    disabled={disabled}
                    // Never flips on the click: both directions are confirmed.
                    onChange={(event) => onToggle(event.target.checked)}
                />
                <span>{enabled ? t.storage.janitorEnabled : t.storage.janitorDisabled}</span>
            </label>

            {!enabled && (
                <p className="settings-hint settings-hint--warn">{t.storage.janitorDisableConfirm}</p>
            )}

            {enabled && (
                <>
                    <label>
                        <span>{t.storage.quotaLabel}</span>
                        <input
                            type="number"
                            min={1}
                            value={quotaGb}
                            disabled={disabled}
                            onChange={(event) => onQuota(event.target.value)}
                        />
                        <small>{t.storage.quotaHelp}</small>
                    </label>

                    <label>
                        <span>{t.storage.retentionLabel}</span>
                        <input
                            type="number"
                            min={0}
                            value={retentionDays}
                            disabled={disabled}
                            onChange={(event) => onRetention(event.target.value)}
                        />
                        <small>{t.storage.retentionHelp} {t.storage.retentionForever}</small>
                    </label>
                </>
            )}

            <p className="settings-hint">{t.storage.janitorAlwaysRuns}</p>

            {decidedBy && decidedAt && (
                <p className="settings-hint">
                    {t.storage.decidedBy(decidedBy, new Date(decidedAt).toLocaleDateString(locale))}
                </p>
            )}
        </fieldset>
    );
}

function TestLine({ status, detail }: { status: SecretVerifyStatus; detail: string | null }) {
    const t = useT();
    const message: Record<SecretVerifyStatus, string> = {
        OK: t.storage.testOk,
        AUTH_FAILED: t.storage.testAuthFailed,
        BUCKET_INVALID: t.storage.testBucketInvalid,
        UNREACHABLE: t.storage.testUnreachable,
        UNDECRYPTABLE: t.storage.testUndecryptable,
        // A storage credential is never checked against a token budget; it is in
        // the union because the provider keys share it.
        QUOTA_EXHAUSTED: t.storage.testAuthFailed,
    };

    return (
        <p className={status === 'OK' ? 'inline-feedback inline-feedback--success' : 'form-error'} role="status">
            {message[status]}
            {status !== 'OK' && detail && <> <small>{detail}</small></>}
        </p>
    );
}

/**
 * How full the bucket is.
 *
 * Shown whether or not the cleanup is on — a table that switched it off has no
 * other way of noticing that its bucket is growing, and that is exactly the
 * table that needs to know.
 */
/**
 * What has been recorded and has not reached the bucket yet.
 *
 * The page had no such line, and the gap was widest exactly where nothing looked
 * wrong: a Backblaze daily cap opens no incident — correctly, nothing is broken
 * — so the degraded banner stays quiet, the connection test passes, and an
 * evening of audio sits on local disk waiting for a counter to turn over. The
 * table could hear it from the bot and not see it here.
 *
 * Silent when there is nothing waiting: a backlog of zero is not news, and a
 * line that is always on the page is a line nobody reads when it matters.
 */
function BacklogLine({ backlog }: { backlog: ArchiveBacklog | undefined }) {
    const t = useT();
    const { locale } = useLocale();
    if (!backlog || backlog.waiting === 0) return null;

    // Three different waits. One needs a person now, one ends on its own at a
    // time we can name, and the third is simply the queue moving.
    const blocked = backlog.blocked > 0;
    const capped = backlog.reason === 'daily_cap' && backlog.resumes_at !== null;

    return (
        <p className={blocked ? 'settings-hint settings-hint--warn' : 'settings-hint'} role="status">
            <strong>{t.storage.backlogTitle}</strong>{': '}
            {blocked
                ? t.storage.backlogBlocked(backlog.waiting)
                : capped
                    ? t.storage.backlogCapped(
                        backlog.waiting,
                        new Date(backlog.resumes_at!).toLocaleTimeString(locale, {
                            hour: '2-digit', minute: '2-digit',
                        }),
                    )
                    : t.storage.backlogWaiting(backlog.waiting)}
        </p>
    );
}

function UsageLine({
    usage, failed,
}: {
    usage: { bytes: number; objects: number; percent_used: number | null; error: string | null } | undefined;
    failed: boolean;
}) {
    const t = useT();
    if (failed || usage?.error) return <p className="settings-hint">{t.storage.usageUnknown}</p>;
    if (!usage) return null;

    const percent = usage.percent_used;

    return (
        <p className={percent !== null && percent >= 80 ? 'settings-hint settings-hint--warn' : 'settings-hint'}>
            <strong>{t.storage.usageTitle}</strong>{': '}
            {t.storage.usage(formatSize(usage.bytes / (1024 * 1024)), usage.objects)}
            {percent !== null && <> · {t.storage.usageOfQuota(percent.toFixed(0))}</>}
            {percent !== null && percent >= 80 && <> — {t.storage.usageNearQuota}</>}
        </p>
    );
}
