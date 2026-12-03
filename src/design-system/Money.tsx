import type { ReactNode } from "react";
import { formatMoney, formatMoneyExact } from "../lib/money";

// Money renders in the display serif with tabular figures so amounts feel
// weighty and columns align — a ledger, not a dashboard.
export function Money({
  amount,
  className = "",
  muted = false,
  exact = false,
}: {
  amount: number | undefined | null;
  className?: string;
  muted?: boolean;
  exact?: boolean;
}) {
  return (
    <span className={`serif-display tnum ${muted ? "text-on-surface-soft" : ""} ${className}`}>
      {exact ? formatMoneyExact(amount) : formatMoney(amount)}
    </span>
  );
}

// A label + value row used inside cards (e.g. Total / Falta cobrar / Ganancia).
export function StatRow({
  label,
  children,
  tone,
  onClick,
  interactiveTitle,
  nowrapLabel = false,
}: {
  label: string;
  children: ReactNode;
  tone?: "default" | "danger" | "success";
  /** #463: when given, the WHOLE stat cell becomes one comfortable tap
   * target (button semantics: keyboard + focus for free) — e.g. the
   * "Comprometido" drill-down on a product card whose click opens the
   * editor, so the control must own its full area. */
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  interactiveTitle?: string;
  /** Keep short metric labels intact when a compact grid cell is narrow. */
  nowrapLabel?: boolean;
}) {
  const labelClass = `text-on-surface-soft text-[11px] uppercase tracking-wide leading-tight ${nowrapLabel ? "whitespace-nowrap" : "wrap-break-word"} block`;
  const valueColor =
    tone === "danger"
      ? "font-bold text-danger"
      : tone === "success"
      ? "font-semibold text-success"
      : "font-bold text-on-surface";
  if (onClick) {
    return (
      <button type="button" onClick={onClick} title={interactiveTitle}
          // #463 QA (menor): the clickable StatRow is a tap target — honor the
          // DS ~40px convention instead of the ~37.75px of bare text.
          className="text-left w-full min-w-0 min-h-10 touch-manipulation">
        <span className={labelClass}>
          {label}
        </span>
        <span className={`serif-display tnum ${valueColor}`}>{children}</span>
      </button>
    );
  }
  return (
    <div className="min-w-0">
      <span className={labelClass}>
        {label}
      </span>
      <span className={`serif-display tnum ${valueColor}`}>{children}</span>
    </div>
  );
}
