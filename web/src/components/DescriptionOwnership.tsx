import { AiCostIndicator } from './AiCostIndicator';
import { Badge } from './Badge';
import { InfoTooltip } from './InfoTooltip';
import { useT } from '../i18n';

/**
 * Who keeps this description up to date.
 *
 * The answer used to be invisible and easy to change by accident: saving an entity from the
 * web marked its prose hand-written every time, which took it away from the AI for good, and
 * nothing on the page said so — a DM who typed a name mid-session so the pipeline would fill
 * it in had no way to tell whether it ever would.
 *
 * It sits next to the description rather than in the header because it is a fact about that
 * text and not about the entity: the status, the role and the events keep being updated by
 * the pipeline either way.
 */
export function DescriptionOwnership({ isManual }: { isManual: unknown }) {
    const t = useT();
    const byHand = Number(isManual) === 1 || isManual === true;
    return (
        <Badge tone="neutral">
            {byHand ? t.crud.descriptionByHand : t.crud.descriptionByAi}
        </Badge>
    );
}

/**
 * The same fact, where it is decided instead of where it is read.
 *
 * It docks to the foot of the description field and shares its frame, because it is not a
 * field of its own: it is a sentence about the text directly above it. Rendered as a sibling
 * in the form's flat stack it inherited the column layout of every other label and came out
 * centred under the textarea, reading as a caption rather than a control — which is roughly
 * how much attention the decision was getting.
 *
 * The consequence lives in the tooltip rather than in a paragraph under the form. It is two
 * sentences, it is only needed once, and left in the flow it competed with the fields for the
 * whole life of the modal.
 *
 * The cost indicator moves here too, from the button row where it sat as an unlabelled glyph
 * next to Cancel. It belongs to this choice and to no other: leaving the description to the
 * model is what will eventually spend on the table's account.
 */
export function DescriptionOwnershipControl({
    checked,
    disabled,
    showCost,
    onChange,
}: {
    checked: boolean;
    disabled: boolean;
    /** Whether this family's sync would actually pay a model to rewrite the description. */
    showCost: boolean;
    onChange: (checked: boolean) => void;
}) {
    const t = useT();
    return (
        <div className="ownership" data-mine={checked ? 'true' : 'false'}>
            <label className="ownership__choice">
                <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={(event) => onChange(event.currentTarget.checked)}
                />
                <span className="ownership__label">{t.fields.descriptionIsManual}</span>
            </label>
            <span className="ownership__state">
                {checked ? t.crud.descriptionByHand : t.crud.descriptionByAi}
                <InfoTooltip label={t.aiSettings.explain(t.fields.descriptionIsManual)}>
                    {t.crud.descriptionOwnershipHint}
                </InfoTooltip>
                {showCost && !checked && (
                    <AiCostIndicator
                        label={t.aiCost.deferredRegenLabel}
                        description={t.aiCost.deferredRegenDescription}
                    />
                )}
            </span>
        </div>
    );
}
