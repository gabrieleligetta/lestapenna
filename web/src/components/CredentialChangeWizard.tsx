import { useState } from 'react';
import { useGuildAiSettingsActions } from '../api/hooks';
import type { AiCredentialStatus, AiProvider } from '../api/types';
import { useT } from '../i18n';
import { Stepper } from './Stepper';
import { WizardNav } from './WizardNav';
import { FormFeedback } from './FormFeedback';
import { providerName } from './aiLabels';

/**
 * Replacing a key that works, without a moment where the table has none.
 *
 * The inline field next to a stored key could not say any of this: pressing it
 * spent money on a probe, waited for whatever the table had running, and
 * swapped the credential under it — three things a password box does not look
 * like it does. Here each of them is a step, and the last one is a recap that
 * names what is about to happen before the only press that acts.
 *
 * The pasted key lives in this component, above the steps, so going back to
 * read the recap and forward again does not empty the field.
 */
export function CredentialChangeWizard({
    guildId, credentials, onClose,
}: {
    guildId: string;
    /** Only the ones already configured: a first key needs no managed change. */
    credentials: AiCredentialStatus[];
    onClose: () => void;
}) {
    const t = useT();
    const actions = useGuildAiSettingsActions(guildId);
    const configured = credentials.filter((credential) => credential.configured);

    const [step, setStep] = useState(0);
    const [provider, setProvider] = useState<AiProvider | ''>(
        configured.length === 1 ? configured[0].provider : '',
    );
    const [key, setKey] = useState('');

    const steps = [t.changeWizard.stepProvider, t.changeWizard.stepKey, t.changeWizard.stepConfirm];
    const chosen = configured.find((credential) => credential.provider === provider);

    const missing = provider === '' ? t.changeWizard.needProvider
        : key.trim() === '' ? t.changeWizard.needKey
            : null;

    async function start() {
        if (provider === '') return;
        const change = await actions.rotateKey(provider, key.trim());
        setKey(''); // the value is not kept in the page longer than needed
        // A rejected candidate leaves the working key in place and says why in
        // the feedback above; anything else is the maintenance panel's job now.
        if (change && change.state !== 'failed') onClose();
    }

    return (
        <section className="settings-section" aria-label={t.changeWizard.keyTitle}>
            <h2>{t.changeWizard.keyTitle}</h2>
            <Stepper steps={steps} current={step} label={t.changeWizard.keyTitle} />

            <form className="settings-form" onSubmit={(event) => event.preventDefault()}>
                {step === 0 && (
                    <>
                        <p className="settings-hint">{t.changeWizard.providerIntro}</p>
                        <label>
                            <span>{t.changeWizard.stepProvider}</span>
                            <select
                                value={provider}
                                disabled={actions.busy}
                                onChange={(event) => setProvider(event.target.value as AiProvider)}
                            >
                                <option value="">—</option>
                                {configured.map((credential) => (
                                    <option key={credential.provider} value={credential.provider}>
                                        {providerName(t, credential.provider)}
                                    </option>
                                ))}
                            </select>
                            {chosen?.hint && <small>{t.aiSettings.keyConfigured(chosen.hint)}</small>}
                        </label>
                    </>
                )}

                {step === 1 && (
                    <>
                        <p className="settings-hint">{t.changeWizard.keyPasteIntro}</p>
                        <label>
                            <span>{t.changeWizard.stepKey}</span>
                            <input
                                type="password"
                                value={key}
                                autoComplete="off"
                                placeholder={t.aiSettings.keyPlaceholder}
                                disabled={actions.busy}
                                onChange={(event) => setKey(event.target.value)}
                            />
                        </label>
                    </>
                )}

                {step === 2 && (
                    <>
                        <p className="settings-hint">
                            {t.changeWizard.keyReview(providerName(t, provider as AiProvider))}
                        </p>
                        <p className="settings-hint settings-hint--warn">{t.aiSettings.rotationProbeWarning}</p>
                        <p className="settings-hint">{t.changeWizard.keyDrain}</p>
                        <p className="settings-hint">{t.changeWizard.keyRetained}</p>
                    </>
                )}
            </form>

            <FormFeedback error={actions.error} />

            <WizardNav
                step={step}
                total={steps.length}
                busy={actions.busy}
                canNext={step === 0 ? provider !== '' : key.trim() !== ''}
                canAct={missing === null}
                blocked={missing}
                actionLabel={t.changeWizard.startKey}
                onBack={() => setStep((value) => value - 1)}
                onNext={() => setStep((value) => value + 1)}
                onAct={start}
                onCancel={onClose}
            />
        </section>
    );
}
