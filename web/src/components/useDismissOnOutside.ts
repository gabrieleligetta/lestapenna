import { useEffect, type RefObject } from 'react';

/**
 * Closes a hover/focus popover when the pointer goes down outside it, or on Escape.
 *
 * `AiCostIndicator` and `InfoTooltip` had this effect written out identically.
 * Not `useDialogBehaviour`, which is for a real dialog: that one also traps the
 * focus, which a tooltip must not do.
 */
export function useDismissOnOutside(
    open: boolean,
    rootRef: RefObject<HTMLElement | null>,
    close: () => void,
): void {
    useEffect(() => {
        if (!open) return;
        function onPointerDown(event: PointerEvent) {
            if (!rootRef.current?.contains(event.target as Node)) close();
        }
        function onKeyDown(event: KeyboardEvent) {
            if (event.key === 'Escape') close();
        }
        document.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [open, rootRef, close]);
}
