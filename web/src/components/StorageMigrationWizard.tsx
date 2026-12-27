import { useState } from 'react';
import { useStorageActions, useStorageProfiles, useStorageProviders, useStorageSettings, useStorageUsage } from '../api/hooks';
import { useT } from '../i18n';
import { Stepper } from './Stepper';
import { WizardNav } from './WizardNav';
import { FormFeedback } from './FormFeedback';
import { Loading } from './StateViews';
import { StorageLocationFields, type StorageLocationDraft } from './StorageLocationFields';
import { formatSize } from './aiLabels';
import { storageErrorMessage } from '../api/storageErrors';

/**
 * Moving the table's archive somewhere else, one question at a time.
 *
 * It is a wizard rather than a second use of the settings form because the two
 * describe different things that happen to have the same fields: the form is
 * *where the archive is*, and this is *where it should be instead*. Typing the
 * new bucket into the old one's form was the shape this had first, and the
 * result was that nobody could tell which of the two they were looking at —
 * including the person who wrote it.
 *
 * The draft lives here, above the steps, so going back to correct the bucket
 * does not lose the key already pasted: each step is a render, not a form of
 * its own. Nothing is sent until the last press, and the server refuses to
 * touch the archive in use until the copy is complete and verified.
 */
export function StorageMigrationWizard({ guildId, onClose }: { guildId: string; onClose: () => void }) {
    const t = useT();
    const stored = useStorageSettings(guildId);
    const providers = useStorageProviders(guildId);
    const usage = useStorageUsage(guildId, true);
    const profiles = useStorageProfiles(guildId);
    const actions = useStorageActions(guildId);

    const [step, setStep] = useState(0);
    const [destination, setDestination] = useState<StorageLocationDraft>({
        providerId: '', fields: {}, bucket: '', accessKeyId: '',
    });
    const [secret, setSecret] = useState('');
    const [mode, setMode] = useState<'copy' | 'keep_readonly' | 'detach' | null>(null);

    const steps = [
        t.changeWizard.stepDestination,
        t.changeWizard.stepKey,
        t.changeWizard.stepConfirm,
    ];

    // The provider list is the first question: an empty select is a wizard that
    // looks broken on the step that decides everything after it.
    if (providers.isLoading || stored.isLoading) return <Loading />;

    const current = stored.data;
    const currentProfile = profiles.data?.find(profile => profile.status === 'active');
    const chosen = providers.data?.find((provider) => provider.id === destination.providerId);
    /**
     * Same store, same bucket, same public key: only the secret is new.
     *
     * Worth saying out loud on the recap, because the server then has nothing to
     * copy — it verifies the new credential and swaps it — and «your files will
     * be copied» would be a promise about work that is not going to happen.
     */
    const sameLocation = current !== undefined
        && destination.providerId === (current.provider ?? '')
        && destination.bucket.trim() === (current.bucket ?? '')
        && destination.accessKeyId.trim() === (current.access_key_id ?? '')
        && JSON.stringify(destination.fields) === JSON.stringify(current.endpoint_fields ?? {});

    const missing = destination.providerId === '' ? t.storage.stillNeeded.provider
        : destination.bucket.trim() === '' ? t.storage.stillNeeded.bucket
            : destination.accessKeyId.trim() === '' ? t.storage.stillNeeded.accessKey
                : secret.trim() === '' ? t.changeWizard.needSecret
                    : !sameLocation && mode === null ? t.changeWizard.needStorageMode
                    : null;

    async function start() {
        const change = await actions.migrate({
            provider: destination.providerId,
            endpoint_fields: destination.fields,
            bucket: destination.bucket.trim(),
            access_key_id: destination.accessKeyId.trim(),
            secret_access_key: secret.trim(),
            mode: sameLocation ? 'copy' : mode!,
        });
        setSecret(''); // not kept in the page longer than the request needs it
        // A candidate the provider refused leaves the archive in use untouched
        // and says so where it happened; anything else is now the panel's job.
        if (change && change.state !== 'failed') onClose();
    }

    return (
        <section className="settings-section" aria-label={t.changeWizard.storageTitle}>
            <h2>{t.changeWizard.storageTitle}</h2>
            <Stepper steps={steps} current={step} label={t.changeWizard.storageTitle} />

            <form className="settings-form" onSubmit={(event) => event.preventDefault()}>
                {step === 0 && (
                    <>
                        <p className="settings-hint">{t.changeWizard.destinationIntro}</p>
                        <StorageLocationFields
                            providers={providers.data ?? []}
                            value={destination}
                            onChange={setDestination}
                            disabled={actions.busy}
                            show={{ location: true, accessKey: true }}
                        />
                    </>
                )}

                {step === 1 && (
                    <>
                        <p className="settings-hint">{t.changeWizard.keyIntro}</p>
                        <label>
                            <span>{t.storage.secretLabel}</span>
                            <input
                                type="password"
                                value={secret}
                                autoComplete="off"
                                placeholder={t.storage.secretPlaceholder}
                                disabled={actions.busy}
                                onChange={(event) => setSecret(event.target.value)}
                            />
                            <small>{chosen?.credential_hint.secret}</small>
                        </label>
                    </>
                )}

                {step === 2 && (
                    <>
                        <p className="settings-hint">
                            {t.changeWizard.fromTo(
                                `${current?.bucket ?? '—'}`,
                                `${destination.bucket.trim()}`,
                            )}
                        </p>
                        {sameLocation ? (
                            <p className="settings-hint">{t.changeWizard.sameLocation}</p>
                        ) : (
                            <>
                                <fieldset className="ai-tier">
                                    <legend>{t.changeWizard.storageModeTitle}</legend>
                                    {(['copy', 'keep_readonly', 'detach'] as const).map(value => (
                                        <label className="settings-form__check" key={value}>
                                            <input
                                                type="radio"
                                                name="storage-mode"
                                                checked={mode === value}
                                                onChange={() => setMode(value)}
                                            />
                                            <span>
                                                <strong>{t.changeWizard.storageModes[value].label}</strong>
                                                <small>{t.changeWizard.storageModes[value].description}</small>
                                            </span>
                                        </label>
                                    ))}
                                </fieldset>
                                <p className="settings-hint">
                                    {currentProfile?.inventory?.state === 'completed'
                                        ? t.changeWizard.copyPlan(
                                            formatSize(currentProfile.inventory.owned_bytes / (1024 * 1024)),
                                            currentProfile.inventory.owned_objects,
                                        )
                                        : usage.data && !usage.data.error
                                        ? t.changeWizard.copyPlan(
                                            formatSize(usage.data.bytes / (1024 * 1024)),
                                            usage.data.objects,
                                        )
                                        : t.changeWizard.copyPlanUnknown}
                                </p>
                                {mode === 'keep_readonly' && <p className="settings-hint">{t.changeWizard.sourceKept}</p>}
                                {mode === 'detach' && currentProfile?.inventory && (
                                    <p className="settings-hint settings-hint--warn">
                                        {t.changeWizard.detachWarning(
                                            currentProfile.inventory.exclusive_objects,
                                            currentProfile.inventory.conflicts,
                                        )}
                                    </p>
                                )}
                                {mode === 'copy' && <p className="settings-hint settings-hint--warn">{t.changeWizard.emptyBucket}</p>}
                            </>
                        )}
                    </>
                )}
            </form>

            {/* The server's refusal in the reader's language: an endpoint on a
                private range or without https is the likeliest thing to happen
                here, and «400» would tell nobody what to change. */}
            <FormFeedback error={storageErrorMessage(
                actions.failure, t,
                (name) => chosen?.fields.find((field) => field.name === name)?.label ?? name,
            )} />

            <WizardNav
                step={step}
                total={steps.length}
                busy={actions.busy}
                canAct={missing === null}
                blocked={missing}
                actionLabel={sameLocation ? t.changeWizard.startRotation : t.changeWizard.startChange}
                onBack={() => setStep((value) => value - 1)}
                onNext={() => setStep((value) => value + 1)}
                onAct={start}
                onCancel={onClose}
            />
        </section>
    );
}
