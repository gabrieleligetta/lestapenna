import { useId, useRef, useState } from 'react';
import { useDismissOnOutside } from './useDismissOnOutside';
import { Icon } from './icons';

export function AiCostIndicator({
    label,
    description,
}: {
    label: string;
    description: string;
}) {
    const [open, setOpen] = useState(false);
    const id = useId();
    const rootRef = useRef<HTMLSpanElement>(null);

    useDismissOnOutside(open, rootRef, () => setOpen(false));

    return (
        <span
            ref={rootRef}
            className="ai-cost-indicator"
            onMouseEnter={() => setOpen(true)}
            onMouseLeave={() => setOpen(false)}
            onFocus={() => setOpen(true)}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
            }}
        >
            <button
                type="button"
                className="ai-cost-indicator__button"
                aria-label={label}
                aria-describedby={id}
                aria-expanded={open}
                onClick={() => setOpen(true)}
            >
                <Icon name="coins" />
            </button>
            {/*
              * Described always, painted only when open.
              *
              * This used to carry `hidden` when closed, which takes the node out
              * of the accessibility tree — so the `aria-describedby` above it
              * resolved to nothing and a screen reader heard the label and no
              * description at all, on the one always-visible cost affordance in
              * the app. Clipped instead of hidden: still the tooltip when open,
              * still readable to assistive technology when not.
              */}
            <span
                id={id}
                role="tooltip"
                className={open ? 'ai-cost-indicator__tooltip' : 'visually-hidden'}
            >
                {description}
            </span>
        </span>
    );
}
