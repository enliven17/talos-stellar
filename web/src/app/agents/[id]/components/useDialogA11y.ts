import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

export function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((el) => el.getAttribute("aria-hidden") !== "true");
}

interface UseDialogA11yOptions {
  dialogRef: RefObject<HTMLElement | null>;
  /** When false, Escape is ignored (e.g. a payment is in flight). */
  closable: boolean;
  onClose: () => void;
  /** Element to focus on open. Defaults to the first focusable element. */
  initialFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * Dialog behaviour shared by the purchase modals:
 * - moves focus into the dialog on mount
 * - closes on Escape when `closable`
 * - keeps Tab / Shift+Tab inside the dialog
 * - returns focus to the previously focused (opening) control on unmount
 */
export function useDialogA11y({
  dialogRef,
  closable,
  onClose,
  initialFocusRef,
}: UseDialogA11yOptions) {
  const closableRef = useRef(closable);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    closableRef.current = closable;
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    const opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const initial =
      initialFocusRef?.current ??
      (dialog ? getFocusable(dialog)[0] : null) ??
      dialog;
    initial?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (closableRef.current) {
          e.preventDefault();
          onCloseRef.current();
        }
        return;
      }

      if (e.key !== "Tab" || !dialog) return;

      const items = getFocusable(dialog);
      if (items.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }

      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;

      if (!active || !dialog.contains(active)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && (active === first || active === dialog)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener && opener.isConnected) opener.focus();
    };
  }, [dialogRef, initialFocusRef]);
}
