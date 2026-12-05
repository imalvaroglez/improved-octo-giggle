// #599 — the cortes history of a point: the period, «Por cobrar» and the
// archived toggle over ONE list of the registered cortes. The list is a single
// DOM that recomposes by CSS — aligned columns under headers on a wide screen,
// two or three short lines on a phone — so every control exists once.
// UX-01 (UX review with volume): the frequent task is collecting what is still
// pending. «Por cobrar» narrows the list to it and keeps the chosen period; a
// paid corte's badge already says «cobrado», so its reason is not repeated
// under every row and no collect action is offered there.
import { Fragment } from "react";
import { Badge, Button, CheckboxField, Money, SelectField, TextField } from "../../design-system";
import type { StatusTone } from "../../design-system";
import { formatDate } from "../../lib/dates";
import type { CorteUndoCheck } from "../../lib/pointOfSale";
import { cortePieceSummary, periodLabel } from "../../lib/pointCutHistory";
import type { PointOperation } from "../../types";

/** Cents → pesos for the Money component (whole-peso rounding, exact cents kept). */
const pesos = (cents: number): number => Math.round(cents) / 100;

/** The status chip of a corte; «corregido» (an annulled original) stays neutral like «anulado». */
const CORTE_STATUS_TONE: Record<string, StatusTone> = {
  pendiente_de_cobro: "warning",
  cobrado: "success",
  sin_cobro: "neutral",
  anulado: "neutral",
};

const NO_AMOUNT = "—";

