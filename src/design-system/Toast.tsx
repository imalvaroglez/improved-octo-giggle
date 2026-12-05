import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

type ToastVariant = "success" | "error" | "info";
interface ToastAction { label: string; onClick: () => void; }
interface ToastItem {
  id: number;
  variant: ToastVariant;
  message: string;
  action?: ToastAction;
}
interface ToastApi {
  success: (msg: string, opts?: { action?: ToastAction }) => void;
  error: (msg: string, opts?: { action?: ToastAction }) => number;
  info: (msg: string, opts?: { action?: ToastAction }) => void;
  dismiss: (id: number) => void;
}

const ToastCtx = createContext<ToastApi | null>(null);

const TONE: Record<ToastVariant, string> = {
  success: "bg-success",
  error: "bg-danger",
  info: "bg-paper",
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [reservedHeight, setReservedHeight] = useState(0);
  const [modalPlacement, setModalPlacement] = useState<{ top: number | null; dialog: HTMLElement | null }>({ top: null, dialog: null });
  const modalTop = modalPlacement.top;
  const modalHasNoToastBand = modalTop !== null && modalTop < reservedHeight + 16;
  const hostRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(1);
  const timers = useRef<Set<number>>(new Set());

  const remove = useCallback((id: number) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);
  const push = useCallback(
    (variant: ToastVariant, message: string, opts?: { action?: ToastAction }) => {
      const id = nextId.current++;
      setToasts((t) => [...t, { id, variant, message, action: opts?.action }].slice(-3));
      const handle = window.setTimeout(() => {
        remove(id);
        timers.current.delete(handle);
      }, 3500);
      timers.current.add(handle);
      return id;
    },
    [remove]
  );

  // Clear any pending timers on unmount so they never fire on a gone provider.
  useEffect(() => {
    const live = timers.current;
    return () => {
      live.forEach((h) => clearTimeout(h));
      live.clear();
    };
  }, []);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setReservedHeight(Math.ceil(host.getBoundingClientRect().height));
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [toasts.length]);

  // A fixed bottom toast can overlap fields inside a Sheet/Dialog even though
  // its pointer events pass through. When a modal opens, move the stack into
  // the free viewport band immediately above the topmost modal.
  useLayoutEffect(() => {
    const updateModalPosition = () => {
      const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
      const dialog = dialogs.length ? dialogs[dialogs.length - 1] : null;
      const top = dialog?.getBoundingClientRect().top ?? null;
      setModalPlacement((current) => current.top === top && current.dialog === dialog ? current : { top, dialog });
    };
    updateModalPosition();
    const observer = new MutationObserver(updateModalPosition);
    observer.observe(document.body, { childList: true, subtree: true });
    // Dialogs and sheets animate with transforms, which change their visual
    // top without changing DOM children or element dimensions. Refresh after
    // the entrance animation so the toast lane follows the final modal bounds.
    document.addEventListener("animationend", updateModalPosition, true);
    window.addEventListener("resize", updateModalPosition);
    return () => {
      observer.disconnect();
      document.removeEventListener("animationend", updateModalPosition, true);
      window.removeEventListener("resize", updateModalPosition);
    };
  }, []);

  const api = useMemo<ToastApi>(
    () => ({
      success: (m, o) => { push("success", m, o); },
      error: (m, o) => push("error", m, o),
      info: (m, o) => { push("info", m, o); },
      dismiss: remove,
    }),
    [push, remove]
  );

  const host = (
    <div
      ref={hostRef}
      data-toast-host="true"
      style={{
        display: toasts.length ? "flex" : "none",
        opacity: 1,
        ...(modalTop === null ? {} : { top: `${Math.max(8, modalTop - reservedHeight - 8)}px`, bottom: "auto" }),
        ...(modalHasNoToastBand ? { position: "relative", inset: "auto", width: "100%" } : {}),
      }}
      className="fixed inset-x-0 bottom-[var(--bottom-nav-height,4.75rem)] z-70 flex-col items-center gap-2 p-4 md:items-end md:bottom-0 pointer-events-none"
    >
      {toasts.map((t) => (
        <Toast key={t.id} item={t} onClose={() => remove(t.id)} />
      ))}
    </div>
  );

  return (
    <ToastCtx.Provider value={api}>
      <div className="contents" style={{ "--toast-reserved-height": `${reservedHeight}px` } as CSSProperties}>
        {children}
      </div>
      {/* #664: main reserves this measured lane so a new toast does not move
          the operator's focused control. It sits above the app modal layers. */}
      {modalHasNoToastBand && modalPlacement.dialog?.isConnected ? createPortal(host, modalPlacement.dialog) : host}
    </ToastCtx.Provider>
  );
}

function Toast({ item, onClose }: { item: ToastItem; onClose: () => void }) {
  const a11y =
    item.variant === "error"
      ? { role: "alert" as const }
      : { role: "status" as const, "aria-live": "polite" as const };
  return (
    <div
      {...a11y}
      className="pointer-events-none flex items-center gap-3 rounded-lg bg-ink text-paper px-4 py-3 shadow-lift max-w-sm w-full md:w-auto"
      style={{ animation: "toastIn var(--motion-base) var(--ease-spring)" }}
    >
      <span className={`h-2 w-2 shrink-0 rounded-full ${TONE[item.variant]}`} />
      <span className="text-sm flex-1">{item.message}</span>
      {item.action && (
        <button
          onClick={() => {
            const action = item.action;
            if (!action) return;
            action.onClick();
            onClose();
          }}
          className="pointer-events-auto text-sm font-semibold text-terracotta hover:underline py-2 -my-2 px-1 rounded"
        >
          {item.action.label}
        </button>
      )}
    </div>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastCtx);
  if (!ctx) throw new Error("useToast must be used within ToastProvider");
  return ctx;
}
