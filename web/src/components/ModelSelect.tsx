import { useId, useState } from 'react';
import type { AiModelOption } from '../api/types';
import { useT } from '../i18n';
import { Badge } from './Badge';
import { formatContext, formatRate, formatSize } from './aiLabels';

/**
 * Choosing a model, with what it costs in plain sight.
 *
 * A native `<select>` on purpose, like everywhere else in this app: the
 * catalogue is curated down to a handful of entries per group, so there is
 * nothing to search, and a native control is already correct with a keyboard
 * and a screen reader and opens the OS picker on a phone. A hand-rolled
 * combobox would be ARIA to maintain in exchange for nothing.
 *
 * Two things it does that the old bare select did not:
 *
 *  - **the price is in the option**, because cost transparency belongs at the
 *    moment of the choice and not only on the invoice: someone picking here has
 *    to see, right there, that another model costs a tenth as much;
 *  - **an unlisted model is kept and flagged**, rather than silently reset. The
 *    catalogue is curated and not exhaustive, so a saved id it does not carry
 *    may be perfectly valid — or withdrawn. Saying which we cannot tell is
 *    better than either dropping it or pretending it is fine.
 */

const CUSTOM = '__custom';

export function ModelSelect({
    value, options, onChange, disabled = false, allowEmpty = false, emptyLabel, id, ariaLabel,
    allowCustom = true, vramFreeMb = null,
}: {
    value: string;
    options: AiModelOption[];
    onChange: (model: string) => void;
    disabled?: boolean;
    /** Adds a first entry meaning "no choice" — inherit, or follow the server. */
    allowEmpty?: boolean;
    emptyLabel?: string;
    id?: string;
    /** For the call sites with no visible `<label>` wrapping the control. */
    ariaLabel?: string;
    /**
     * Whether an id can be typed by hand.
     *
     * True where the list is the nightly catalogue, which is a cache and lags a
     * provider's announcements by a day. False where the list was read live off
     * the table's own machine: that one is exhaustive by definition, so the
     * field could only ever produce a model that is not installed.
     */
    allowCustom?: boolean;
    /**
     * Free VRAM on the table's machine, when the list came off that machine.
     *
     * Used for one thing only, and in one direction only: marking an option
     * whose weights alone are larger than the memory left. That inequality is
     * safe — weights bigger than free VRAM cannot fit, whatever else is true.
     * The opposite claim is not, and is deliberately not made: a model whose
     * weights fit can still fail on the KV cache, which is why «it fits» is
     * something to find out by loading it, not by arithmetic here.
     */
    vramFreeMb?: number | null;
}) {
    const t = useT();
    const generatedId = useId();
    const selectId = id ?? generatedId;

    const known = options.some((option) => option.id === value);
    // Choosing "another model" clears the value, and an empty value is
    // indistinguishable from "no choice" — so the option did nothing at all:
    // the select snapped back and no field ever appeared to type into. Asking
    // for it is a state of its own, which no value can stand for.
    const [typing, setTyping] = useState(false);
    // Empty is a legitimate "no choice"; a non-empty value we do not know is a
    // model typed by hand, or one the catalogue has dropped.
    // A saved id that this list does not carry is still shown and kept, even
    // where nothing new can be typed: dropping a table's stored choice because
    // the machine is asleep would be worse than reporting it as unlisted.
    const custom = (allowCustom && typing) || (value !== '' && !known);

    const recommended = options.filter((option) => option.recommended);
    const others = options.filter((option) => !option.recommended);

    return (
        <div className="model-select">
            <select
                id={selectId}
                className="model-select__control"
                aria-label={ariaLabel}
                value={custom ? CUSTOM : value}
                disabled={disabled}
                onChange={(event) => {
                    const picked = event.target.value;
                    setTyping(picked === CUSTOM);
                    onChange(picked === CUSTOM ? '' : picked);
                }}
            >
                {allowEmpty && <option value="">{emptyLabel ?? '—'}</option>}
                {recommended.length > 0 && (
                    <optgroup label={t.aiSettings.groupRecommended}>
                        {recommended.map((option) => (
                            <option key={option.id} value={option.id}>{optionText(option, t, vramFreeMb)}</option>
                        ))}
                    </optgroup>
                )}
                {others.length > 0 && (
                    <optgroup label={recommended.length > 0 ? t.aiSettings.groupOthers : ''}>
                        {others.map((option) => (
                            <option key={option.id} value={option.id}>{optionText(option, t, vramFreeMb)}</option>
                        ))}
                    </optgroup>
                )}
                {/* The catalogue is curated, not exhaustive: providers publish
                    new models every month, and someone who knows what they want
                    must be able to type it. Not offered when the list came off
                    the table's own machine, where it would only invite a name
                    that is not installed. */}
                {(allowCustom || custom) && <option value={CUSTOM}>{t.aiSettings.modelCustom}</option>}
            </select>

            {custom && (
                <input
                    className="model-select__custom"
                    value={value}
                    disabled={disabled}
                    placeholder={t.aiSettings.modelCustom}
                    aria-label={t.aiSettings.modelCustom}
                    onChange={(event) => onChange(event.target.value)}
                />
            )}

            {custom && value !== '' && !known && options.length > 0 && (
                <p className="model-select__note">
                    <Badge tone="warning">{t.aiSettings.modelUnavailable}</Badge>{' '}
                    {t.aiSettings.modelUnavailableHint}
                </p>
            )}
        </div>
    );
}

/**
 * The text of one option.
 *
 * Everything on one line because a native `<select>` allows nothing else — the
 * reason the price is *also* repeated as structured text under the control,
 * where it can be laid out.
 */
function optionText(
    option: AiModelOption,
    t: ReturnType<typeof useT>,
    vramFreeMb: number | null,
): string {
    const parts: string[] = [option.id];

    if (option.runs_on_your_hardware) {
        parts.push(t.aiSettings.onYourHardware);
    } else if (option.included_in_subscription) {
        parts.push(t.costs.sourceSubscription);
    } else if (option.per_minute_usd !== null) {
        parts.push(t.campaignTranscription.perMinute(`$${option.per_minute_usd.toFixed(4)}`));
    } else if (option.per_image_usd !== null) {
        // A third unit, and the one where the figure matters most: these cost
        // hundreds of times a text call, so the price belongs in the option.
        parts.push(t.aiSettings.perImage(`$${option.per_image_usd.toFixed(3)}`));
    } else if (option.input_per_million !== null && option.output_per_million !== null) {
        parts.push(t.aiSettings.perMillionTokens(
            formatRate(option.input_per_million),
            formatRate(option.output_per_million),
        ));
    } else {
        parts.push(t.aiSettings.priceUnknown);
    }

    if (option.context_tokens) parts.push(t.aiSettings.contextWindow(formatContext(option.context_tokens)));

    // What it weighs, and — only when that alone settles it — that it will not
    // fit. Someone choosing a model for their own machine is choosing against a
    // memory budget, and the two numbers have to be next to each other or the
    // choice is a guess.
    const size = option.size_on_disk_mb;
    if (typeof size === 'number' && size > 0) {
        parts.push(formatSize(size));
        if (vramFreeMb !== null && size > vramFreeMb) parts.push(t.aiSettings.modelTooBig);
    }

    // Ours is a key the viewer's dictionary writes; a refreshed price list's own
    // words can only be repeated. `label` used to carry both, in Italian.
    if (option.label_key) parts.push(t.modelLabel[option.label_key]);
    else if (option.label) parts.push(option.label);

    return parts.join(' · ');
}
