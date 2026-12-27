import { useT } from '../i18n';

/**
 * The bar at the foot of a wizard: back, forward, and the one press that acts.
 *
 * The final step's button is deliberately not «next»: a wizard whose last step
 * looks like every other one gets pressed by somebody who thinks there is
 * another screen to check their answers on. `actionLabel` says what is about to
 * happen, and `canAct` keeps it unpressable while a required field is empty —
 * with `blocked` naming which one, because a grey button that explains nothing
 * is the failure this app has already fixed once.
 */
export function WizardNav({
    step, total, canNext, canAct, busy, actionLabel, blocked, onBack, onNext, onAct, onCancel,
}: {
    step: number;
    total: number;
    canNext?: boolean;
    canAct?: boolean;
    busy?: boolean;
    actionLabel: string;
    /** What is still missing, shown beside a disabled action. */
    blocked?: string | null;
    onBack: () => void;
    onNext: () => void;
    onAct: () => void;
    onCancel: () => void;
}) {
    const t = useT();
    const last = step === total - 1;

    return (
        <>
            {last && blocked && <p className="settings-hint" role="status">{blocked}</p>}
            <div className="ai-credential__row">
                <button type="button" disabled={busy} onClick={onCancel}>{t.changeWizard.cancel}</button>
                <button type="button" disabled={step === 0 || busy} onClick={onBack}>{t.setup.back}</button>
                {last ? (
                    <button
                        type="button"
                        className="primary"
                        disabled={busy || canAct === false}
                        onClick={onAct}
                    >
                        {actionLabel}
                    </button>
                ) : (
                    <button
                        type="button"
                        className="primary"
                        disabled={busy || canNext === false}
                        onClick={onNext}
                    >
                        {t.setup.next}
                    </button>
                )}
            </div>
        </>
    );
}
