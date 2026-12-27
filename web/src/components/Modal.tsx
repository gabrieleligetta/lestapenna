import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n';
import { useRegisterModal } from './modalStack';
import { useBackdropDismiss, useDialogBehaviour } from './useDialogBehaviour';

interface ModalProps {
    open: boolean;
    onClose: () => void;
    /** Accessible name of the dialog. */
    title: string;
    children: ReactNode;
    /** Render a wider variant (e.g. for the screenshot editor). */
    wide?: boolean;
}

/**
 * A reusable, accessible modal dialog. Renders a scrim + a centred dialog with
 * `role="dialog" aria-modal`, traps Tab within it, closes on Escape and
 * restores focus to the element that had focus when it opened.
 *
 * It portals to `document.body` and registers itself in `modalStack`, so the app
 * shell can mark itself inert while it is open. That used to be the caller's
 * job, documented here and honoured by one caller out of seven — the other six
 * dialogs left the entire app reachable by Tab and by a screen reader behind the
 * scrim. Being outside the shell in the DOM is what makes the shell safe to
 * blank out: a dialog rendered inside it would go inert along with it.
 *
 * **A dialog is never taller than the window.** Its body is the scroll
 * container, so anything a form grows — a screenshot preview appended under a
 * capture, a list that fills up — can always be reached, and reached by
 * scrolling with the pointer anywhere over the dialog. It used to be the scrim
 * that scrolled, which works only as long as the dialog is the tallest thing in
 * it, and left the close button riding away with the content.
 */
export function Modal({ open, onClose, title, children, wide }: ModalProps) {
    const t = useT();
    const dialogRef = useDialogBehaviour(open, onClose);
    const backdrop = useBackdropDismiss(onClose);
    useRegisterModal(open);

    if (!open) return null;

    return createPortal(
        <div className="modal-overlay" {...backdrop}>
            <div
                ref={dialogRef}
                className={wide ? 'modal modal--wide' : 'modal'}
                role="dialog"
                aria-modal="true"
                aria-label={title}
                onClick={(event) => event.stopPropagation()}
            >
                <button
                    type="button"
                    className="modal__close"
                    onClick={onClose}
                    aria-label={title ? t.common.closeNamed(title) : t.common.close}
                >
                    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
                        <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                    </svg>
                </button>
                <div className="modal__body">{children}</div>
            </div>
        </div>,
        document.body,
    );
}
