import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useDismissOnOutside } from './useDismissOnOutside';
import { createPortal } from 'react-dom';

/**
 * A short explanation that stays out of the reading flow until it is asked for.
 *
 * Hover is useful with a mouse, but never the only way in: the trigger is a real
 * button, focus opens it, Escape and a click outside close it, and the text is
 * connected to the button for assistive technology.
 */
export function InfoTooltip({ label, children }: { label: string; children: string }) {
    const [open, setOpen] = useState(false);
    const [position, setPosition] = useState({ left: 16, top: 16, width: 320 });
    const id = useId();
    const rootRef = useRef<HTMLSpanElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const tooltipRef = useRef<HTMLSpanElement>(null);

    useLayoutEffect(() => {
        if (!open) return;

        function place() {
            const trigger = triggerRef.current;
            if (!trigger) return;
            const rect = trigger.getBoundingClientRect();
            const width = Math.min(368, Math.max(160, window.innerWidth - 32));
            const left = Math.min(Math.max(16, rect.left), Math.max(16, window.innerWidth - width - 16));
            const tooltipHeight = tooltipRef.current?.getBoundingClientRect().height ?? 0;
            const below = rect.bottom + 8;
            const top = tooltipHeight > 0 && below + tooltipHeight > window.innerHeight - 16
                ? Math.max(16, rect.top - tooltipHeight - 8)
                : below;
            setPosition({ left, top, width });
        }

        place();
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, true);
        return () => {
            window.removeEventListener('resize', place);
            window.removeEventListener('scroll', place, true);
        };
    }, [open]);

    useDismissOnOutside(open, rootRef, () => setOpen(false));

    return (
        <span
            ref={rootRef}
            className="info-tooltip"
            onMouseEnter={() => setOpen(true)}
            onMouseLeave={() => setOpen(false)}
            onFocus={() => setOpen(true)}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
            }}
        >
            <button
                ref={triggerRef}
                type="button"
                className="info-tooltip__trigger"
                aria-label={label}
                aria-describedby={open ? id : undefined}
                aria-expanded={open}
                onClick={() => setOpen(true)}
            >
                ?
            </button>
            {open && createPortal(
                <span
                    ref={tooltipRef}
                    id={id}
                    role="tooltip"
                    className="info-tooltip__content"
                    style={position}
                >
                    {children}
                </span>,
                document.body,
            )}
        </span>
    );
}