export function PointCutHistory({
  cortes, periods, period, onPeriodChange, pendingOnly, onPendingOnlyChange, pendingCount,
  includeArchived, onIncludeArchivedChange, statusLabel, undoOf, motiveOf, onDetail, onPay, onCorrect, onAnnul,
  markLabel, soldHereOf, onActed, query, onQueryChange, status, onStatusChange, referenceOf,
  totalCount, filteredCount, visibleCount, onLoadMore, piecesOf,
}: {
  /** The cortes the current filters leave, newest first. */
  cortes: PointOperation[];
  /** Months that have cortes, newest first («Todos los periodos» is always offered). */
  periods: string[];
  period: string;
  onPeriodChange: (period: string) => void;
  /** #599 UX-01: only the cortes that still await their cobro. */
  pendingOnly: boolean;
  onPendingOnlyChange: (pendingOnly: boolean) => void;
  /** Pending cortes of the chosen period, said whether or not the filter is on. */
  pendingCount: number;
  includeArchived: boolean;
  onIncludeArchivedChange: (includeArchived: boolean) => void;
  statusLabel: (corte: PointOperation) => string;
  /** The shared undo eligibility of each corte (mirror of the server guard). */
  undoOf: (corte: PointOperation) => CorteUndoCheck;
  /** The motive of the correction or annulment that rewrote a corte, when there is one. */
  motiveOf: (corte: PointOperation) => string | undefined;
  onDetail: (corte: PointOperation) => void;
  onPay: (corte: PointOperation) => void;
  onCorrect: (corte: PointOperation) => void;
  onAnnul: (corte: PointOperation) => void;
  /** #597: the variety «Vendidas» named. */
  markLabel?: string;
  /** #597: how many pieces of that variety THIS corte sold (0 = not marked). */
  soldHereOf?: (corte: PointOperation) => number;
  /** #597: the operator acted on a corte — its mark leaves. */
  onActed?: (corteId: string) => void;
  query: string;
  onQueryChange: (query: string) => void;
  status: "todos" | "pendiente_de_cobro" | "cobrado" | "anulado";
  onStatusChange: (status: "todos" | "pendiente_de_cobro" | "cobrado" | "anulado") => void;
  totalCount: number;
  filteredCount: number;
  visibleCount: number;
  onLoadMore: (increment: number) => void;
  referenceOf: (corte: PointOperation) => string;
  piecesOf: (corte: PointOperation) => string;
}) {
  return (
    <div className="space-y-2">
      <div>
        <p className="text-sm font-semibold text-on-surface">Cortes del punto</p>
        <p className="text-xs text-on-surface-soft" aria-live="polite">
          {filteredCount === totalCount
            ? `${totalCount} ${totalCount === 1 ? "corte" : "cortes"}`
            : `${filteredCount} de ${totalCount} cortes`}
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 basis-44 sm:w-52 sm:flex-none">
          <SelectField
            label="Periodo"
            value={period}
            onChange={onPeriodChange}
            options={[{ value: "", label: "Todos los periodos" }, ...periods.map((value) => ({ value, label: periodLabel(value) }))]}
          />
        </div>
        {/* UX-01: the frequent task is one tap away and says how much is pending before opening it. */}
        {status === "todos" && (
          <Button variant={pendingOnly ? "primary" : "secondary"} aria-pressed={pendingOnly} onClick={() => onPendingOnlyChange(!pendingOnly)}>
            Por cobrar ({pendingCount})
          </Button>
        )}
        <CheckboxField label="Mostrar anulados y reemplazados" checked={includeArchived} onChange={onIncludeArchivedChange} />
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
        <TextField label="Buscar por fecha, pieza o estado" value={query} onChange={(event) => onQueryChange(event.target.value)} />
        <div className="sm:w-56">
          <SelectField
            label="Estado del corte"
            value={status}
            onChange={(value) => onStatusChange(value === "cobrado" || value === "anulado" || value === "pendiente_de_cobro" ? value : "todos")}
            options={[
              { value: "todos", label: "Todos los estados" },
              { value: "pendiente_de_cobro", label: "Pendientes de cobro" },
              { value: "cobrado", label: "Cobrados" },
              { value: "anulado", label: "Anulados o corregidos" },
            ]}
          />
        </div>
      </div>
      {cortes.length === 0 ? (
        <p className="text-sm text-on-surface-soft">
          {pendingOnly ? `No hay cortes por cobrar${period ? " en este periodo" : ""}.` : "No hay cortes con este filtro."}
        </p>
      ) : (
        <table role="table" aria-label="Cortes del punto" className="w-full border-collapse text-sm">
          {/* Columns with headers from 1280px; below that the header leaves and each row recomposes. */}
          <thead role="rowgroup" className="hidden xl:table-header-group">
            <tr role="row" className="border-b border-rule text-xs text-on-surface-soft">
              <th role="columnheader" scope="col" className="py-2 pr-3 text-left align-middle font-medium">Fecha</th>
              <th role="columnheader" scope="col" className="px-3 py-2 text-left align-middle font-medium">Estado</th>
              <th role="columnheader" scope="col" className="px-3 py-2 text-left align-middle font-medium">Piezas</th>
              <th role="columnheader" scope="col" className="px-3 py-2 text-right align-middle font-medium">Venta</th>
              <th role="columnheader" scope="col" className="px-3 py-2 text-right align-middle font-medium">Comisión</th>
              <th role="columnheader" scope="col" className="px-3 py-2 text-right align-middle font-medium">Neto</th>
              <th role="columnheader" scope="col" className="py-2 pl-3 text-right align-middle font-medium">Acciones</th>
            </tr>
          </thead>
          <tbody role="rowgroup" className="block xl:table-row-group">
            {cortes.map((corte) => {
              const undo = undoOf(corte);
              const totals = corte.totals;
              // #597: the variety «Vendidas» named — what THIS cut sold of it.
              const soldHere = markLabel ? soldHereOf?.(corte) ?? 0 : 0;
              const marked = soldHere > 0;
              // UX-01: «cobrado» already says it in the chip — never repeated under the row.
              const closeReason = undo.reasons.find((item) => item.includes("cierre autorizado"));
              const reason = closeReason && corte.status !== "cobrado"
                ? closeReason
                : corte.status === "cobrado" || undo.canUndo
                  ? null
                  : `${undo.reasons[0] ?? ""}${corte.status === "anulado" && motiveOf(corte) ? ` Motivo: ${motiveOf(corte)}` : ""}`;
              // A corte with an explanation takes two rows that read as one: its
              // cells, then the reason across the full width. (A spanning cell
              // inside the same row widens the table instead of wrapping under it.)
              // With a reason the separator moves under it: one line of two.
              return (
                <Fragment key={corte.id}>
                  {marked && (
                    // The caption is its own full-width row above the cut: a
                    // spanning cell inside the cut's row widens the table.
                    <tr role="row" className="flex xl:table-row">
                      <td role="cell" colSpan={7} className="rounded-t-xl border-2 border-b-0 border-terracotta bg-terracotta-soft px-3 pt-2 font-medium text-on-surface">
                        Vendió {soldHere} de {markLabel}
                      </td>
                    </tr>
                  )}
                  <tr
                    id={`cut-row-${corte.id}`}
                    tabIndex={-1}
                    role="row"
                    className={`flex flex-wrap items-center gap-x-3 gap-y-1 last:border-0 xl:table-row xl:py-0 ${
                      reason ? "pt-2 pb-1 xl:[&>td]:pb-1" : "border-b border-rule py-2"
                    } ${marked ? "bg-terracotta-soft px-2 shadow-[inset_2px_0_0_var(--terracotta),inset_-2px_0_0_var(--terracotta)] xl:px-0 xl:[&>td]:bg-terracotta-soft xl:shadow-none xl:[&>td:first-child]:pl-2 xl:[&>td:first-child]:shadow-[inset_2px_0_0_var(--terracotta)] xl:[&>td:last-child]:pr-2 xl:[&>td:last-child]:shadow-[inset_-2px_0_0_var(--terracotta)]" : ""}`}
                    onClickCapture={
                      marked
                        ? (event) => {
                            // Acting on this cut (any of its buttons) ends its mark.
                            if ((event.target as HTMLElement).closest("button")) onActed?.(corte.id);
                          }
                        : undefined
                    }
                  >
                    {/* Reading order = column order. On a phone the net joins the date on the first line. */}
                    <td role="cell" className="order-1 whitespace-nowrap text-on-surface xl:order-none xl:py-2 xl:pr-3 xl:align-middle">
                      <span className="font-medium">{referenceOf(corte)}</span> · {formatDate(corte.effectiveDate ?? "")}
                    </td>
                    <td role="cell" className="order-2 xl:order-none xl:px-3 xl:py-2 xl:align-middle">
                      <Badge tone={CORTE_STATUS_TONE[corte.status ?? ""] ?? "neutral"}>{statusLabel(corte)}</Badge>
                    </td>
                    <td role="cell" className="order-5 text-on-surface-soft xl:order-none xl:px-3 xl:py-2 xl:align-middle">
                      <span>{cortePieceSummary(corte)}</span>
                      {piecesOf(corte) ? <span> · {piecesOf(corte)}</span> : null}
                    </td>
                    <td role="cell" className="order-6 whitespace-nowrap text-on-surface-soft xl:order-none xl:px-3 xl:py-2 xl:text-right xl:align-middle">
                      {totals ? <><span className="xl:sr-only">Venta </span><Money exact amount={pesos(totals.grossSaleCents)} /></> : NO_AMOUNT}
                    </td>
                    <td role="cell" className="order-7 whitespace-nowrap text-on-surface-soft xl:order-none xl:px-3 xl:py-2 xl:text-right xl:align-middle">
                      {totals ? <><span className="xl:sr-only">Comisión </span><Money exact amount={pesos(totals.commissionCents)} /></> : NO_AMOUNT}
                    </td>
                    <td role="cell" className="order-3 ml-auto whitespace-nowrap font-semibold text-on-surface xl:order-none xl:ml-0 xl:px-3 xl:py-2 xl:text-right xl:align-middle">
                      {totals ? <><span className="xl:sr-only">neto </span><Money exact amount={pesos(totals.netCents)} /></> : NO_AMOUNT}
                    </td>
                    {/* Phone and tablet: the rest of the row starts on a new line under the net. */}
                    <td aria-hidden="true" className="order-4 h-0 w-full p-0 xl:hidden" />
                    <td role="cell" className="order-8 ml-auto xl:order-none xl:py-2 xl:pl-3 xl:text-right xl:align-middle">
                      <span className="inline-flex max-w-[21rem] flex-wrap justify-end gap-2">
                        {corte.status === "pendiente_de_cobro" && (
                          <Button size="sm" onClick={() => onPay(corte)}>Registrar cobro</Button>
                        )}
                        <Button variant="ghost" size="sm" onClick={() => onDetail(corte)}>Ver detalle del corte</Button>
                        {undo.canUndo && (
                          <>
                            <Button variant="ghost" size="sm" onClick={() => onCorrect(corte)}>{undo.reductionOnly ? "Corregir corte (sólo reducir)" : "Corregir corte"}</Button>
                            <Button variant="ghost" size="sm" onClick={() => onAnnul(corte)}>Anular corte</Button>
                          </>
                        )}
                      </span>
                    </td>
                  </tr>
                  {marked && (
                    <tr role="row" className="flex h-2 xl:table-row xl:h-0">
                      <td role="cell" colSpan={7} className="h-2 rounded-b-xl border-2 border-t-0 border-terracotta bg-terracotta-soft xl:h-1.5" />
                    </tr>
                  )}
                  {reason && (
                    // Why this corte cannot be corrected or annulled — once, under its row.
                    <tr role="row" className="flex border-b border-rule pb-2 text-on-surface-soft last:border-0 xl:table-row xl:pb-0">
                      <td role="cell" colSpan={7} className="xl:pb-2">
                        {reason}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
      {filteredCount > visibleCount && <Button size="sm" variant="ghost" className="w-full" onClick={() => onLoadMore(40)}>Cargar más ({filteredCount - visibleCount} restantes)</Button>}
    </div>
  );
}
