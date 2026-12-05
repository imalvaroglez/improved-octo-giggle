import { useEffect, useRef, type ReactNode } from "react";

// Centered confirmation dialog. Manual focus trap (Tab/Shift+Tab kept inside),
// initial focus to first focusable, focus restore on close. Reuses the Sheet
// ESC + body-scroll-lock pattern.
export function Dialog({
  open,
  title,
  tone,
  onClose,
  children,
  footer,
  wide = false,
  pinnedFooter = false,
  pinnedNotice,
}: {
  open: boolean;
  title: string;
  tone?: "danger";
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** #569: task dialogs that work with parallel columns on desktop (e.g.
   * warehouse stocking) get a wider panel; every other dialog keeps the
   * compact default. */
  wide?: boolean;
  /** #598: the actions stay pinned at the bottom of the panel while only the
   * content scrolls — a capture longer than a phone screen never hides its
   * confirm. Off by default: every other dialog keeps scrolling as a whole. */
  pinnedFooter?: boolean;
  /** #598: read right above the actions, inside the same pinned zone — the
   * reason that blocks them or that a refusal gave. It never scrolls out of
   * sight under a long content, and it asks for the pinned zone by itself. */
  pinnedNotice?: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const lastFocused = useRef<HTMLElement | null>(null);
  // onClose lives in a ref so inline (unstable) handlers don't tear the effect
  // down on every parent render — focus restore and scroll lock stay solid.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    lastFocused.current = document.activeElement as HTMLElement;
    const panel = panelRef.current;
    // A DISABLED control is not a stop: the browser skips it. Counting it made
    // the trap miss Tab from the last usable control, and the focus escaped
    // behind a dialog whose confirm had not armed yet (#539).
    const focusables = () =>
      panel?.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])') ?? [];

    // A field the screen marks with data-autofocus receives the initial focus
    // (opt-in: a rate the operator must not touch by accident never comes first).
    const first = panel?.querySelector<HTMLElement>("[data-autofocus]") ?? focusables()[0];
    first?.focus();

    const onKey = (e: KeyboardEvent) => {
      // #219/#304 H2: only the INNERMOST modal answers Escape — a confirm
      // dialog nested inside this one must not close both and dump the
      // operator's draft (same guard Sheet already has).
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== panelRef.current) return;
      if (e.key === "Escape") return onCloseRef.current();
      if (e.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const active = document.activeElement as HTMLElement;
      const firstEl = items[0];
      const lastEl = items[items.length - 1];
      if (e.shiftKey && active === firstEl) {
        e.preventDefault();
        lastEl.focus();
      } else if (!e.shiftKey && active === lastEl) {
        e.preventDefault();
        firstEl.focus();
      }
    };

    window.addEventListener("keydown", onKey);
    // #463: same scroll-preserving lock as Sheet — body overflow propagates
    // to the viewport, so capture the document position at lock and restore
    // it on unlock instead of letting the clamp eat it.
    const lockedScrollY = window.scrollY;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
      window.scrollTo(0, lockedScrollY);
      lastFocused.current?.focus();
    };
    // Only `open` in deps: onClose is read through onCloseRef, so re-renders
    // while open (typing in the form) never re-run the trap.
  }, [open]);

  if (!open) return null;
  // The column needs actions to pin; a notice asks for the pinned zone by
  // itself, so a reason is never dropped for forgetting the flag.
  const pinned = !!footer && (pinnedFooter || !!pinnedNotice);

  return (
    <div
      className="fixed inset-0 z-65 flex items-center justify-center p-4"
      style={{ animation: "dialogIn var(--motion-fast) var(--ease-smooth)" }}
    >
      <div className="absolute inset-0 bg-ink/40 backdrop-blur-[2px]" onClick={onClose} aria-hidden />
      {/* #598 pinned: a column — title and actions keep their place, the body
          between them is the only part that scrolls (same idea as Sheet's
          sticky band: the padding lives on the children, not on the panel). */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`relative bg-paper rounded-sheet w-full ${wide ? "max-w-3xl" : "max-w-sm"} shadow-lift max-h-[92vh] ${pinned ? "flex flex-col overflow-hidden" : "p-5 overflow-y-auto"}`}
        style={{ animation: "dialogPop var(--motion-base) var(--ease-spring)" }}
      >
        <h2 className={`serif-display text-xl font-semibold mb-2 ${tone === "danger" ? "text-danger" : "text-ink"} ${pinned ? "shrink-0 px-5 pt-5" : ""}`}>
          {title}
        </h2>
        <div className={`text-ink-soft text-sm ${pinned ? "min-h-0 flex-1 overflow-y-auto px-5 pb-3" : "mb-5"}`}>{children}</div>
        {footer && !pinned && <div data-dialog-footer className="flex justify-end gap-2">{footer}</div>}
        {pinned && (
          <div data-dialog-footer className="shrink-0 border-t border-rule/70 px-5 py-4">
            {pinnedNotice && <div className="mb-2 space-y-2">{pinnedNotice}</div>}
            {footer && <div className="flex justify-end gap-2">{footer}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
