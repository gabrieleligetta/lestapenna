import type { ReactNode } from 'react';
import { useLocale, useT } from '../i18n';
import { formatAiMoneyRange } from './aiCostFormatting';
import { Modal } from './Modal';

export interface AiCostConfirmation {
    /** What the user is about to buy, already localised. */
    action: string;
    /** What it will be applied to, already localised. Omitted when there is nothing useful to say. */
    scope?: string;
    provider: string;
    model: string;
    /** Token forecast, when the action can produce one. */
    tokens?: { input_min: number; input_max: number; output_min: number; output_max: number } | null;
    /** False on a local provider: no money is spent, only time and hardware. */
    billable: boolean;
    /** Estimated spend on the user's own provider account; null when the model has no known price. */
    estimatedCostEur?: { min: number; max: number } | null;
    estimatedCostUsd?: { min: number; max: number } | null;
    /**
     * What the confirm button says while the work is being asked for.
     *
     * Optional, and the default is deliberately generic. This modal is shared by
     * five callers and its busy label used to read «Audit IA in corso…» for all
     * of them — a string from the quest audit, which is where the modal was born,
     * shown to somebody who had just pressed «Disegna la scena».
     */
    busyLabel?: string;
}

/**
 * Informed confirmation of a costly AI action.
 *
 * Under BYOK the cost is not a price we collect but the spend the action will
 * produce on the user's provider account: the modal therefore shows provider,
 * model and an estimate in real currency, and on a local model it declares €0
 * while still flagging the commitment of time and hardware.
 *
 * It is not the right pattern everywhere: in the chat with the Bardo the cost
 * sits in a fixed line above the composer, because a modal on every turn would
 * be dismissed blindly and would stop informing anyone.
 */
export function AiCostConfirmationModal({
    open,
    estimate,
    busy,
    context,
    onClose,
    onConfirm,
}: {
    open: boolean;
    estimate: AiCostConfirmation | null;
    busy: boolean;
    /** Facts the caller needs the user to verify before accepting the cost. */
    context?: ReactNode;
    onClose: () => void;
    onConfirm: () => void;
}) {
    const t = useT();
    const { locale } = useLocale();
    if (!estimate) return null;

    const tokenRange = estimate.tokens;
    const costLabel = !estimate.billable
        ? t.aiCost.localProviderCost
        : estimate.estimatedCostEur
            ? formatAiMoneyRange(estimate.estimatedCostEur, 'EUR', locale)
            : estimate.estimatedCostUsd
                ? formatAiMoneyRange(estimate.estimatedCostUsd, 'USD', locale)
                : t.aiCost.pricingUnavailable;

    return (
        <Modal
            open={open}
            onClose={() => !busy && onClose()}
            title={t.aiCost.modalTitle}
        >
            <div className="ai-cost-confirm">
                <header>
                    <span className="campaign-kicker">{t.aiCost.kicker}</span>
                    <h2>{t.aiCost.modalTitle}</h2>
                    <p>{t.aiCost.intro}</p>
                </header>

                {context && <div className="ai-cost-confirm__context">{context}</div>}

                <div className="ai-cost-confirm__notice">
                    <strong>{t.aiCost.byokNotice}</strong>
                    <span>{t.aiCost.costWithoutResults}</span>
                </div>

                <dl className="ai-cost-confirm__details">
                    <div>
                        <dt>{t.aiCost.action}</dt>
                        <dd>{estimate.action}</dd>
                    </div>
                    {estimate.scope && (
                        <div>
                            <dt>{t.aiCost.scope}</dt>
                            <dd>{estimate.scope}</dd>
                        </div>
                    )}
                    <div>
                        <dt>{t.aiCost.providerModel}</dt>
                        <dd>{estimate.provider} · {estimate.model}</dd>
                    </div>
                    {tokenRange && (
                        <>
                            <div>
                                <dt>{t.aiCost.inputTokens}</dt>
                                <dd>{tokenRange.input_min.toLocaleString(locale)} – {tokenRange.input_max.toLocaleString(locale)}</dd>
                            </div>
                            <div>
                                <dt>{t.aiCost.outputTokens}</dt>
                                <dd>{tokenRange.output_min.toLocaleString(locale)} – {tokenRange.output_max.toLocaleString(locale)}</dd>
                            </div>
                        </>
                    )}
                    <div className="ai-cost-confirm__cost">
                        <dt>{t.aiCost.estimatedCost}</dt>
                        <dd>{costLabel}</dd>
                    </div>
                </dl>

                <p className="ai-cost-confirm__disclaimer">{t.aiCost.disclaimer}</p>

                <div className="quest-editor__actions">
                    <button type="button" onClick={onClose} disabled={busy}>
                        {t.quests.cancel}
                    </button>
                    <button type="button" className="primary" onClick={onConfirm} disabled={busy}>
                        {busy ? estimate.busyLabel ?? t.aiCost.runningAction : t.aiCost.confirm}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

/**
 * A quoted figure as this modal wants it: an exact price becomes a one-point
 * range, and an unknown price stays null.
 *
 * Written out eight times across EntityImageGenerator and the three actions on
 * ScenesPage, each with its own comment saying the same thing. The rule it
 * enforces is the one the cost layer is not allowed to break: **an unknown price
 * is null, never 0** — 0 would be the one place in the app that tells somebody a
 * paid call was free.
 */
export function costRange(value: number | null): { min: number; max: number } | null {
    return value === null ? null : { min: value, max: value };
}
