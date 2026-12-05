// #524 — Ventas → Puntos de venta (first verifiable UI cut): list the
// store's points with their live pieces/valuation, create a point, and give
// an EMPTY ficha its first surtido via «Usar como surtido inicial» — the
// preview shows destination, physical date, pieces/variants and marked
// prices (from the order, exact cents), and the TRUSTED callable does the
// whole movement in one transaction. Cortes/cobros/anulación and manual
// Surtir/Retirar arrive in later cuts.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { pointIdentityRefusal } from "../../app/firebase/pointFunctions";
import type { RegisterPointCutParams, WithdrawFromPointParams } from "../../app/firebase/pointFunctions";
import { useStore } from "../../app/StoreProvider";
import { PendingAttemptNotice, PointInventory } from "./PointInventory";
import type { PointSelection } from "./pointInventoryModel";
import { soldInCorte } from "./pointInventoryModel";
import { StockPointDialog } from "./StockPointDialog";
import { annulSummary, corteRefusal } from "./corteEdits";
import { COMMISSION_ERROR, readCommission } from "./cutCommission";
import { PointCommissionDialog, PointCutDetailDialog } from "./PointCutDialogs";
import { PointCutHistory } from "./PointCutHistory";
import {
  Badge,
  Button,
  Card,
  CheckboxField,
  Dialog,
  EmptyState,
  Money,
  Screen,
  ScreenHeader,
  StatRow,
  SelectField,
  TabList,
  TextField,
  TextArea,
  useToast,
} from "../../design-system";
import { navigate, setRouteGuard } from "../../lib/router";
import { hasVisibleText, looseText } from "../../lib/text";
import { landScrollTop, useListRestore } from "../../lib/listRestore";
import { loadClosesForStore, PointCommissionRefusal } from "../../app/firebase/firestoreData";
import { formatDate, todayIso } from "../../lib/dates";
import { orderItems, orderTotals } from "../../lib/orders";
import { formatMoneyExact, parseAmount } from "../../lib/money";
import { orderAmountCents } from "../../lib/orderMoney";
import { REGULAR_TIER_ID, tiersForStore } from "../../lib/pricing";

/** #609: keep product names and variants legible in dense inventory rows. */
function PointRowIdentity({ name, variant, detail }: {
  name: string;
  variant?: string;
  detail: ReactNode;
}) {
  return (
    <div className="min-w-0 flex-1">
      <p className="break-words text-sm font-medium text-on-surface">{name}</p>
      <p className="break-words text-xs text-on-surface-soft">
        {variant ? <span className="font-medium text-on-surface">{variant}</span> : null}
        {variant ? " · " : ""}
        {detail}
      </p>
    </div>
  );
}

/** One sellable row per product + color + marked price with pieces left —
 * the shared aggregation of the corte capture and the #583 correction. */
type SellableRow = { key: string; entry: PointEntry; label: string; left: number };
function sellableRows(entries: PointEntry[]): SellableRow[] {
  const byKey = new Map<string, SellableRow>();
  for (const entry of entries) {
    const left = Math.max(0, entry.quantity - entry.consumedQty);
    if (left <= 0) continue;
    const key = `${entry.productId}|${entry.variantId ?? ""}|${entry.markedPriceCents}`;
    const existing = byKey.get(key);
    if (existing) existing.left += left;
    else
      byKey.set(key, {
        key,
        entry,
        label: `${entry.productName}${entry.variantColor ? ` · ${entry.variantColor}` : ""}`,
        left,
      });
  }
  return [...byKey.values()];
}

/** #583: operator-facing status of a corte registro. */
const CORTE_STATUS_LABEL: Record<string, string> = {
  pendiente_de_cobro: "por cobrar",
  sin_cobro: "sin cobro",
  cobrado: "cobrado",
  anulado: "anulado",
};
function corteStatusLabel(corte: PointOperation): string {
  if (corte.status === "anulado" && corte.replacedByCorteId) return "corregido";
  return CORTE_STATUS_LABEL[corte.status ?? ""] ?? "";
}

/** Cents → pesos for the Money component (whole-peso rounding, exact cents kept). */
const pesos = (cents: number): number => Math.round(cents) / 100;
import { uid } from "../../lib/ids";
import { orderReference } from "../../lib/orders";
import { commissionFromPercent, commissionPercentText, correctionRate, sameCommissionRate, storedCommissionRate } from "../../lib/pointCutCommission";
import { corteHistoryPeriods, visibleCortes } from "../../lib/pointCutHistory";
import {
  buildFirstSurtidoFromOrder,
  consumeFromEntries,
  corteUndoImpediments,
  orderConversionImpediments,
  planCorte,
  pointSummaries,
  withdrawTooLarge,
  type PointSummary,
} from "../../lib/pointOfSale";
import {
  exhibitorDeliveryImpediments,
  exhibitorSummary,
  groupExhibitorsByLine,
} from "../../lib/pointExhibitors";
import type { Order, PointEntry, PointOfSale, PointOperation } from "../../types";

/** A real calendar date (YYYY-MM-DD), semantics checked before confirming. */
const VALID_DATE = /^\d{4}-\d{2}-\d{2}$/;
function isRealDate(text: string): boolean {
  if (!VALID_DATE.test(text)) return false;
  const [y, m, d] = text.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

// Where the list lands the focus when no point of the list was the origin.
const LIST_SEARCH_ID = "points-list-search";

/** #598: one attempt of a corte or a retiro. `snapshot` keeps the entries the
 * operator reviewed while the outcome of the last attempt is unknown; it is
 * null until then and after a refusal the server stated. */
type OperationAttempt = {
  intentId: string;
  snapshot: PointEntry[] | null;
  /** Inventory evidence whose FIFO allocation is currently shown for review. */
  reviewedEntries?: PointEntry[];
  selection?: PointSelection;
  cutDate?: string;
  commissionPct?: string;
  commissionTouched?: boolean;
  observations?: string;
  previousOperation?: { id: string; units: number };
  reconciliationRequired?: true;
  /** #598: the selection this attempt was born from ran out of pieces by
   * itself. The attempt stays reviewable, but the next capture is another
   * operation (fresh intent, stock as it is now). */
  detached?: true;
  /** #605 (H1): the operator DISCARDED a capture whose outcome is unknown
   * («Cancelar operación», «Limpiar», unchecking its last row, leaving the
   * point). The notice stays reviewable AND the next capture reuses this
   * intent: a first try that committed can then only answer
   * already-registered or intentMismatch — never a second write. */
  discarded?: true;
};

type RecoveredPointAttempts = { cut?: RegisterPointCutParams; withdraw?: WithdrawFromPointParams };

/** Refusals the server states BEFORE writing anything: the outcome is known
 * (nothing landed). Anything else — a lost response, a timeout, an internal
 * error — may have landed, so the attempt keeps what the operator reviewed. */
const REFUSALS_BEFORE_WRITING = new Set([
  "functions/failed-precondition",
  "functions/invalid-argument",
  "functions/permission-denied",
  "functions/not-found",
  "functions/unauthenticated",
  "functions/aborted",
]);
function outcomeIsUnknown(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return !(typeof code === "string" && REFUSALS_BEFORE_WRITING.has(code));
}

/** The server's Spanish reason; the SDK appends the HTTP status ("… [400]").
 * When the server sent no reason (a lost response, a function that is not
 * there), the SDK writes the code's own name as the message: that is no
 * explanation for the operator, so the fallback is used. */
function refusalText(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  const bareCode = typeof code === "string" ? code.replace(/^functions\//, "") : null;
  const message = error instanceof Error ? error.message.replace(/\s+\[\d+\]$/, "") : "";
  return message && message !== bareCode ? message : fallback;
}

type PointListReturn = {
  scope: string; pointId: string; scrollY: number; originalName?: string;
  // #574: set only when the ficha was opened from «+ Nuevo punto»; a card
  // focuses itself by its own id.
  focusId?: string;
};

function PointsList({ scope, points, summaries, returnTo, onOpen, onCreate }: {
  scope: string;
  points: PointOfSale[];
  summaries: Map<string, PointSummary>;
  returnTo: PointListReturn | null;
  onOpen: (pointId: string) => void;
  onCreate: () => void;
}) {
  const { filters, setFilters, restoreScroll } = useListRestore(scope, { query: "" });
  const restored = useRef(false);
  const query = looseText(filters.query);
  const returningPoint = returnTo && points.find((point) => point.id === returnTo.pointId);
  const renamedQuery = returningPoint && !returnTo?.focusId &&
    looseText(returnTo?.originalName ?? "").includes(query) &&
    !looseText(returningPoint.name).includes(query)
    ? returningPoint.name
    : null;

  useLayoutEffect(() => {
    if (restored.current) return;
    if (renamedQuery !== null) {
      setFilters({ query: renamedQuery });
      return;
    }
    restored.current = true;
    if (returnTo) {
      document.getElementById(returnTo.focusId ?? `open-point-${returnTo.pointId}`)?.focus({ preventScroll: true });
      landScrollTop(returnTo.scrollY);
    } else {
      restoreScroll();
    }
  }, [renamedQuery, restoreScroll, returnTo, setFilters]);

  if (!points.length) {
    return (
      <EmptyState
        title="Aún no tienes puntos de venta"
        subtitle="Un punto de venta es un mostrador o vitrina donde dejas mercancía. Crea el primero y dale su surtido inicial."
        action={<Button onClick={onCreate}>Crear el primer punto</Button>}
      />
    );
  }

  const visiblePoints = points.filter((point) => looseText(point.name).includes(query));

  return (
    <>
      <TextField id={LIST_SEARCH_ID} label="Buscar puntos" value={filters.query} onChange={(event) => setFilters({ query: event.target.value })} />
      {visiblePoints.length === 0 && <EmptyState title="No hay coincidencias" subtitle="Prueba con otro nombre." />}
      {visiblePoints.map((point) => {
        const summary = summaries.get(point.id);
        return (
          <Card key={point.id} className="space-y-2">
            <Button
              variant="ghost"
              className="flex w-full flex-wrap items-baseline justify-between gap-2 text-left"
              id={`open-point-${point.id}`}
              onClick={() => onOpen(point.id)}
            >
              <span className="font-semibold text-ink">{point.name}</span>
              <span className="text-sm text-on-surface-soft">
                {summary ? `${summary.units} piezas` : "Sin mercancía"}
              </span>
            </Button>
            {summary && (
              <div className="grid grid-cols-2 gap-2 text-sm">
                <p className="text-on-surface-soft">
                  Valor al precio marcado: <span className="font-semibold text-on-surface"><Money exact amount={pesos(summary.markedValueCents)} /></span>
                </p>
                <p className="text-on-surface-soft">
                  Valor al costo: <span className="font-semibold text-on-surface"><Money exact amount={pesos(summary.costValueCents)} /></span>
                  {summary.pendingCostUnits > 0 ? ` (${summary.pendingCostUnits} con costo pendiente)` : ""}
                </p>
              </div>
            )}
          </Card>
        );
      })}
    </>
  );
}

export function PointsOfSaleScreen({ openPointId }: { openPointId: string | null }) {
  const {
    state,
    activeStore,
    authUser,
    savePoint,
    renamePoint,
    updatePointCommission,
    convertOrderToFirstSurtido,
    registerPointCut,
    managePointOperationIntent,
    registerPointCutPayment,
    withdrawFromPoint,
    annulPointCut,
    correctPointCut,
    deliverPointExhibitors,
    confirmExhibitorCost: confirmExhibitorCostCall,
    withdrawPointExhibitors,
  } = useStore();
  const intentManagerRef = useRef(managePointOperationIntent);
  intentManagerRef.current = managePointOperationIntent;
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const creationAttempt = useRef<PointOfSale | null>(null);
  const [name, setName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Keep the opening context for native Back/Forward until a new point is opened from the list.
  const listReturn = useRef<PointListReturn | null>(null);
  // #574: search the open ficha's entries by product or variant.
  const [surtidoOrder, setSurtidoOrder] = useState<Order | null>(null);
  const [pickingOrder, setPickingOrder] = useState(false);
  const [physicalDate, setPhysicalDate] = useState(todayIso());
  const [conversionError, setConversionError] = useState<string | null>(null);
  // #568 (contrato 28-nov): Fer's explicit confirmation that every piece of
  // the picked order stayed at the point to sell later. Only asked (and only
  // sent) when the order carries a delivery ledger; reset on every pick so a
  // previous confirmation never leaks into a new preview.
  const [piecesStayed, setPiecesStayed] = useState(false);
  // #597/#598: inventory selection is the only capture for cut and withdrawal.
  // #524: per-row sold quantities, write-off rows, live plan.
  const [cutOpen, setCutOpen] = useState(false);
  // #581: «Editar punto» — the rename travels with the current rules (same
  // point, same stock/movements; a name change produces no new amounts).
  const [editingPoint, setEditingPoint] = useState<{ id: string; expectedName: string } | null>(null);
  const [editName, setEditName] = useState("");
  // A refusal is the only explanation of these dialogs, so it is read inside them.
  const [editError, setEditError] = useState<string | null>(null);
  const createNameRef = useRef<HTMLInputElement>(null);
  const editNameRef = useRef<HTMLInputElement>(null);
  // A refusal drops the focus when the saving button disables: send it back to
  // the name, where the operator corrects it.
  useEffect(() => {
    if (createError) createNameRef.current?.focus();
  }, [createError]);
  useEffect(() => {
    if (editError) editNameRef.current?.focus();
  }, [editError]);
  const [selection, setSelection] = useState<PointSelection | null>(null);
  const [hasInventorySelection, setHasInventorySelection] = useState(false);
  const [pendingExit, setPendingExit] = useState<{ kind: "button" } | { kind: "path"; path: string } | { kind: "back" } | null>(null);
  const hasInventorySelectionRef = useRef(false);
  const [selectionClearSignal, setSelectionClearSignal] = useState(0);
  const [confirmEntries, setConfirmEntries] = useState<PointEntry[]>([]);
  const [cutObservations, setCutObservations] = useState("");
  const [cutDate, setCutDate] = useState(todayIso());
  const [commissionPct, setCommissionPct] = useState<string>("");
  const [commissionTouched, setCommissionTouched] = useState(false);
  const [recoveredAttempts, setRecoveredAttempts] = useState<RecoveredPointAttempts>({});
  const [recoveryLoading, setRecoveryLoading] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [payingCorte, setPayingCorte] = useState<string | null>(null);
  // #524/#569 manual movements: warehouse → point (stocking) lives in
  // StockPointDialog; point → warehouse (retreat) stays here.
  const [stocking, setStocking] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  // #524 annulment: the latest unpaid corte, with the open-month check.
  const [historyPeriod, setHistoryPeriod] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  // #599 UX-01: only the cortes that still await their cobro (the frequent task).
  const [pendingOnly, setPendingOnly] = useState(false);
  const [detailCutId, setDetailCutId] = useState<string | null>(null);
  const [editingCommission, setEditingCommission] = useState<PointOfSale | null>(null);
  const [suggestedRateText, setSuggestedRateText] = useState("");
  // #599: the save's refusal is read inside the dialog, never in a floating toast.
  const [commissionError, setCommissionError] = useState<string | null>(null);
  const [annulling, setAnnulling] = useState<string | null>(null);
  const [annulMotive, setAnnulMotive] = useState("");
  // #594: a refusal reads INSIDE its dialog (the floating notice stays under the veil).
  const [annulError, setAnnulError] = useState<string | null>(null);
  const [sealedPeriods, setSealedPeriods] = useState<Set<string>>(new Set());
  // #583 correction: the dialog recovers the corte's own capture (per-row
  // sold quantities + bajas), shows the effect before confirming and keeps
  // everything if the replacement fails.
  const [correcting, setCorrecting] = useState<string | null>(null);
  const [correctQtyByRow, setCorrectQtyByRow] = useState<Record<string, string>>({});
  const [correctBajas, setCorrectBajas] = useState<Array<{ rowKey: string; qty: string; reason: string }>>([]);
  const [correctQuery, setCorrectQuery] = useState("");
  const [correctRateText, setCorrectRateText] = useState("");
  // #599 (PO, 30 Nov): the operator typed in the percent field of THIS
  // correction. Until then the corte's stored rate is kept — read by the
  // preview and by the callable alike, never the percent re-parsed from the
  // field (a stored 19.899999…% shows as 19.9%, which is another exact value).
  const [correctRateTouched, setCorrectRateTouched] = useState(false);
  const [correctMotive, setCorrectMotive] = useState("");
  const [correctObservations, setCorrectObservations] = useState("");
  const [correctError, setCorrectError] = useState<string | null>(null);
  const [correctIntentId, setCorrectIntentId] = useState("");
  const [payDate, setPayDate] = useState(todayIso());
  const [payMethod, setPayMethod] = useState<"cash" | "transfer">("cash");
  // #524 Exhibidores: the ficha's tab + delivery/cost/withdrawal capture.
  const [pointTab, setPointTab] = useState<"mercancia" | "cortes" | "exhibidores">("mercancia");
  // #597: «Vendidas» lands on Cortes with EVERY cut that sold that variety
  // marked — the list names neither product nor pieces by itself. A mark
  // leaves when the operator acts on its cut; all of them leave with the tab.
  const [cutMark, setCutMark] = useState<{ productId: string; variantId?: string; label: string; acted: string[] } | null>(null);
  useEffect(() => { if (pointTab !== "cortes") setCutMark(null); }, [pointTab]);
  const [delivering, setDelivering] = useState(false);
  const [exhibDate, setExhibDate] = useState(todayIso());
  const [exhibOpening, setExhibOpening] = useState(false);
  const [exhibLines, setExhibLines] = useState<Array<{ key: string; name: string; qty: string; cost: string }>>([
    { key: uid("exl"), name: "", qty: "", cost: "" },
  ]);
  const [deliverIntentId, setDeliverIntentId] = useState("");
  const [confirmingCostKey, setConfirmingCostKey] = useState<string | null>(null);
  const [confirmCostValue, setConfirmCostValue] = useState("");
  const [withdrawingExhibitors, setWithdrawingExhibitors] = useState(false);
  const [exhibWithdrawDate, setExhibWithdrawDate] = useState(todayIso());
  const [exhibWithdrawQty, setExhibWithdrawQty] = useState<Record<string, string>>({});
  const [exhibWithdrawIntentId, setExhibWithdrawIntentId] = useState("");

  const storeId = activeStore?.id ?? "";
  const listScope = JSON.stringify(["points", authUser?.uid ?? "", storeId]);
  // After a reload the in-memory opening context is gone, but the list entry in
  // the history still says this ficha was opened from the list: «Volver» can
  // at least land the focus on the search.
  useEffect(() => {
    if (listReturn.current === null && window.history.state?.fromPointList && openPointId !== null) {
      listReturn.current = { scope: listScope, pointId: "", scrollY: 0, focusId: LIST_SEARCH_ID };
    }
    // Mount only: later contexts come from opening points.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const points = useMemo(
    () => state.points.filter((p) => p.storeId === storeId && p.active),
    [state.points, storeId]
  );
  const summaries = useMemo(
    () => pointSummaries(state.pointEntries.filter((e) => e.storeId === storeId)),
    [state.pointEntries, storeId]
  );

  const openPoint = points.find((p) => p.id === openPointId) ?? null;
  useEffect(() => {
    if (!openPoint || !authUser?.uid) {
      setRecoveredAttempts({});
      setRecoveryError(null);
      setRecoveryLoading(false);
      return;
    }
    let active = true;
    setRecoveryLoading(true);
    setRecoveryError(null);
    Promise.all([
      intentManagerRef.current({ action: "load", storeId, pointId: openPoint.id, kind: "cut" }),
      intentManagerRef.current({ action: "load", storeId, pointId: openPoint.id, kind: "withdraw" }),
    ]).then(([cut, withdraw]) => {
      if (!active) return;
      const cutPayload = cut.intent?.payload as RegisterPointCutParams | undefined;
      const withdrawPayload = withdraw.intent?.payload as WithdrawFromPointParams | undefined;
      setRecoveredAttempts({
        ...(cutPayload?.intentId ? { cut: cutPayload } : {}),
        ...(withdrawPayload?.intentId ? { withdraw: withdrawPayload } : {}),
      });
    }).catch(() => {
      if (active) setRecoveryError("No se pudo comprobar si quedó pendiente una operación anterior. Reintenta antes de iniciar otra.");
    }).finally(() => {
      if (active) setRecoveryLoading(false);
    });
    return () => { active = false; };
  }, [authUser?.uid, openPoint?.id, storeId]);
  const detailPointId = openPoint?.id;
  // #574: the ficha opens from its start, with the focus on its heading,
  // whatever position the list was in (the list itself lands back via PointsList).
  useEffect(() => {
    if (!detailPointId) return;
    document.getElementById(`point-detail-${detailPointId}`)?.focus({ preventScroll: true });
    return landScrollTop(0);
  }, [detailPointId]);

  const openSummary = openPoint ? summaries.get(openPoint.id) ?? null : null;
  const pointEntries = useMemo(
    () =>
      openPoint
        ? state.pointEntries
            .filter((e) => e.pointId === openPoint.id)
            .sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.createdAt.localeCompare(b.createdAt))
        : [],
    [state.pointEntries, openPoint]
  );


  const pointRate = openPoint?.commissionRate ?? 0.2;
  const suggestedCommission = commissionPercentText(pointRate, openPoint?.commissionRateDecimal);
  // #598: the field decides. EMPTY is "use the point's suggestion"; a text that
  // is not a rate is an error that blocks the cut — it never falls back to a
  // rate the operator did not type (#524: the rate is confirmed per corte).
  // One reading path (#599): the exact decimal the server will multiply by.
  const commission = readCommission(commissionPct);
  const commissionInvalid = commission.kind === "invalid";
  // A typed text that is not a rate leaves NO rate: the cut cannot fall back to the suggestion.
  const savedSuggestedRate = openPoint?.commissionRate === undefined
    ? commissionFromPercent(suggestedCommission)
    : (() => {
        const stored = storedCommissionRate(openPoint);
        return stored === null ? null : { rate: Number(stored), decimal: String(stored) };
      })();
  const cutRate = commission.kind === "invalid"
    ? null
    : commission.kind === "rate" && commissionTouched ? commissionFromPercent(commissionPct) : savedSuggestedRate;

  const cutLines = useMemo(() => (selection?.lines ?? []).map(({ quantity, ...line }) => ({
    ...line, soldQty: quantity,
  })), [selection]);
  // #599: the rate reaches the plan as its exact decimal text. A typed text that
  // is not a rate leaves NO rate for the cut, so nothing can be confirmed with
  // it (#598); the summary keeps the figures that do not depend on the rate and
  // dashes the rest, computed on the suggestion only to hold the layout.
  const summaryRate = cutRate ?? savedSuggestedRate;

  // The point's price level drives every suggested label price (#569: the
  // stocking dialog resolves each variant's own/shared price with it).
  const tierId = openPoint?.priceTierId ?? activeStore?.defaultTierId ?? "t_retail";

  const pointOperations = useMemo(
    () =>
      openPoint
        ? state.pointOperations
            .filter((op) => op.pointId === openPoint.id)
            .sort((a, b) => (b.confirmedAt ?? "").localeCompare(a.confirmedAt ?? ""))
        : [],
    [state.pointOperations, openPoint]
  );

  // #524 Exhibidores: this point's fixture registry — summaries, row groups
  // and the withdrawal history all derive from the piece docs.
  const pointExhibitorPieces = useMemo(
    () => (openPoint ? state.pointExhibitors.filter((piece) => piece.pointId === openPoint.id) : []),
    [state.pointExhibitors, openPoint]
  );
  const exhibitorTotals = useMemo(() => exhibitorSummary(pointExhibitorPieces), [pointExhibitorPieces]);
  const exhibitorGroups = useMemo(() => groupExhibitorsByLine(pointExhibitorPieces), [pointExhibitorPieces]);
  const assignedExhibitorGroups = useMemo(
    () => exhibitorGroups.filter((group) => group.pieces.some((piece) => piece.withdrawnAt === undefined)),
    [exhibitorGroups]
  );
  const assignedExhibitorCount = useMemo(
    () => pointExhibitorPieces.filter((piece) => piece.withdrawnAt === undefined).length,
    [pointExhibitorPieces]
  );
  const withdrawnExhibitorPieces = useMemo(
    () =>
      pointExhibitorPieces
        .filter((piece) => piece.withdrawnAt !== undefined)
        .sort((a, b) => (b.withdrawnAt ?? "").localeCompare(a.withdrawnAt ?? "") || a.id.localeCompare(b.id)),
    [pointExhibitorPieces]
  );

  // Delivery dialog plan: filled rows only; the lib rules out bad input and
  // the button waits for a clean verdict (dates included).
  const exhibitorPlan = useMemo(() => {
    if (!delivering) return null;
    const filled = exhibLines
      .filter((line) => line.name.trim() !== "" || line.qty.trim() !== "" || line.cost.trim() !== "")
      .map((line) => {
        const costText = line.cost.trim();
        const cost = costText === "" ? undefined : parseAmount(costText);
        return {
          name: line.name,
          quantity: Number(line.qty),
          ...(cost !== undefined ? { unitCostCents: orderAmountCents(cost, 1) } : {}),
        };
      });
    return { filled, check: exhibitorDeliveryImpediments(filled, exhibDate) };
  }, [delivering, exhibLines, exhibDate]);
  const exhibitorDialogTotal = useMemo(() => {
    if (!exhibitorPlan) return null;
    let cents = 0;
    let pending = 0;
    for (let index = 0; index < exhibitorPlan.filled.length; index += 1) {
      const line = exhibitorPlan.filled[index];
      const qty = Math.max(0, Math.floor(line.quantity));
      if (line.unitCostCents !== undefined) cents += qty * line.unitCostCents;
      else pending += qty;
    }
    return { cents, pending };
  }, [exhibitorPlan]);
  // #583: the ficha's corte registros — every corte of the point, newest
  // first, each identified by date, status and net. Undo actions (corregir /
  // anular) live ON the registro, offered only when the shared eligibility
  // (mirror of the server guard) says the transaction will accept it.
  // #620 r2 (revisión P1): the order follows the EFFECTIVE date the operator
  // READS (newest first — the frequent task is charging/correcting recent
  // cuts), never the confirmation instant: registering a cut effective 20-sep
  // after one effective 26-sep must not invert what she reads.
  const pointCortes = useMemo(() => {
    return pointOperations
      .filter((op) => op.kind === "corte")
      .slice()
      .sort(
        (a, b) =>
          (b.effectiveDate ?? b.confirmedAt ?? "").localeCompare(a.effectiveDate ?? a.confirmedAt ?? "")
          || (b.confirmedAt ?? "").localeCompare(a.confirmedAt ?? "")
          || b.id.localeCompare(a.id)
      );
  }, [pointOperations]);
  const corteReferenceById = useMemo(() => {
    const counts = new Map<string, number>();
    const labels = new Map<string, string>();
    for (const corte of pointCortes) {
      const timestamp = Date.parse(corte.confirmedAt);
      const time = Number.isFinite(timestamp)
        ? new Intl.DateTimeFormat("es-MX", { timeZone: "America/Mexico_City", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(timestamp)
        : "hora no disponible";
      const base = `Corte · ${time}`;
      const index = (counts.get(base) ?? 0) + 1;
      counts.set(base, index);
      labels.set(corte.id, index === 1 ? base : `${base} · ${index}`);
    }
    return labels;
  }, [pointCortes]);
  // #583: the undo motive (anulación o corrección) rides on the evidence op —
  // the registro keeps it consultable next to the corte it rewrote.
  // #599: the history by period — annulled and replaced cortes stay hidden
  // until the operator asks for them (see visibleCortes).
  const historyPeriods = useMemo(() => corteHistoryPeriods(pointCortes), [pointCortes]);
  const historyCuts = useMemo(
    () => visibleCortes(pointCortes, historyPeriod, includeArchived, pendingOnly),
    [pointCortes, historyPeriod, includeArchived, pendingOnly]
  );
  // #599 UX-01: how many cortes of the chosen period still await their cobro —
  // said by «Por cobrar» whether or not the filter is on.
  const pendingCount = useMemo(() => visibleCortes(pointCortes, historyPeriod, false, true).length, [pointCortes, historyPeriod]);
  const detailCut = pointCortes.find((cut) => cut.id === detailCutId) ?? null;
  const entryById = useMemo(() => new Map(pointEntries.map((entry) => [entry.id, entry])), [pointEntries]);
  const undoMotiveByCorte = useMemo(() => {
    const map = new Map<string, string>();
    for (const op of pointOperations) {
      if ((op.kind === "anulacion" || op.kind === "correccion") && op.corteId && op.motive) {
        map.set(op.corteId, op.motive);
      }
    }
    return map;
  }, [pointOperations]);
  // #620 M3: cut rows read their pieces — product and variant resolve from the
  // store's catalog; the point entries carry the fallback label.
  const catalogById = useMemo(() => new Map(state.products.filter((p) => p.storeId === storeId).map((p) => [p.id, p])), [state.products, storeId]);
  const productNameOf = useCallback((productId: string) => catalogById.get(productId)?.name
    ?? pointEntries.find((entry) => entry.productId === productId)?.productName
    ?? "Pieza", [catalogById, pointEntries]);
  const variantLabelOf = useCallback((productId: string, variantId: string) => {
    const product = catalogById.get(productId);
    const color = product?.variants?.find((v) => v.id === variantId)?.color;
    if (color) return color;
    return pointEntries.find((entry) => entry.productId === productId && entry.variantId === variantId)?.variantColor ?? "";
  }, [catalogById, pointEntries]);
  // #620 r2 (UX): a representative collection needs search, a state filter and
  // progressive load — finding a recent cut must not scroll 60 rows.
  const [corteQuery, setCorteQuery] = useState("");
  const [corteStatus, setCorteStatus] = useState<"todos" | "pendiente_de_cobro" | "cobrado" | "anulado">("todos");
  const [corteVisible, setCorteVisible] = useState(20);
  const cortesNavegables = useMemo(() => {
    const needle = corteQuery.trim().toLowerCase();
    return historyCuts.filter((corte) => {
      if (corteStatus !== "todos" && (corte.status ?? "") !== corteStatus) return false;
      if (!needle) return true;
      const piezas = [...(corte.lines ?? [])]
        .filter((line) => line.soldQty > 0)
        .map((line) => {
          const variant = line.variantId ? variantLabelOf(line.productId, line.variantId) : "";
          return `${variant} ${productNameOf(line.productId)}`;
        })
        .join(" ");
      return `${corteReferenceById.get(corte.id) ?? ""} ${formatDate(corte.effectiveDate ?? "")} ${piezas} ${corteStatusLabel(corte)}`.toLowerCase().includes(needle);
    });
  }, [historyCuts, corteQuery, corteStatus, productNameOf, variantLabelOf, corteReferenceById]);
  const correctTarget = pointOperations.find((op) => op.id === correcting) ?? null;
  const correctEligibility = correctTarget && corteUndoImpediments(correctTarget, pointOperations, sealedPeriods);
  const reductionOnly = correctEligibility?.reductionOnly ?? false;
  const originalSaleQty = useMemo(() => {
    const amounts = new Map<string, number>();
    for (const line of correctTarget?.lines ?? []) {
      const key = `${line.productId}|${line.variantId ?? ""}|${line.markedPriceCents}`;
      amounts.set(key, (amounts.get(key) ?? 0) + line.soldQty);
    }
    return amounts;
  }, [correctTarget]);
  // The correction re-captures over the RESTORED availability: what the
  // original corte consumed comes back for its replacement.
  const correctedEntries = useMemo(() => {
    if (!correctTarget) return [];
    const restored = new Map<string, number>();
    for (const group of [...(correctTarget.saleAllocations ?? []), ...(correctTarget.writeOffAllocations ?? [])]) {
      for (const allocation of group.allocations ?? []) {
        restored.set(allocation.entryId, (restored.get(allocation.entryId) ?? 0) + allocation.quantity);
      }
    }
    return pointEntries.map((entry) => ({
      ...entry,
      consumedQty: Math.max(0, entry.consumedQty - (restored.get(entry.id) ?? 0)),
    }));
  }, [correctTarget, pointEntries]);
  const correctRows = useMemo(
    () => correctTarget ? sellableRows(correctedEntries.filter((entry) =>
      entry.entryDate <= (correctTarget.effectiveDate ?? "") ||
      reductionOnly && [...(correctTarget.saleAllocations ?? []), ...(correctTarget.writeOffAllocations ?? [])]
        .some((group) => group.allocations.some((allocation) => allocation.entryId === entry.id))
    )).filter((row) => !reductionOnly ||
      originalSaleQty.has(row.key) ||
      correctTarget.writeOffs?.some((line) => row.key === `${line.productId}|${line.variantId ?? ""}|${line.markedPriceCents}`)
    ) : [],
    [correctTarget, correctedEntries, reductionOnly, originalSaleQty]
  );
  const correctRateChoice = correctionRate(correctRateTouched, correctRateText, correctTarget);
  const correctPlan = useMemo(() => {
    if (!correctTarget || correctRateChoice.rate === null) return null;
    const lines = correctRows
      .map((row) => ({ row, sold: Number(correctQtyByRow[row.key] ?? "") }))
      .filter((item) => Number.isFinite(item.sold) && item.sold > 0)
      .map((item) => ({
        productId: item.row.entry.productId,
        ...(item.row.entry.variantId ? { variantId: item.row.entry.variantId } : {}),
        markedPriceCents: item.row.entry.markedPriceCents,
        soldQty: Math.floor(item.sold),
      }));
    const writeOffs = correctBajas
      .map((baja) => {
        const row = correctRows.find((candidate) => candidate.key === baja.rowKey);
        const qty = Number(baja.qty);
        if (!row || !Number.isFinite(qty) || qty <= 0 || !baja.reason.trim()) return null;
        return {
          productId: row.entry.productId,
          ...(row.entry.variantId ? { variantId: row.entry.variantId } : {}),
          markedPriceCents: row.entry.markedPriceCents,
          qty: Math.floor(qty),
          reason: baja.reason.trim(),
        };
      })
      .filter((writeOff): writeOff is NonNullable<typeof writeOff> => writeOff !== null);
    // #594: the server re-derives a recapture from the entries available on the
    // cut's date; the preview counts that same shelf. A reduction keeps the
    // recorded lots whatever their date.
    return planCorte(correctedEntries, lines, writeOffs, correctRateChoice.rate, reductionOnly ? undefined : correctTarget.effectiveDate);
  }, [correctTarget, correctRows, correctQtyByRow, correctBajas, correctedEntries, correctRateChoice.rate, reductionOnly]);
  const correctHasInput = useMemo(
    () => Object.values(correctQtyByRow).some((value) => Number(value) > 0) || correctBajas.some((baja) => Number(baja.qty) > 0),
    [correctQtyByRow, correctBajas]
  );
  const invalidCorrection = correctRows.some((row) => {
    const amount = Number(correctQtyByRow[row.key] || 0);
    return !Number.isSafeInteger(amount) || amount < 0 ||
      reductionOnly && amount > (originalSaleQty.get(row.key) ?? 0);
  }) || correctBajas.some((baja, index) => {
    const amount = Number(baja.qty || 0);
    return !Number.isSafeInteger(amount) || amount < 0 ||
      reductionOnly && amount > (correctTarget?.writeOffs?.[index]?.qty ?? 0);
  });
  // A reduction cannot add write-offs: the block leaves when the original had none.
  const hidesCorrectBajas = reductionOnly && correctBajas.length === 0;
  const originalPieces = (correctTarget?.lines ?? []).reduce((sum, line) => sum + (line.soldQty ?? 0), 0);
  const originalBajas = (correctTarget?.writeOffs ?? []).reduce((sum, writeOff) => sum + (writeOff.qty ?? 0), 0);
  const correctedPieces = correctPlan
    ? correctPlan.saleAllocations.reduce((sum, group) => sum + group.allocations.reduce((inner, allocation) => inner + allocation.quantity, 0), 0)
    : 0;
  const correctedBajas = correctPlan
    ? correctPlan.writeOffAllocations.reduce((sum, group) => sum + group.allocations.reduce((inner, allocation) => inner + allocation.quantity, 0), 0)
    : 0;
  useEffect(() => {
    if (!openPoint || !storeId) return;
    let alive = true;
    loadClosesForStore(storeId)
      .then((snapshots) => {
        if (alive) setSealedPeriods(new Set(snapshots.map((snapshot) => snapshot.period)));
      })
      .catch(() => {
        if (alive) setSealedPeriods(new Set());
      });
    return () => {
      alive = false;
    };
  }, [openPoint?.id, storeId]);
  // The same shell stays mounted when the browser changes the point route.
  useEffect(() => {
    setEditingPoint(null);
    setEditName("");
    setSelection(null);
    // #599: the commission dialog, the corte detail and the history filter
    // belong to the point they were opened on.
    setEditingCommission(null);
    setCommissionError(null);
    setDetailCutId(null);
    setHistoryPeriod("");
    setIncludeArchived(false);
    setPendingOnly(false);
    setHasInventorySelection(false);
    setPendingExit(null);
    setCorteQuery("");
    setCorteStatus("todos");
    setCorteVisible(20);
    setPointTab("mercancia");
    setCutOpen(false);
    setCommissionPct("");
    setCommissionTouched(false);
    setStocking(false);
    setWithdrawing(false);
    setPickingOrder(false);
    setSurtidoOrder(null);
    setPayingCorte(null);
    setAnnulling(null);
    setCorrecting(null);
    setDelivering(false);
    setConfirmingCostKey(null);
    setWithdrawingExhibitors(false);
    // Captures that otherwise only clear when their dialog confirms.
    setExhibLines([{ key: uid("exl"), name: "", qty: "", cost: "" }]);
    setExhibDate(todayIso());
    setExhibOpening(false);
    setPayMethod("cash");
  }, [openPointId]);
  useEffect(() => {
    hasInventorySelectionRef.current = hasInventorySelection;
  }, [hasInventorySelection]);
  useEffect(() => {
    if (openPointId === null) {
      setRouteGuard(null);
      return;
    }
    setRouteGuard({
      guardedPath: window.location.pathname,
      refuseLeave: () => hasInventorySelectionRef.current,
      onBlocked: (exit) => setPendingExit(exit.nativeBack ? { kind: "back" } : { kind: "path", path: exit.intendedPath }),
    });
    return () => setRouteGuard(null);
  }, [openPointId]);
  // #594: a refusal stays until the operator edits the capture again.
  useEffect(() => { setAnnulError(null); }, [annulMotive]);
  useEffect(() => { setCorrectError(null); }, [correctQtyByRow, correctBajas, correctMotive, correctObservations]);

  const annulTarget = pointOperations.find((op) => op.id === annulling) ?? null;
  const annulEligibility = annulTarget ? corteUndoImpediments(annulTarget, pointOperations, sealedPeriods) : null;
  const annulMonthSealed = annulTarget?.effectiveDate ? sealedPeriods.has(annulTarget.effectiveDate.slice(0, 7)) : false;
  const annulPieces = annulTarget ? annulSummary(annulTarget) : null;
  const payingCorteOp = pointOperations.find((op) => op.id === payingCorte) ?? null;

  if (activeStore?.type !== "inventory_tiered") {
    return (
      <Screen>
        <ScreenHeader title="Puntos de venta" subtitle="Mercancía exhibida en mostradores y vitrinas" />
        <EmptyState
          title="Los puntos de venta usan el inventario de tu tienda"
          subtitle="Esta tienda trabaja bajo pedido, sin existencias. Los puntos de venta están disponibles para tiendas de inventario y precios."
        />
      </Screen>
    );
  }

  function openPointById(id: string, focusId?: string) {
    if (openPointId === null) {
      listReturn.current = {
        scope: listScope,
        pointId: id,
        scrollY: window.scrollY,
        originalName: points.find((point) => point.id === id)?.name,
        // Set only when the ficha was opened from somewhere else than its card.
        ...(focusId ? { focusId } : {}),
      };
    }
    const fromPointList = openPointId === null || window.history.state?.fromPointList === true;
    navigate(`/ventas/puntos/${encodeURIComponent(id)}`, { fromPointList }, openPointId !== null);
  }

  function backToPoints() {
    if (window.history.state?.fromPointList) window.history.back();
    else {
      // No list context (direct link or a point of another store): the list
      // lands on its search instead of leaving the focus on the document.
      listReturn.current = { scope: listScope, pointId: "", scrollY: 0, focusId: LIST_SEARCH_ID };
      navigate("/ventas/puntos");
    }
  }

  function requestBackToPoints() {
    if (hasInventorySelection) {
      setPendingExit({ kind: "button" });
      return;
    }
    backToPoints();
  }

  function confirmDiscardAndLeave() {
    const exit = pendingExit;
    setPendingExit(null);
    hasInventorySelectionRef.current = false;
    setHasInventorySelection(false);
    setSelection(null);
    setSelectionClearSignal((signal) => signal + 1);
    if (exit?.kind === "path") navigate(exit.path, {}, false, true);
    else if (exit?.kind === "back") window.history.back();
    else backToPoints();
  }

  function closeCreation() {
    if (busy) return;
    creationAttempt.current = null;
    setCreating(false);
    setName("");
    setCreateError(null);
  }

  async function createPoint() {
    const clean = name.trim();
    if (busy || !hasVisibleText(name) || !storeId) return;
    const attempt = creationAttempt.current;
    setBusy(true);
    try {
      const now = new Date().toISOString();
      const point: PointOfSale = attempt?.name === clean && attempt.storeId === storeId ? attempt : {
        id: `${storeId}__${uid("point")}`,
        storeId,
        name: clean,
        // Pilot defaults (issue #524): Regular level and 20% commission,
        // confirmed per corte; editable in a later settings cut. Canonical
        // fallback keeps "Regular" even when the store never saved tiers.
        priceTierId: tiersForStore(activeStore).find((t) => t.id === REGULAR_TIER_ID)?.id,
        commissionRate: 0.2,
        active: true,
        createdAt: now,
        updatedAt: now,
      };
      creationAttempt.current = point;
      await savePoint(point);
      creationAttempt.current = null;
      toast.success(`Punto «${clean}» creado.`);
      setCreating(false);
      setName("");
      openPointById(point.id, "points-create");
    } catch (error) {
      setCreateError(pointIdentityRefusal(error, "No se pudo crear el punto de venta. Intenta de nuevo."));
    } finally {
      setBusy(false);
    }
  }

  const [orderQuery, setOrderQuery] = useState("");
  // The order search is a capture too: it belongs to the point being served.
  useEffect(() => {
    setOrderQuery("");
  }, [openPointId]);
  // #524 review (Mayor 1): candidates are the OPEN confirmed orders, newest
  // first, with a search — never an arbitrary cap over a set that grows with
  // every conversion (the 1.11.0 class of defect). #568 (contrato 28-nov):
  // «Entregado» orders join the list — the Pedidos flow flips the status when
  // the last piece is registered, and such an order can still be the first
  // surtido when Fer confirms the pieces stayed at the point.
  const candidateOrders = useMemo(() => {
    if (surtidoOrder !== null || !openPoint) return [];
    const needle = orderQuery.trim().toLowerCase();
    return state.orders
      .filter(
        (o) =>
          o.storeId === storeId &&
          (o.orderStatus === "confirmed" || o.orderStatus === "delivered") &&
          !o.convertedToPointId
      )
      .filter(
        (o) =>
          needle === "" ||
          (o.customerName ?? "").toLowerCase().includes(needle) ||
          orderReference(o.id).toLowerCase().includes(needle)
      )
      .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  }, [surtidoOrder, openPoint, state.orders, storeId, orderQuery]);

  // One intent per (order, dialog) selection: a retry after a lost response
  // keeps the SAME id so the callable can answer alreadyConverted instead of
  // bouncing with "ya fue convertido".
  const [intentId, setIntentId] = useState("");
  // #524 M1 (QA 25-nov): the SAME discipline for every money/stock operation.
  // Only a CONFIRMED outcome (applied or already-applied) retires it — the
  // next session mints a fresh one. Editing between attempts keeps the
  // intent: if the lost attempt committed, the retry refuses (never
  // double-applies). The corte and the retiro follow the same discipline
  // through their attempts (see below).
  const [payIntentId, setPayIntentId] = useState("");
  const [annulIntentId, setAnnulIntentId] = useState("");
  // #597/#598: here the selection IS the capture, so the intent is minted at
  // the FIRST «Registrar corte» / «Retirar al almacén» of a selection and
  // retires only on a CONFIRMED outcome (applied or already applied) or when
  // the operator discards the selection («Cancelar operación», «Limpiar»).
  // «Volver a selección» and the edits in between keep it: a retry after a
  // lost response answers already-registered instead of applying twice. The
  // dialog's date, rate and observations belong to the attempt too.
  const [cutAttempt, setCutAttempt] = useState<OperationAttempt | null>(null);
  const [withdrawAttempt, setWithdrawAttempt] = useState<OperationAttempt | null>(null);
  const recoveryBlocksOperations = recoveryLoading || recoveryError !== null || Boolean(recoveredAttempts.cut || recoveredAttempts.withdraw);
  // A confirmation is bound to the inventory assignment the operator reviewed.
  // The live projection is checked separately and must be explicitly reviewed
  // before a changed FIFO assignment can be confirmed.
  const cutValidationEntries = cutAttempt?.reviewedEntries || cutAttempt?.snapshot ? confirmEntries : pointEntries;
  const cutPlan = useMemo(() => cutOpen
    ? planCorte(cutValidationEntries, cutLines, selection?.writeOffs ?? [], summaryRate?.decimal ?? "", cutDate)
    : null, [cutOpen, cutDate, cutLines, selection?.writeOffs, cutValidationEntries, summaryRate?.decimal]);
  const cutAllocationChanged = useMemo(() => {
    // A retry of an unknown outcome must ask the server about the exact same
    // intent first; the callable checks an already-written cut before stock.
    if (!cutOpen || !cutPlan || cutAttempt?.snapshot) return false;
    const livePlan = planCorte(pointEntries, cutLines, selection?.writeOffs ?? [], summaryRate?.decimal ?? "", cutDate);
    const key = (groups: typeof cutPlan.saleAllocations) => JSON.stringify(groups.map((group) => [
      group.lineIndex, group.allocations.map(({ entryId, quantity }) => [entryId, quantity]),
    ]));
    return JSON.stringify(livePlan.errors) !== JSON.stringify(cutPlan.errors) || key(livePlan.saleAllocations) !== key(cutPlan.saleAllocations) ||
      key(livePlan.writeOffAllocations) !== key(cutPlan.writeOffAllocations);
  }, [cutOpen, cutPlan, cutAttempt?.snapshot, pointEntries, cutLines, selection?.writeOffs, summaryRate?.decimal, cutDate]);
  const withdrawal = useMemo(() => (withdrawing ? selection?.dimensions ?? [] : []).map((dimension) => {
    const withdrawalEntries = withdrawAttempt?.snapshot ? confirmEntries : pointEntries;
    const entries = withdrawalEntries.filter((entry) =>
      entry.productId === dimension.productId && entry.variantId === dimension.variantId);
    const { allocations, shortUnits } = consumeFromEntries(entries, dimension.quantity);
    const available = entries.reduce((sum, entry) => sum + entry.quantity - entry.consumedQty, 0);
    const product = state.products.find((item) => item.id === dimension.productId && item.storeId === storeId);
    const warehouse = dimension.variantId
      ? product?.variants?.find((variant) => variant.id === dimension.variantId)?.quantityOnHand
      : product?.quantityOnHand;
    return { dimension, entries, allocations, shortUnits, available, warehouse };
  }), [withdrawing, selection, confirmEntries, withdrawAttempt?.snapshot, pointEntries, state.products, storeId]);
  // #605 (H2): the retiro is ONE Firestore transaction — one write per
  // distinct product doc, one per consumed entry, the operation doc. What
  // the engine would abort mid-flight is refused here, in Spanish, with the
  // way out (the server enforces the same figure; see firestoreBudget.mjs).
  const withdrawTooLargeToCommit = useMemo(() => {
    if (!withdrawing) return false;
    const products = new Set<string>();
    const touchedEntries = new Set<string>();
    for (const row of withdrawal) {
      products.add(row.dimension.productId);
      for (const allocation of row.allocations) touchedEntries.add(allocation.entryId);
    }
    return withdrawTooLarge(products.size, touchedEntries.size);
  }, [withdrawing, withdrawal]);
  // An attempt belongs to the point being served. This state is declared after
  // the early return of «bajo pedido» stores, so it resets in its own effect.
  // #605 (H1): an attempt whose outcome is unknown survives even switching
  // points — parked per point and restored (detached: its selection is gone,
  // its intent is not) when the ficha reopens. Known outcomes start clean;
  // the parked map only ever holds reviewable unknowns.
  const parkedAttemptsRef = useRef(new Map<string, { cut?: OperationAttempt; withdraw?: OperationAttempt }>());
  const servedPointRef = useRef<string | null>(openPointId);
  function clearParkedAttempt(pointId: string, kind: "cut" | "withdraw") {
    const parked = parkedAttemptsRef.current.get(pointId);
    if (!parked) return;
    delete parked[kind];
    if (!parked.cut && !parked.withdraw) parkedAttemptsRef.current.delete(pointId);
    else parkedAttemptsRef.current.set(pointId, parked);
  }
  useEffect(() => {
    const from = servedPointRef.current;
    if (from === openPointId) return;
    servedPointRef.current = openPointId;
    if (from) {
      const slot = parkedAttemptsRef.current.get(from) ?? {};
      if (cutAttempt?.snapshot) slot.cut = cutAttempt;
      if (withdrawAttempt?.snapshot) slot.withdraw = withdrawAttempt;
      if (slot.cut || slot.withdraw) parkedAttemptsRef.current.set(from, slot);
    }
    const parked = openPointId ? parkedAttemptsRef.current.get(openPointId) : undefined;
    setCutAttempt(parked?.cut ? { ...parked.cut, detached: true, discarded: true } : null);
    setWithdrawAttempt(parked?.withdraw ? { ...parked.withdraw, detached: true, discarded: true } : null);
    // Attempts are read as of the switch; they only change by user action or here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPointId]);
  // A refusal is the only explanation of these dialogs, so it is read inside
  // them: the floating notice stays under the dialog's veil.
  const [cutError, setCutError] = useState<string | null>(null);
  const [cutReviewNote, setCutReviewNote] = useState<string | null>(null);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const cutErrorRef = useRef<HTMLParagraphElement>(null);
  const withdrawErrorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (cutError) cutErrorRef.current?.focus();
  }, [cutError]);
  useEffect(() => {
    if (withdrawError) withdrawErrorRef.current?.focus();
  }, [withdrawError]);
  const previewEntries = useMemo(
    () =>
      surtidoOrder && openPoint
        ? buildFirstSurtidoFromOrder(surtidoOrder, state.products.filter((p) => p.storeId === storeId), physicalDate)
        : [],
    [surtidoOrder, openPoint, state.products, storeId, physicalDate]
  );
  // #568 (contrato 28-nov): the preview asks for the destination confirmation
  // exactly when the order carries delivery evidence.
  // #568 r2: delivered WITHOUT a ledger needs the confirmation too.
  const needsPiecesStayed = (surtidoOrder?.deliveries ?? []).length > 0 || surtidoOrder?.orderStatus === "delivered";
  const conversionCheck = surtidoOrder
    ? orderConversionImpediments(surtidoOrder, state.products.filter((product) => product.storeId === storeId), {
        physicalDate,
        sealedPeriods,
        piecesStayedAtPoint: needsPiecesStayed ? piecesStayed : true,
      })
    : null;
  const conversionReason = conversionCheck?.reasons[0] ?? conversionCheck?.lineIssues[0]?.reason ?? null;

  async function confirmConversion() {
    if (!surtidoOrder || !openPoint) return;
    // Concurrent surtido guard: if entries arrived meanwhile (another tab or
    // operadora), stop and say so — never stack two "first" surtidos.
    if (state.pointEntries.some((e) => e.pointId === openPoint.id)) {
      toast.error("Este punto ya recibió mercancía mientras revisabas; revisa su ficha.");
      setSurtidoOrder(null);
      setPickingOrder(false);
      return;
    }
    if (!isRealDate(physicalDate)) {
      setConversionError("La fecha física de entrega no es una fecha real.");
      return;
    }
    // #568 (contrato 28-nov): a ledger on the order means the delivered
    // quantities alone prove nothing — the save carries Fer's explicit
    // confirmation or it does not happen at all.
    const hasDeliveryLedger = (surtidoOrder.deliveries ?? []).length > 0;
    // #568 r2: «Entregado» sin registro de entregas tampoco prueba destino —
    // la confirmación explícita se exige igual (hallazgo Testing 2-dic).
    const needsStayConfirmation = hasDeliveryLedger || surtidoOrder.orderStatus === "delivered";
    if (needsStayConfirmation && !piecesStayed) {
      setConversionError("Confirma que todas las piezas quedaron en este punto para venderse después.");
      return;
    }
    const currentCheck = orderConversionImpediments(surtidoOrder, state.products.filter((product) => product.storeId === storeId), {
      physicalDate,
      sealedPeriods,
      piecesStayedAtPoint: needsStayConfirmation ? piecesStayed : true,
    });
    if (!currentCheck.canConvert) {
      setConversionError(currentCheck.reasons[0] ?? currentCheck.lineIssues[0]?.reason ?? "El pedido requiere revisión antes de convertirlo.");
      return;
    }
    setConversionError(null);
    setBusy(true);
    try {
      const result = await convertOrderToFirstSurtido({
        storeId,
        pointId: openPoint.id,
        orderId: surtidoOrder.id,
        physicalDate,
        intentId,
        ...(needsStayConfirmation ? { piecesStayedAtPoint: true } : {}),
      });
      toast.success(
        result.converted
          ? `Surtido inicial listo: ${result.entryCount} entradas, ${result.units} piezas en ${openPoint.name}.`
          : "Este pedido ya estaba convertido; no se hizo ningún cambio."
      );
      setSurtidoOrder(null);
      setPickingOrder(false);
    } catch (error) {
      // The callable re-validates authoritatively; its Spanish message names
      // the real impediment — surface it inside the open dialog, never behind its veil.
      setConversionError(error instanceof Error ? error.message : "No se pudo convertir el pedido.");
    } finally {
      setBusy(false);
    }
  }

  /** #598: after «Volver a selección», reopen the SAME attempt with what the
   * operator reviewed then — whatever the stock did meanwhile. Confirming
   * sends that intention again, so the server answers about it (already
   * registered, or a stated refusal) instead of writing a second time. */
  function reviewCutAttempt() {
    if (!cutAttempt || (!cutAttempt.snapshot && !cutAttempt.reconciliationRequired)) return;
    setSelection(cutAttempt.selection ?? null);
    setConfirmEntries(cutAttempt.snapshot ?? pointEntries);
    if (cutAttempt.cutDate !== undefined) setCutDate(cutAttempt.cutDate);
    if (cutAttempt.commissionPct !== undefined) {
      setCommissionPct(cutAttempt.commissionPct);
      setCommissionTouched(cutAttempt.commissionTouched === true);
    }
    if (cutAttempt.observations !== undefined) setCutObservations(cutAttempt.observations);
    setCutError(null);
    setCutOpen(true);
  }
  function reviewWithdrawAttempt() {
    if (!withdrawAttempt || (!withdrawAttempt.snapshot && !withdrawAttempt.reconciliationRequired)) return;
    setSelection(withdrawAttempt.selection ?? null);
    setConfirmEntries(withdrawAttempt.snapshot ?? pointEntries);
    setWithdrawError(null);
    setWithdrawing(true);
  }

  function startNewCutAfterMismatch() {
    if (!cutAttempt?.reconciliationRequired || !cutAttempt.previousOperation) return;
    setCutAttempt({ intentId: uid(), snapshot: null, previousOperation: cutAttempt.previousOperation });
    setConfirmEntries(pointEntries);
    setCutError(null);
  }

  function startNewWithdrawAfterMismatch() {
    if (!withdrawAttempt?.reconciliationRequired || !withdrawAttempt.previousOperation) return;
    setWithdrawAttempt({ intentId: uid(), snapshot: null, previousOperation: withdrawAttempt.previousOperation });
    setConfirmEntries(pointEntries);
    setWithdrawError(null);
  }

  /** #598: the attempts without an answer, once their dialogs are closed. */
  function pendingAttemptNotices() {
    return (
      <>
        {recoveryError && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-on-surface">
            <p role="alert" className="min-w-0 flex-1">{recoveryError}</p>
            <Button size="sm" variant="secondary" disabled={recoveryLoading} onClick={() => void reloadRecoveredAttempts()}>
              Reintentar comprobación
            </Button>
          </div>
        )}
        {recoveredAttempts.cut && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-on-surface">
            <p role="status" className="min-w-0 flex-1">Hay un corte anterior cuya respuesta no llegó. Se comprobará la misma captura antes de permitir otra.</p>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void retryRecoveredCut()}>
              Comprobar corte anterior
            </Button>
          </div>
        )}
        {recoveredAttempts.withdraw && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-on-surface">
            <p role="status" className="min-w-0 flex-1">Hay un retiro anterior cuya respuesta no llegó. Se comprobará la misma captura antes de permitir otro.</p>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void retryRecoveredWithdraw()}>
              Comprobar retiro anterior
            </Button>
          </div>
        )}
        {cutAttempt?.snapshot && !cutOpen && <PendingAttemptNotice what="corte" onReview={reviewCutAttempt} />}
        {withdrawAttempt?.snapshot && !withdrawing && <PendingAttemptNotice what="retiro" onReview={reviewWithdrawAttempt} />}
        {cutAttempt?.reconciliationRequired && !cutOpen && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-on-surface">
            <p role="status" className="min-w-0 flex-1">El corte {cutAttempt.previousOperation?.id} ya se registró; la captura nueva no se aplicó.</p>
            <Button size="sm" variant="secondary" onClick={reviewCutAttempt}>Revisar captura</Button>
          </div>
        )}
        {withdrawAttempt?.reconciliationRequired && !withdrawing && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-on-surface">
            <p role="status" className="min-w-0 flex-1">El retiro {withdrawAttempt.previousOperation?.id} ya se registró; la captura nueva no se aplicó.</p>
            <Button size="sm" variant="secondary" onClick={reviewWithdrawAttempt}>Revisar captura</Button>
          </div>
        )}
      </>
    );
  }

  async function saveSuggestedCommission() {
    const rate = commissionFromPercent(suggestedRateText);
    if (!editingCommission || !rate || busy) return;
    setBusy(true);
    try {
      await updatePointCommission(editingCommission, rate);
      setEditingCommission(null);
      toast.success("Comisión del punto actualizada.");
    } catch (error) {
      // The adapter's own refusal names what to do; anything else (Firestore,
      // network) arrives in English and gets the generic explanation.
      setCommissionError(error instanceof PointCommissionRefusal
        ? error.message
        : "No se pudo guardar la comisión. Intenta de nuevo.");
    } finally {
      setBusy(false);
    }
  }

  async function reloadRecoveredAttempts() {
    if (!openPoint) return;
    setRecoveryLoading(true);
    setRecoveryError(null);
    try {
      const [cut, withdraw] = await Promise.all([
        managePointOperationIntent({ action: "load", storeId, pointId: openPoint.id, kind: "cut" }),
        managePointOperationIntent({ action: "load", storeId, pointId: openPoint.id, kind: "withdraw" }),
      ]);
      const cutPayload = cut.intent?.payload as RegisterPointCutParams | undefined;
      const withdrawPayload = withdraw.intent?.payload as WithdrawFromPointParams | undefined;
      setRecoveredAttempts({
        ...(cutPayload?.intentId ? { cut: cutPayload } : {}),
        ...(withdrawPayload?.intentId ? { withdraw: withdrawPayload } : {}),
      });
    } catch {
      setRecoveryError("No se pudo comprobar si quedó pendiente una operación anterior. Reintenta antes de iniciar otra.");
    } finally {
      setRecoveryLoading(false);
    }
  }

  async function clearStoredIntent(kind: "cut" | "withdraw", intentId: string) {
    if (!openPoint) return;
    try {
      await managePointOperationIntent({ action: "clear", storeId, pointId: openPoint.id, kind, intentId });
    } catch {
      // A leftover record only causes a safe idempotent retry after reload.
    }
  }

  async function retryRecoveredCut() {
    const payload = recoveredAttempts.cut;
    if (!payload) return;
    setBusy(true);
    setRecoveryError(null);
    try {
      const result = await registerPointCut(payload);
      if (result.intentMismatch) {
        toast.error("El servidor encontró otra captura con esta intención. Revisa Cortes antes de iniciar una operación nueva.");
      } else {
        toast.success(result.registered ? "Corte anterior registrado." : "El corte anterior ya estaba registrado.");
      }
      await clearStoredIntent("cut", payload.intentId);
      setRecoveredAttempts((current) => ({ ...current, cut: undefined }));
      if (!result.intentMismatch) setSelectionClearSignal((counter) => counter + 1);
    } catch (error) {
      if (outcomeIsUnknown(error)) {
        setRecoveryError("La respuesta sigue sin confirmarse. Conservamos la misma captura para volver a comprobarla.");
      } else {
        await clearStoredIntent("cut", payload.intentId);
        setRecoveredAttempts((current) => ({ ...current, cut: undefined }));
        toast.error(refusalText(error, "No se pudo comprobar el corte anterior."));
      }
    } finally {
      setBusy(false);
    }
  }

  async function retryRecoveredWithdraw() {
    const payload = recoveredAttempts.withdraw;
    if (!payload) return;
    setBusy(true);
    setRecoveryError(null);
    try {
      const result = await withdrawFromPoint(payload);
      if (result.intentMismatch) {
        toast.error("El servidor encontró otra captura con esta intención. Revisa los retiros antes de iniciar otro.");
      } else {
        toast.success(result.withdrawn ? `Retiro anterior confirmado: ${result.units ?? 0} piezas.` : "El retiro anterior ya estaba aplicado.");
      }
      await clearStoredIntent("withdraw", payload.intentId);
      setRecoveredAttempts((current) => ({ ...current, withdraw: undefined }));
      if (!result.intentMismatch) setSelectionClearSignal((counter) => counter + 1);
    } catch (error) {
      if (outcomeIsUnknown(error)) {
        setRecoveryError("La respuesta sigue sin confirmarse. Conservamos la misma captura para volver a comprobarla.");
      } else {
        await clearStoredIntent("withdraw", payload.intentId);
        setRecoveredAttempts((current) => ({ ...current, withdraw: undefined }));
        toast.error(refusalText(error, "No se pudo comprobar el retiro anterior."));
      }
    } finally {
      setBusy(false);
    }
  }

  async function confirmCut() {
    if (!openPoint || commissionInvalid || !cutRate || !cutPlan || cutPlan.errors.length > 0) return;
    setCutReviewNote(null);
    setBusy(true);
    try {
      const payload: RegisterPointCutParams = {
        storeId,
        pointId: openPoint.id,
        intentId: cutAttempt?.intentId ?? "",
        effectiveDate: cutDate,
        commissionRate: cutRate.rate,
        commissionRateDecimal: cutRate.decimal,
        lines: cutLines,
        writeOffs: selection?.writeOffs ?? [],
        expectedWriteOffAllocations: cutPlan.writeOffAllocations,
        ...(cutObservations.trim() ? { observations: cutObservations.trim() } : {}),
        expectedSaleAllocations: cutPlan.saleAllocations,
      };
      await managePointOperationIntent({ action: "save", storeId, pointId: openPoint.id, kind: "cut", payload });
      const result = await registerPointCut(payload);
      if (result.intentMismatch && result.existingOperation) {
        await clearStoredIntent("cut", payload.intentId);
        const existingOperation = result.existingOperation;
        setCutAttempt((attempt) => attempt ? {
          ...attempt,
          snapshot: null,
          previousOperation: existingOperation,
          reconciliationRequired: true,
        } : attempt);
        setCutError(
          `El corte ${existingOperation.id} ya se registró con ${existingOperation.units} ${existingOperation.units === 1 ? "pieza" : "piezas"}. La captura actual no se aplicó; revisa las cantidades antes de iniciar otro corte.`
        );
        return;
      }
      await clearStoredIntent("cut", payload.intentId);
      const net = result.totals?.netCents;
      toast.success(
        result.registered
          ? typeof net === "number" && net > 0
            ? `Corte registrado. Neto por cobrar: ${formatMoneyExact(pesos(net))}.`
            : "Corte registrado sin cobro pendiente."
          : "Este corte ya estaba registrado; no se hizo ningún cambio."
      );
      setCutOpen(false);
      setSelectionClearSignal((counter) => counter + 1);
      setCommissionPct("");
      setCommissionTouched(false);
      setCutDate(todayIso());
      setCutObservations("");
      clearParkedAttempt(openPoint.id, "cut");
      setCutAttempt(null);
      setCutError(null);
    } catch (error) {
      // Unknown outcome: the retry keeps what was reviewed. A refusal stated
      // before anything was written lets the next reopening re-read the stock.
      const snapshot = outcomeIsUnknown(error) ? confirmEntries : null;
      setCutAttempt((attempt) => (attempt ? { ...attempt, snapshot, reviewedEntries: confirmEntries } : attempt));
      if (!outcomeIsUnknown(error) && cutAttempt?.intentId) await clearStoredIntent("cut", cutAttempt.intentId);
      setCutError(refusalText(error, "No se pudo registrar el corte. Intenta de nuevo."));
    } finally {
      setBusy(false);
    }
  }

  async function confirmPay() {
    if (!openPoint || !payingCorteOp) return;
    setBusy(true);
    try {
      const result = await registerPointCutPayment({
        storeId,
        pointId: openPoint.id,
        corteId: payingCorteOp.id,
        intentId: payIntentId,
        method: payMethod,
        date: payDate,
      });
      toast.success(
        result.registered
          ? `Cobro registrado: ${formatMoneyExact(pesos(result.amountCents ?? 0))} (${payMethod === "cash" ? "efectivo" : "transferencia"}).`
          : "Este cobro ya estaba registrado; no se hizo ningún cambio."
      );
      setPayingCorte(null);
      setPayDate(todayIso());
      setPayMethod("cash");
      setPayIntentId("");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo registrar el cobro.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmWithdraw() {
    if (!openPoint) return;
    if (!withdrawal.length || withdrawal.some((item) => item.shortUnits > 0)) return;
    // #605 (H2): the resguardo behind the disabled button — never stage a
    // retiro the Firestore transaction limit cannot commit.
    if (withdrawTooLargeToCommit) return;
    const lines = withdrawal.map(({ dimension: { quantity, ...dimension } }) => ({ ...dimension, qty: quantity }));
    setBusy(true);
    try {
      const payload: WithdrawFromPointParams = {
        storeId, pointId: openPoint.id, intentId: withdrawAttempt?.intentId ?? "", lines,
        expectedAllocations: withdrawal.flatMap(({ allocations }) => allocations),
      };
      await managePointOperationIntent({ action: "save", storeId, pointId: openPoint.id, kind: "withdraw", payload });
      const result = await withdrawFromPoint(payload);
      if (result.intentMismatch && result.existingOperation) {
        await clearStoredIntent("withdraw", payload.intentId);
        const existingOperation = result.existingOperation;
        setWithdrawAttempt((attempt) => attempt ? {
          ...attempt,
          snapshot: null,
          previousOperation: existingOperation,
          reconciliationRequired: true,
        } : attempt);
        setWithdrawError(
          `El retiro ${existingOperation.id} ya se registró con ${existingOperation.units} ${existingOperation.units === 1 ? "pieza" : "piezas"}. La captura actual no se aplicó; revisa las cantidades antes de iniciar otro retiro.`
        );
        return;
      }
      await clearStoredIntent("withdraw", payload.intentId);
      toast.success(
        result.withdrawn
          ? `Retiro: ${result.units} piezas de vuelta al almacén.`
          : "Este retiro ya estaba aplicado; no se hizo ningún cambio."
      );
      setWithdrawing(false);
      setSelectionClearSignal((counter) => counter + 1);
      clearParkedAttempt(openPoint.id, "withdraw");
      setWithdrawAttempt(null);
      setWithdrawError(null);
    } catch (error) {
      const snapshot = outcomeIsUnknown(error) ? confirmEntries : null;
      setWithdrawAttempt((attempt) => (attempt ? { ...attempt, snapshot } : attempt));
      if (!outcomeIsUnknown(error) && withdrawAttempt?.intentId) await clearStoredIntent("withdraw", withdrawAttempt.intentId);
      setWithdrawError(refusalText(error, "No se pudo retirar la mercancía. Intenta de nuevo."));
    } finally {
      setBusy(false);
    }
  }

  async function confirmAnnul() {
    if (!openPoint || !annulTarget || !annulMotive.trim()) return;
    const eligibility = corteUndoImpediments(annulTarget, pointOperations, sealedPeriods);
    if (!eligibility.canUndo) {
      setAnnulError(`${eligibility.reasons.join(" ")} Cierra este diálogo y revisa el corte en Cortes.`);
      return;
    }
    setBusy(true);
    try {
      const result = await annulPointCut({
        storeId,
        pointId: openPoint.id,
        corteId: annulTarget.id,
        intentId: annulIntentId,
        motive: annulMotive.trim(),
      });
      toast.success(result.registered ? "Corte anulado: las piezas vuelven al punto." : "Este corte ya estaba anulado.");
      setAnnulling(null);
      setAnnulMotive("");
      setAnnulIntentId("");
    } catch (error) {
      // The dialog stays open with the motive: its reason must be readable here.
      setAnnulError(corteRefusal(error, "No se pudo anular el corte."));
    } finally {
      setBusy(false);
    }
  }

  /** #583: open the correction ON the corte's registro — the capture comes
   * back exactly as it was confirmed (quantities per row, bajas with their
   * motives) over the restored availability, and the intent is minted here
   * so a retry after a lost response reuses it. */
  function openCorrection(corte: PointOperation) {
    const keyOf = (productId: string, variantId: string | undefined, price: number) =>
      `${productId}|${variantId ?? ""}|${price}`;
    const qty: Record<string, string> = {};
    for (const line of corte.lines ?? []) {
      const key = keyOf(line.productId, line.variantId, line.markedPriceCents);
      qty[key] = String(Number(qty[key] ?? 0) + line.soldQty);
    }
    setCorrectQtyByRow(qty);
    setCorrectBajas(
      (corte.writeOffs ?? []).map((writeOff) => ({
        rowKey: keyOf(writeOff.productId, writeOff.variantId, writeOff.markedPriceCents),
        qty: String(writeOff.qty),
        reason: writeOff.reason,
      }))
    );
    setCorrectRateText(corte.commissionRate === undefined ? "" : commissionPercentText(corte.commissionRate, corte.commissionRateDecimal));
    // #599: opening fills the field with the stored display — that is not an edit.
    setCorrectRateTouched(false);
    setCorrectQuery("");
    setCorrectMotive("");
    setCorrectObservations("");
    setCorrectIntentId(uid());
    setCorrectError(null);
    setCorrecting(corte.id);
  }

  async function confirmCorrectCut() {
    if (!openPoint || !correctTarget || !correctPlan || !correctEligibility?.canUndo || invalidCorrection || correctPlan.errors.length > 0 || !correctMotive.trim()) return;
    setBusy(true);
    try {
      const lines = correctRows
        .map((row) => ({ row, sold: Number(correctQtyByRow[row.key] ?? "") }))
        .filter((item) => Number.isFinite(item.sold) && item.sold > 0)
        .map((item) => ({
          productId: item.row.entry.productId,
          ...(item.row.entry.variantId ? { variantId: item.row.entry.variantId } : {}),
          markedPriceCents: item.row.entry.markedPriceCents,
          soldQty: Math.floor(item.sold),
        }));
      const writeOffs = correctBajas
        .map((baja) => {
          const row = correctRows.find((candidate) => candidate.key === baja.rowKey);
          const qty = Number(baja.qty);
          if (!row || !Number.isFinite(qty) || qty <= 0 || !baja.reason.trim()) return null;
          return {
            productId: row.entry.productId,
            ...(row.entry.variantId ? { variantId: row.entry.variantId } : {}),
            markedPriceCents: row.entry.markedPriceCents,
            qty: Math.floor(qty),
            reason: baja.reason.trim(),
          };
        })
        .filter((writeOff): writeOff is NonNullable<typeof writeOff> => writeOff !== null);
      const result = await correctPointCut({
        storeId,
        pointId: openPoint.id,
        corteId: correctTarget.id,
        intentId: correctIntentId,
        motive: correctMotive.trim(),
        ...(correctObservations.trim() ? { observations: correctObservations.trim() } : {}),
        // #599 (PO, 30 Nov): untouched → no rate travels, the callable keeps the
        // stored one the preview just read. Typed → the typed exact decimal.
        ...(correctRateChoice.applies === "edited"
          ? { commissionRate: correctRateChoice.commissionRate, commissionRateDecimal: correctRateChoice.commissionRateDecimal }
          : {}),
        lines,
        writeOffs,
      });
      const net = result.totals?.netCents;
      toast.success(
        result.corrected
          ? typeof net === "number" && net > 0
            ? `Corte corregido. Neto por cobrar: ${formatMoneyExact(pesos(net))}.`
            : "Corte corregido sin cobro pendiente."
          : "Esta corrección ya estaba aplicada; no se hizo ningún cambio."
      );
      setCorrecting(null);
      setCorrectQtyByRow({});
      setCorrectBajas([]);
      setCorrectMotive("");
      setCorrectObservations("");
      setCorrectQuery("");
      setCorrectIntentId("");
    } catch (error) {
      // The callable re-validates authoritatively; its Spanish message names
      // the real impediment — the capture stays for a retry, never lost, and
      // the reason reads inside the dialog that is still open.
      setCorrectError(corteRefusal(error, "No se pudo corregir el corte."));
    } finally {
      setBusy(false);
    }
  }

  async function confirmExhibitorDelivery() {
    if (!openPoint || !exhibitorPlan || !exhibitorPlan.check.canDeliver || exhibitorPlan.filled.length === 0) return;
    setBusy(true);
    try {
      const result = await deliverPointExhibitors({
        storeId,
        pointId: openPoint.id,
        intentId: deliverIntentId,
        physicalDate: exhibDate,
        opening: exhibOpening,
        lines: exhibitorPlan.filled,
      });
      toast.success(
        result.delivered
          ? `Entrega registrada: ${result.pieces} ${result.pieces === 1 ? "exhibidor" : "exhibidores"}${exhibOpening ? " de apertura" : ""}.`
          : "Esta entrega ya estaba registrada; no se hizo ningún cambio."
      );
      setDelivering(false);
      setExhibLines([{ key: uid("exl"), name: "", qty: "", cost: "" }]);
      setExhibOpening(false);
      setExhibDate(todayIso());
      setDeliverIntentId("");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo registrar la entrega.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmExhibitorCost() {
    if (!openPoint || confirmingCostKey === null) return;
    const group = exhibitorGroups.find((candidate) => candidate.key === confirmingCostKey) ?? null;
    const cost = parseAmount(confirmCostValue.trim());
    if (!group || cost === undefined) return;
    // The row's still-assigned pieces without a confirmed cost.
    const pending = group.pieces.filter((piece) => piece.withdrawnAt === undefined && piece.unitCostCents === undefined);
    if (pending.length === 0) return;
    setBusy(true);
    try {
      const result = await confirmExhibitorCostCall({
        storeId,
        pointId: openPoint.id,
        items: pending.map((piece) => ({ exhibitorId: piece.id, unitCostCents: orderAmountCents(cost, 1) })),
      });
      const applied = result.confirmed ?? 0;
      toast.success(
        applied > 0
          ? `Costo confirmado: ${formatMoneyExact(cost)} por pieza (${applied} ${applied === 1 ? "pieza" : "piezas"}).`
          : "Esas piezas ya tenían el costo confirmado; no se hizo ningún cambio."
      );
      setConfirmingCostKey(null);
      setConfirmCostValue("");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo confirmar el costo.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmExhibitorWithdrawal() {
    if (!openPoint) return;
    const lines = assignedExhibitorGroups
      .map((group) => ({
        group,
        qty: Number(exhibWithdrawQty[group.key] ?? ""),
      }))
      .filter(
        (item) =>
          Number.isFinite(item.qty) &&
          item.qty > 0 &&
          item.qty <= item.group.pieces.filter((piece) => piece.withdrawnAt === undefined).length
      )
      .map((item) => ({ deliveryId: item.group.deliveryId, lineIndex: item.group.lineIndex, quantity: Math.floor(item.qty) }));
    if (lines.length === 0) return;
    setBusy(true);
    try {
      const result = await withdrawPointExhibitors({
        storeId,
        pointId: openPoint.id,
        intentId: exhibWithdrawIntentId,
        physicalDate: exhibWithdrawDate,
        lines,
      });
      toast.success(
        result.withdrawn
          ? `Retiro registrado: ${result.pieces} ${result.pieces === 1 ? "exhibidor" : "exhibidores"} de vuelta contigo.`
          : "Este retiro ya estaba aplicado; no se hizo ningún cambio."
      );
      setWithdrawingExhibitors(false);
      setExhibWithdrawQty({});
      setExhibWithdrawDate(todayIso());
      setExhibWithdrawIntentId("");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo retirar el exhibidor.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen>
      <ScreenHeader
        title="Puntos de venta"
        subtitle="Mercancía que exhibes en mostradores y vitrinas — sigue siendo tuya hasta que se vende"
        action={<Button id="points-create" size="sm" onClick={() => setCreating(true)}>+ Nuevo punto</Button>}
      />
      <div className="space-y-4">
        {openPointId !== null && !openPoint && (
          <EmptyState title="Punto de venta no encontrado" action={<Button onClick={backToPoints}>Volver a puntos</Button>} />
        )}
        {openPointId === null && (
          <PointsList
            key={listScope}
            scope={listScope}
            points={points}
            summaries={summaries}
            returnTo={listReturn.current?.scope === listScope ? listReturn.current : null}
            onOpen={openPointById}
            onCreate={() => setCreating(true)}
          />
        )}

        {openPoint ? (
          <Card className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button variant="ghost" size="sm" onClick={requestBackToPoints}>
                Volver a puntos
              </Button>
              <Badge>{(() => { const oldest = summaries.get(openPoint.id)?.oldestEntryDate; return oldest ? `Pieza más antigua desde el ${formatDate(oldest)}` : "Ficha"; })()}</Badge>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 id={`point-detail-${openPoint.id}`} tabIndex={-1} className="font-semibold text-ink">{openPoint.name}</h3>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm text-on-surface-soft">
                  {openSummary ? `${openSummary.units} piezas` : "Sin mercancía"}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setEditName(openPoint.name);
                    setEditError(null);
                    setEditingPoint({ id: openPoint.id, expectedName: openPoint.name });
                  }}
                >
                  Editar punto
                </Button>
                <Button variant="ghost" size="sm" onClick={() => {
                  setSuggestedRateText(suggestedCommission);
                  setCommissionError(null);
                  setEditingCommission(openPoint);
                }}>Comisión del punto</Button>
              </div>
            </div>
            {openSummary ? (
              <div className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
                <p className="text-on-surface-soft">
                  Valor al precio marcado: <span className="font-semibold text-on-surface"><Money exact amount={pesos(openSummary.markedValueCents)} /></span>
                </p>
                <p className="text-on-surface-soft">
                  Valor al costo: <span className="font-semibold text-on-surface"><Money exact amount={pesos(openSummary.costValueCents)} /></span>
                  {openSummary.pendingCostUnits > 0 ? ` (${openSummary.pendingCostUnits} con costo pendiente)` : ""}
                </p>
              </div>
            ) : null}
            <TabList
              id={`${openPoint.id}-ficha`}
              label="Secciones del punto"
              appearance="underline"
              value={pointTab}
              items={[
                { value: "mercancia", label: "Inventario" },
                { value: "cortes", label: "Cortes" },
                { value: "exhibidores", label: "Exhibidores" },
              ]}
              onChange={(value) => setPointTab(value === "exhibidores" || value === "cortes" ? value : "mercancia")}
            />
            <section id={`${openPoint.id}-ficha-panel`} role="tabpanel" aria-labelledby={`${openPoint.id}-ficha-tab-${pointTab}`} className="space-y-3">
              {/* The inventory stays mounted while another tab is shown (#597/#598):
                  its selection is the only capture, and «Vendidas» leads to Cortes
                  and back. `hidden` keeps it out of the page and the accessibility
                  tree meanwhile. */}
              <div hidden={pointTab !== "mercancia"} className="space-y-3">
                {/* #598: without merchandise there is no inventory bar; an
                    attempt without an answer still shows here. */}
                {pointEntries.length === 0 && pendingAttemptNotices()}
                {pointEntries.length === 0 ? (
                  <EmptyState
                    title="Este punto todavía no tiene mercancía"
                    subtitle="Súrtelo del almacén o convierte un pedido confirmado."
                    action={
                      <div className="flex flex-wrap justify-center gap-2">
                        <Button disabled={recoveryBlocksOperations} onClick={() => setStocking(true)}>Surtir del almacén</Button>
                        <Button
                          variant="secondary"
                          disabled={recoveryBlocksOperations}
                          onClick={() => {
                            setSurtidoOrder(null);
                            setPhysicalDate(todayIso());
                            setPickingOrder(true);
                          }}
                        >
                          Usar como surtido inicial
                        </Button>
                      </div>
                    }
                  />
                ) : (
                  <>
                    <Button variant="secondary" disabled={recoveryBlocksOperations} onClick={() => setStocking(true)}>
                      Surtir del almacén
                    </Button>
                    <PointInventory
                      key={openPoint.id}
                      entries={pointEntries}
                      operations={pointOperations}
                      clearSignal={selectionClearSignal}
                      pendingAttempt={pendingAttemptNotices()}
                      busy={busy || cutOpen || withdrawing || recoveryBlocksOperations}
                      onSelectionCleared={() => {
                        // #605 (H1): discarding the selection must not erase
                        // an attempt whose outcome is unknown — its intentId
                        // is the only thing the server can deduplicate on.
                        // The attempt stays reviewable and the next capture
                        // reuses its intent (see onRegisterCut); a KNOWN
                        // outcome (refusal, reconciled) retires cleanly.
                        setCutAttempt((attempt) => (attempt?.snapshot ? { ...attempt, detached: true, discarded: true } : null));
                        setWithdrawAttempt((attempt) => (attempt?.snapshot ? { ...attempt, detached: true, discarded: true } : null));
                      }}
                      onSelectionLost={() => {
                        // The selection left by itself: an attempt without an
                        // answer stays reviewable; what is captured next
                        // starts over. An attempt whose dialog is still open
                        // keeps its intention: its confirm must reach the
                        // server, which states the refusal — an empty
                        // intention would only earn an argument error (#598).
                        const lose = (attempt: OperationAttempt | null, dialogOpen: boolean): OperationAttempt | null => {
                          // The server already identified the earlier movement.
                          // Losing the edited selection cannot clear that
                          // reconciliation warning; only an explicit discard
                          // or «Iniciar otro» can move on with a new intent.
                          if (attempt?.reconciliationRequired) return attempt;
                          if (attempt?.snapshot) return { ...attempt, detached: true };
                          // Its own dialog is still open: the confirm must reach the
                          // server with its intention. What is captured afterwards
                          // is another operation and starts over.
                          return dialogOpen && attempt ? { ...attempt, detached: true } : null;
                        };
                        setCutAttempt((attempt) => lose(attempt, cutOpen));
                        setWithdrawAttempt((attempt) => lose(attempt, withdrawing));
                      }}
                      onSelectionChanged={setHasInventorySelection}
                      onRegisterCut={(selected) => {
                        setSelection(selected);
                        // An unknown outcome retries what the operator reviewed
                        // then; otherwise the inventory as it is now.
                        const fresh = cutAttempt === null || cutAttempt.detached === true;
                        setConfirmEntries(!fresh ? cutAttempt?.reviewedEntries ?? cutAttempt?.snapshot ?? pointEntries : pointEntries);
                        if (fresh) {
                          const nextDate = todayIso();
                          const nextCommission = suggestedCommission;
                          setCutDate(nextDate);
                          setCommissionPct(nextCommission);
                          setCommissionTouched(false);
                          setCutObservations("");
                          // #605 (H1): a DISCARDED capture whose outcome is
                          // unknown does not mint a fresh intent — whatever
                          // the operator confirms next travels under the SAME
                          // id, so a first try that committed can only answer
                          // already-registered or intentMismatch, never a
                          // second write. Its snapshot stays reviewable while
                          // the dialog previews the new capture.
                          setCutAttempt((attempt) => (attempt?.discarded
                            ? { ...attempt, reviewedEntries: attempt.reviewedEntries ?? attempt.snapshot ?? pointEntries, selection: selected, cutDate: nextDate, commissionPct: nextCommission, commissionTouched: false, observations: "", detached: true, discarded: true }
                            : { intentId: uid(), snapshot: null, reviewedEntries: pointEntries, selection: selected, cutDate: nextDate, commissionPct: nextCommission, commissionTouched: false, observations: "" }));
                        } else {
                          setCutAttempt((attempt) => attempt ? { ...attempt, reviewedEntries: attempt.reviewedEntries ?? attempt.snapshot ?? pointEntries, selection: selected } : { intentId: uid(), snapshot: null, reviewedEntries: pointEntries, selection: selected });
                        }
                        setCutError(null);
                        setCutReviewNote(null);
                        setCutOpen(true);
                      }}
                      onWithdraw={(selected) => {
                        setSelection(selected);
                        const fresh = withdrawAttempt === null || withdrawAttempt.detached === true;
                        setConfirmEntries(!fresh && withdrawAttempt?.snapshot ? withdrawAttempt.snapshot : pointEntries);
                        // #605 (H1): same rule as the corte — the next retiro
                        // of a discarded unknown reuses its intent.
                        if (fresh) {
                          setWithdrawAttempt((attempt) => (attempt?.discarded
                            ? { ...attempt, selection: selected, detached: true, discarded: true }
                            : { intentId: uid(), snapshot: null, selection: selected }));
                        } else {
                          setWithdrawAttempt((attempt) => attempt ? { ...attempt, selection: selected } : { intentId: uid(), snapshot: null, selection: selected });
                        }
                        setWithdrawError(null);
                        setWithdrawing(true);
                      }}
                      onViewCut={(target) => {
                        setCutMark({ productId: target.productId, ...(target.variantId ? { variantId: target.variantId } : {}), label: target.label, acted: [] });
                        // #597 × #599: the cuts that sold the variety must be on screen —
                        // a «Por cobrar» or period left on would hide the paid or older ones.
                        setPendingOnly(false);
                        setHistoryPeriod("");
                        setPointTab("cortes");
                        requestAnimationFrame(() => document.getElementById(`cut-row-${target.corteId}`)?.focus());
                      }}
                    />
                  </>
                )}
              </div>
            {pointTab === "cortes" ? (
              pointCortes.length > 0 ? (
                // #599 UX-01: the history lives apart (PointCutHistory) — period,
                // «Por cobrar» and one recomposing list; the ficha only wires it.
                // Cobro is SEPARATE (#583 code review): every pendiente_de_cobro
                // corte keeps its payment path (the server only needs the payment's
                // own month open — later movements never block charging).
                // #597: «Vendidas» lands here with every cut that sold that variety
                // marked — the list names neither product nor pieces by itself.
                <PointCutHistory
                  cortes={cortesNavegables.slice(0, corteVisible)}
                  periods={historyPeriods}
                  period={historyPeriod}
                  onPeriodChange={setHistoryPeriod}
                  pendingOnly={pendingOnly}
                  onPendingOnlyChange={setPendingOnly}
                  pendingCount={pendingCount}
                  includeArchived={includeArchived}
                  onIncludeArchivedChange={setIncludeArchived}
                  statusLabel={corteStatusLabel}
                  undoOf={(corte) => corteUndoImpediments(corte, pointOperations, sealedPeriods)}
                  motiveOf={(corte) => undoMotiveByCorte.get(corte.id)}
                  markLabel={cutMark?.label}
                  soldHereOf={(corte) => (cutMark && !cutMark.acted.includes(corte.id) ? soldInCorte(corte, cutMark.productId, cutMark.variantId) : 0)}
                  onActed={(corteId) => setCutMark((mark) => (mark ? { ...mark, acted: [...mark.acted, corteId] } : mark))}
                  onDetail={(corte) => setDetailCutId(corte.id)}
                  onPay={(corte) => {
                    setPayingCorte(corte.id);
                    setPayIntentId(uid());
                    setPayDate(todayIso());
                  }}
                  onCorrect={openCorrection}
                  onAnnul={(corte) => { setAnnulling(corte.id); setAnnulMotive(""); setAnnulError(null); setAnnulIntentId(uid()); }}
                  query={corteQuery}
                  onQueryChange={(value) => { setCorteQuery(value); setCorteVisible(20); }}
                  status={corteStatus}
                  onStatusChange={(value) => { setCorteStatus(value); setCorteVisible(20); }}
                  totalCount={pointCortes.length}
                  filteredCount={cortesNavegables.length}
                  visibleCount={Math.min(corteVisible, cortesNavegables.length)}
                  onLoadMore={(increment) => setCorteVisible((value) => increment === 0 ? 20 : value + increment)}
                  referenceOf={(corte) => corteReferenceById.get(corte.id) ?? "Corte"}
                  piecesOf={(corte) => (corte.lines ?? []).filter((line) => line.soldQty > 0).map((line) => {
                    const variant = line.variantId ? variantLabelOf(line.productId, line.variantId) : "";
                    return `${line.soldQty} ${variant ? `${variant} · ` : ""}${productNameOf(line.productId)}`;
                  }).join(", ")}
                />
              ) : <EmptyState title="Todavía no hay cortes" subtitle="Los cortes registrados aparecerán aquí." />

            ) : (
              <div className="space-y-3">
                {pointExhibitorPieces.length === 0 ? (
                  <EmptyState
                    title="Este punto todavía no tiene exhibidores"
                    subtitle="Registra los exhibidores que le entregas a este punto: tablas, vitrinas, barrales. Su costo se lleva aparte de la mercancía."
                    action={
                      <Button onClick={() => { setDelivering(true); setDeliverIntentId(uid("pex")); }}>
                        Registrar entrega
                      </Button>
                    }
                  />
                ) : (
                  <>
                    <div className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
                      <p className="text-on-surface-soft">
                        Costo de apertura:{" "}
                        <span className="font-semibold text-on-surface"><Money exact amount={pesos(exhibitorTotals.openingCostCents)} /></span>
                        {exhibitorTotals.openingPendingUnits > 0 ? ` (${exhibitorTotals.openingPendingUnits} sin valorar)` : ""}
                      </p>
                      <p className="text-on-surface-soft">
                        Costo de exhibidores asignados:{" "}
                        <span className="font-semibold text-on-surface"><Money exact amount={pesos(exhibitorTotals.assignedCostCents)} /></span>
                        {exhibitorTotals.assignedPendingUnits > 0 ? ` (${exhibitorTotals.assignedPendingUnits} sin valorar)` : ""}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="secondary"
                        onClick={() => { setDelivering(true); setDeliverIntentId(uid("pex")); }}
                      >
                        Registrar entrega
                      </Button>
                      {assignedExhibitorCount > 0 ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setWithdrawingExhibitors(true);
                            setExhibWithdrawDate(todayIso());
                            setExhibWithdrawIntentId(uid("pexw"));
                          }}
                        >
                          Retirar exhibidores
                        </Button>
                      ) : null}
                    </div>
                    <div className="space-y-1">
                      {assignedExhibitorGroups.map((group) => {
                        const assigned = group.pieces.filter((piece) => piece.withdrawnAt === undefined);
                        const pending = assigned.filter((piece) => piece.unitCostCents === undefined);
                        const knownCost = assigned.find((piece) => piece.unitCostCents !== undefined)?.unitCostCents;
                        return (
                          <div key={group.key} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-1 text-sm last:border-0">
                            <span className="min-w-0 flex-1 truncate">
                              <span className="font-medium text-on-surface">{assigned.length} × {group.name}</span>
                              {group.opening ? <Badge>Apertura</Badge> : ""}
                            </span>
                            <span className="text-on-surface-soft">{formatDate(group.deliveredAt)}</span>
                            {pending.length === 0 && knownCost !== undefined ? (
                              <span className="text-on-surface-soft">costo {formatMoneyExact(pesos(knownCost))} c/u</span>
                            ) : (
                              <>
                                <Badge tone="warning">{pending.length} con costo pendiente</Badge>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => { setConfirmingCostKey(group.key); setConfirmCostValue(""); }}
                                >
                                  Confirmar costo
                                </Button>
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    {withdrawnExhibitorPieces.length > 0 ? (
                      <div className="space-y-1">
                        <p className="text-sm font-semibold text-on-surface">Retirados</p>
                        {withdrawnExhibitorPieces.map((piece) => (
                          <div key={piece.id} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-1 text-sm last:border-0">
                            <span className="min-w-0 flex-1 truncate text-on-surface-soft">
                              {piece.name}
                              {piece.opening ? " (apertura)" : ""}
                            </span>
                            <span className="text-on-surface-soft">
                              entregado {formatDate(piece.deliveredAt)} · retirado {formatDate(piece.withdrawnAt ?? "")}
                            </span>
                            <span className="text-on-surface-soft">
                              {piece.unitCostCents !== undefined ? `costo ${formatMoneyExact(pesos(piece.unitCostCents))}` : "sin costo"}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            )}
            </section>
          </Card>
        ) : null}
      </div>

      <Dialog
        open={pendingExit !== null}
        onClose={() => setPendingExit(null)}
        title="¿Descartar la captura del corte?"
        tone="danger"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPendingExit(null)}>Seguir capturando</Button>
            <Button variant="danger" onClick={confirmDiscardAndLeave}>Descartar y salir</Button>
          </>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Seleccionaste piezas de este punto que aún no se registran. Si sales ahora, esa captura se pierde. Quédate para revisarla o descártala antes de salir.
        </p>
      </Dialog>

      <Dialog
        open={creating}
        onClose={closeCreation}
        title="Nuevo punto de venta"
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={closeCreation}>Cancelar</Button>
            <Button id="point-create-submit" disabled={busy || !hasVisibleText(name)} onClick={() => void createPoint()}>Crear punto</Button>
          </>
        }
      >
        <TextField
          label="Nombre del punto"
          inputRef={createNameRef}
          placeholder="Mostrador centro, vitrina plaza…"
          error={createError ?? undefined}
          value={name}
          onChange={(e) => { setName(e.target.value); setCreateError(null); }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              document.getElementById("point-create-submit")?.click();
            }
          }}
        />
        <p className="text-xs text-on-surface-soft">
          Para el piloto, el punto vende al nivel Regular y sugiere una comisión del 20%; se confirman en cada corte.
        </p>
      </Dialog>

      <Dialog
        open={pickingOrder && !!openPoint && surtidoOrder === null && pointEntries.length === 0}
        onClose={() => setPickingOrder(false)}
        title="Usar como surtido inicial"
      >
        <p className="text-sm text-on-surface-soft">
          Elige un pedido confirmado sin cobros — o entregado completo, si sus piezas quedaron en el punto —: sus piezas
          reservadas pasan a este punto con el precio y el costo que ya trae.
        </p>
        <TextField
          label="Buscar"
          placeholder="Clienta o referencia…"
          value={orderQuery}
          onChange={(e) => setOrderQuery(e.target.value)}
        />
        <p className="text-xs text-on-surface-soft">{candidateOrders.length} pedido(s) disponible(s)</p>
        <div className="space-y-1">
          {candidateOrders.length === 0 ? (
            <p className="text-sm text-on-surface-soft">No hay pedidos disponibles para surtir.</p>
          ) : (
            candidateOrders.map((order) => {
              // Optimistic verdict: the explicit destination confirmation is
              // asked later, in the preview — here it only hides real
              // impediments (money, pending pieces, incidents…).
              const check = orderConversionImpediments(order, state.products.filter((p) => p.storeId === storeId), {
                physicalDate,
                sealedPeriods,
                piecesStayedAtPoint: true,
              });
              return (
                <Button
                  key={order.id}
                  variant="ghost"
                  disabled={!check.canConvert}
                  className="flex w-full flex-wrap items-baseline justify-between gap-2 text-left text-sm"
                  onClick={() => {
                    setIntentId(uid());
                    setPiecesStayed(false);
                    setConversionError(null);
                    setSurtidoOrder(order);
                  }}
                >
                  <span className="font-medium text-on-surface">
                    {orderReference(order.id)} · {order.customerName ?? "clienta"}
                  </span>
                  <span className="text-xs text-on-surface-soft">
                    {check.canConvert
                      ? `Listo para surtir · ${formatDate(order.createdAt ?? "")} · ${formatMoneyExact(orderTotals(order).estimatedTotal)}`
                      : (check.reasons[0] ?? check.lineIssues[0]?.reason ?? "No elegible")}
                  </span>
                </Button>
              );
            })
          )}
        </div>
      </Dialog>

      <Dialog
        open={!!surtidoOrder}
        onClose={() => setSurtidoOrder(null)}
        title="Vista previa del surtido inicial"
        wide
        footer={
          <>
            <Button variant="ghost" onClick={() => setSurtidoOrder(null)}>Cancelar</Button>
            <Button
              disabled={busy || previewEntries.length === 0 || !isRealDate(physicalDate) || (needsPiecesStayed && !piecesStayed) || (conversionCheck !== null && !conversionCheck.canConvert)}
              onClick={() => void confirmConversion()}
            >
              Surtir {previewEntries.reduce((sum, e) => sum + e.quantity, 0)} piezas
            </Button>
          </>
        }
      >
        {surtidoOrder && openPoint ? (
          <div className="space-y-3">
            <TextField label="Fecha física de entrega" inputMode="numeric" placeholder="AAAA-MM-DD" value={physicalDate} onChange={(e) => setPhysicalDate(e.target.value)} />
            {conversionError || conversionReason ? (
              <p role="alert" className="rounded-lg bg-danger/10 p-3 text-sm text-danger">
                {conversionError ?? conversionReason}
              </p>
            ) : null}
            <p className="text-sm text-on-surface-soft">
              Destino: <span className="font-semibold text-on-surface">{openPoint.name}</span> · pedido {orderReference(surtidoOrder.id)}.
              La reserva deja de contar como comprometida; el saldo del pedido y sus cobros se conservan. El almacén no vuelve a descontar.
            </p>
            {/* #568 (PO 28-nov): the delivered-pieces scenario — reconcile the
                delivery ledger IN the preview: every piece is counted once
                (reservation → point merchandise) and the history survives.
                The destination of the pieces is NOT implied by the ledger:
                Fer confirms it explicitly before the save. */}
            {needsPiecesStayed ? (
              <div className="space-y-2 rounded-xl bg-surface p-3 text-xs text-on-surface ring-1 ring-edge">
                <p>
                  {(surtidoOrder.deliveries ?? []).length > 0
                    ? `Este pedido registra entregas (${orderItems(surtidoOrder).filter((item) => item.productId).reduce((sum, item) => sum + item.quantity, 0)} piezas).`
                    : "Este pedido está marcado «Entregado» sin registro de entregas."}{" "}
                  Con el surtido, la reserva completa se vuelve mercancía del punto — cada pieza se cuenta una sola
                  vez — y el historial de entregas queda consultable en el pedido. El destino de las piezas no se deduce del
                  estado: confírmalo explícitamente.
                </p>
                <CheckboxField
                  label="Confirmo que todas las piezas quedaron en este punto para venderse después"
                  checked={piecesStayed}
                  onChange={setPiecesStayed}
                />
              </div>
            ) : null}
            <div className="space-y-1">
              {previewEntries.map((entry, index) => (
                <div key={index} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-1 text-sm last:border-0">
                  <span className="min-w-0 basis-full grow break-words sm:basis-auto">
                    {entry.productName}
                    {entry.variantColor ? ` · ${entry.variantColor}` : ""}
                  </span>
                  <span className="text-on-surface-soft">{entry.quantity} pzas</span>
                  <span className="font-semibold text-on-surface"><Money exact amount={pesos(entry.markedPriceCents)} /></span>
                  <span className="text-on-surface-soft">
                    {entry.unitCostCents !== undefined ? `costo ${formatMoneyExact(pesos(entry.unitCostCents))}` : "costo pendiente"}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </Dialog>
      {/* #581: renombrar el punto — sólo el nombre; tarifa y estado esperan
          las decisiones de Producto. La comisión sugerida se edita aparte (#599). */}
      <Dialog
        open={editingPoint !== null && editingPoint.id === openPoint?.id}
        onClose={() => { if (!busy) setEditingPoint(null); }}
        title="Editar punto"
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setEditingPoint(null)}>Cancelar</Button>
            <Button
              id="point-edit-submit"
              disabled={busy || !hasVisibleText(editName) || editName.trim() === editingPoint?.expectedName}
              onClick={() => {
                if (!openPoint || editingPoint?.id !== openPoint.id) return;
                const clean = editName.trim();
                if (!hasVisibleText(editName) || clean === editingPoint.expectedName) return;
                setBusy(true);
                (async () => {
                  try {
                    const saved = await renamePoint({
                      storeId: openPoint.storeId,
                      pointId: openPoint.id,
                      expectedName: editingPoint.expectedName,
                      name: clean,
                    });
                    if (!saved) {
                      setEditError("Otra sesión cambió el nombre. Cierra y vuelve a abrir Editar punto para revisarlo.");
                      return;
                    }
                    toast.success("Punto renombrado.");
                    setEditingPoint(null);
                  } catch (error) {
                    setEditError(pointIdentityRefusal(error, "No se pudo renombrar el punto. Intenta de nuevo."));
                  } finally {
                    setBusy(false);
                  }
                })();
              }}
            >
              {busy ? "Guardando…" : "Guardar"}
            </Button>
          </>
        }
      >
        <TextField
          label="Nombre del punto"
          inputRef={editNameRef}
          disabled={busy}
          error={editError ?? undefined}
          value={editName}
          onChange={(e) => { setEditName(e.target.value); setEditError(null); }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              document.getElementById("point-edit-submit")?.click();
            }
          }}
          hint="El punto conserva sus existencias, exhibidores, movimientos y cortes; el cambio de nombre no genera movimientos ni importes."
        />
      </Dialog>
      {/* #599: the suggestion travels with the point it was opened on — it
          never edits another ficha reached through the history. «Guardar» is
          disabled only for the SAME exact decimal (sameCommissionRate): one
          that differs in cents (57.999999999999999999 vs 58) is a change. */}
      <PointCommissionDialog
        open={editingCommission !== null && editingCommission.id === openPoint?.id}
        value={suggestedRateText}
        error={commissionError}
        busy={busy}
        unchanged={sameCommissionRate(commissionFromPercent(suggestedRateText)?.decimal ?? null, storedCommissionRate(editingCommission))}
        onChange={(value) => { setSuggestedRateText(value); setCommissionError(null); }}
        onSave={() => void saveSuggestedCommission()}
        onClose={() => setEditingCommission(null)}
      />
      {/* #599: the detail reads only what the callables saved (PointCutDialogs). */}
      <PointCutDetailDialog
        corte={detailCut}
        statusLabel={detailCut ? corteStatusLabel(detailCut) : ""}
        entryById={entryById}
        payments={detailCut ? pointOperations.filter((operation) => operation.kind === "cobro" && operation.corteId === detailCut.id) : []}
        undoMotive={detailCut ? undoMotiveByCorte.get(detailCut.id) : undefined}
        storeName={activeStore.name}
        productNameOf={(productId) => state.products.find((product) => product.id === productId)?.name}
        onClose={() => setDetailCutId(null)}
      />
      <Dialog
        open={!!annulTarget}
        onClose={() => setAnnulling(null)}
        title="Anular corte"
        tone="danger"
        footer={
          annulMonthSealed ? (
            <Button variant="secondary" onClick={() => setAnnulling(null)}>Entendido</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => setAnnulling(null)}>Cancelar</Button>
              <Button variant="secondary" disabled={busy || !annulEligibility?.canUndo || !annulMotive.trim()} onClick={() => void confirmAnnul()}>
                Anular corte
              </Button>
            </>
          )
        }
      >
        {annulTarget ? (
          annulMonthSealed ? (
            <div className="space-y-2">
              <p className="text-sm font-semibold text-on-surface">El mes de este corte ya tiene un cierre autorizado.</p>
              <p className="text-xs text-on-surface-soft">
                Un periodo autorizado no se reescribe: registra el ajuste en la revisión de ajustes del cierre de ese mes.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {!annulEligibility?.canUndo && (
                <p role="status" className="text-sm text-danger">
                  {(annulEligibility?.reasons ?? ["Este corte ya no se puede anular."]).join(" ")} Cierra este diálogo y revisa el corte en Cortes.
                </p>
              )}
              {annulError && <p role="alert" className="text-sm text-danger">{annulError}</p>}
              {/* #594: pieces and amounts of what goes back, before asking why. */}
              <p className="text-sm text-on-surface-soft">
                Corte del {formatDate(annulTarget.effectiveDate ?? "")}
                {annulPieces ? <> · {annulPieces.detail}</> : null} · neto{" "}
                <Money exact amount={pesos(annulTarget.totals?.netCents ?? 0)} />.{" "}
                {annulPieces
                  ? annulPieces.returns
                  : "Las piezas vendidas y dadas de baja vuelven exactamente como estaban y podrás capturar el corte de nuevo."}
              </p>
              {annulTarget.lines?.some((line) => line.soldQty > 0) || annulTarget.writeOffs?.some((line) => line.qty > 0) ? (
                <div>
                  <p className="text-xs font-semibold text-on-surface">Piezas que regresan al punto</p>
                  <ul className="mt-1 space-y-1 text-sm text-on-surface-soft">
                    {(annulTarget.lines ?? []).filter((line) => line.soldQty > 0).map((line, index) => (
                      <li key={`sold-${index}`}>
                        {line.soldQty} {line.soldQty === 1 ? "vendida" : "vendidas"} · {line.variantId ? `${variantLabelOf(line.productId, line.variantId)} · ` : ""}{productNameOf(line.productId)}
                      </li>
                    ))}
                    {(annulTarget.writeOffs ?? []).filter((line) => line.qty > 0).map((line, index) => (
                      <li key={`writeoff-${index}`}>
                        {line.qty} de baja · {line.variantId ? `${variantLabelOf(line.productId, line.variantId)} · ` : ""}{productNameOf(line.productId)}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <TextField
                label="Motivo"
                placeholder="p. ej. se capturó dos veces"
                value={annulMotive}
                onChange={(e) => setAnnulMotive(e.target.value)}
              />
            </div>
          )
        ) : null}
      </Dialog>

      <Dialog
        open={!!correctTarget}
        wide
        onClose={() => setCorrecting(null)}
        title="Corregir corte"
        tone="danger"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCorrecting(null)}>Cancelar</Button>
            <Button
              variant="secondary"
              disabled={busy || !correctEligibility?.canUndo || invalidCorrection || !correctHasInput || !correctMotive.trim() || !correctPlan || correctPlan.errors.length > 0}
              onClick={() => void confirmCorrectCut()}
            >
              Corregir corte
            </Button>
          </>
        }
      >
        {correctTarget ? (
          <div className="space-y-3">
            <p className="text-sm text-on-surface-soft">
              Corte del {formatDate(correctTarget.effectiveDate ?? "")} · original {originalPieces}{" "}
              {originalPieces === 1 ? "pieza" : "piezas"}
              {originalBajas > 0 ? ` + ${originalBajas} de baja` : ""} · neto{" "}
              <Money exact amount={pesos(correctTarget.totals?.netCents ?? 0)} />. La corrección reemplaza la captura
              en un solo paso. El corte original queda vinculado para consultar su historial.
            </p>
            {reductionOnly && <p className="text-sm">Puedes reducir las piezas de este corte. Los movimientos posteriores conservan sus piezas.</p>}
            {/* #620 M1: the corte changed while the operator reviews this
                capture (a parallel cobro, an anulación) — the reason reads
                HERE, not only in the row she can no longer see. */}
            {!correctEligibility?.canUndo && (
              <p role="status" className="text-sm text-danger">
                {(correctEligibility?.reasons ?? ["Este corte ya no se puede corregir."]).join(" ")}{" "}
                Cierra este diálogo y revisa el corte en Cortes.
              </p>
            )}
            {correctError && <p role="alert" className="text-sm text-danger">{correctError}</p>}
            {invalidCorrection && <p role="alert" className="text-sm text-danger">Revisa las cantidades. Usa piezas enteras y respeta las cantidades del corte original cuando haya movimientos posteriores.</p>}
            <TextField
              label="Comisión del corte (%)"
              inputMode="decimal"
              aria-describedby={correctRateChoice.applies === "none" ? undefined : "correct-rate-note"}
              value={correctRateText}
              onChange={(event) => { setCorrectRateText(event.target.value); setCorrectRateTouched(true); }}
              // React drops a change whose value is the same: an input that leaves
              // the stored text (pasting the same percent) is still operator input.
              onInput={() => setCorrectRateTouched(true)}
            />
            {/* #599 (PO, 30 Nov): which rate applies is read BEFORE confirming. */}
            {correctRateChoice.applies !== "none" && (
              <p id="correct-rate-note" className="text-sm text-on-surface-soft">
                {correctRateChoice.applies === "stored"
                  ? "Se conserva la comisión guardada del corte."
                  : "Se usa la comisión que escribiste, en lugar de la guardada."}
              </p>
            )}
            {correctRateChoice.rate === null && <p role="alert" className="text-sm text-danger">Escribe un porcentaje entre 0 y 100.</p>}
            <TextField
              label="Buscar"
              placeholder="Nombre o clave…"
              value={correctQuery}
              onChange={(e) => setCorrectQuery(e.target.value)}
            />
            <div className="max-h-60 space-y-1 overflow-y-auto sm:max-h-80">
              {correctRows
                .filter((row) => {
                  if (reductionOnly && !originalSaleQty.has(row.key)) return false;
                  const needle = correctQuery.trim().toLowerCase();
                  if (!needle) return true;
                  return row.label.toLowerCase().includes(needle) || row.entry.productName.toLowerCase().includes(needle);
                })
                .map((row, index) => (
                  <div key={row.key} className="grid grid-cols-[minmax(0,1fr)_6rem] items-center gap-2 border-b border-rule pb-1 last:border-0 sm:grid-cols-[minmax(0,1fr)_7rem]">
                    <PointRowIdentity
                      name={row.entry.productName}
                      variant={row.entry.variantColor ?? undefined}
                      detail={<>{reductionOnly ? `${originalSaleQty.get(row.key)} en el corte` : `${row.left} disponibles`} · <Money exact amount={pesos(row.entry.markedPriceCents)} /></>}
                    />

                    <div className="w-28">
                      <TextField
                        label="Vendidas"
                        labelClassName="sr-only"
                        aria-label={`Vendidas · ${row.entry.productName}${row.entry.variantColor ? ` ${row.entry.variantColor}` : ""}`}
                        inputMode="numeric"
                        placeholder="0"
                        // The dialog opens here, never on the stored rate: a stray key must
                        // not replace the commission the operator means to keep.
                        data-autofocus={index === 0 ? true : undefined}
                        value={correctQtyByRow[row.key] ?? ""}
                        onChange={(e) => setCorrectQtyByRow((prev) => ({ ...prev, [row.key]: e.target.value }))}
                      />
                    </div>
                  </div>
                ))}
              <div className={hidesCorrectBajas ? "" : "space-y-2 pt-2"}>
                {!hidesCorrectBajas && <p className="text-sm font-semibold text-on-surface">Bajas (daño o pérdida)</p>}
                {correctBajas.map((baja, index) => (
                  <div key={index} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_5rem_1fr_auto] sm:items-end">
                    <SelectField
                      label="Pieza"
                      disabled={reductionOnly}
                      value={baja.rowKey}
                      onChange={(value) =>
                        setCorrectBajas((prev) => prev.map((item, i) => (i === index ? { ...item, rowKey: value } : item)))
                      }
                      options={correctRows.map((candidate) => ({ value: candidate.key, label: candidate.label }))}
                    />
                    <TextField
                      label="Cantidad"
                      inputMode="numeric"
                      placeholder="0"
                      value={baja.qty}
                      onChange={(e) => setCorrectBajas((prev) => prev.map((item, i) => (i === index ? { ...item, qty: e.target.value } : item)))}
                    />
                    <TextField
                      label="Motivo"
                      disabled={reductionOnly}
                      placeholder="p. ej. dañada en mostrador"
                      value={baja.reason}
                      onChange={(e) => setCorrectBajas((prev) => prev.map((item, i) => (i === index ? { ...item, reason: e.target.value } : item)))}
                    />
                    <Button variant="ghost" disabled={reductionOnly} onClick={() => setCorrectBajas((prev) => prev.filter((_, i) => i !== index))}>
                      Quitar
                    </Button>
                  </div>
                ))}
                {!reductionOnly && <Button variant="ghost" size="sm" onClick={() => setCorrectBajas((prev) => [...prev, { rowKey: correctRows[0]?.key ?? "", qty: "", reason: "" }])}>
                  + Agregar baja
                </Button>}
              </div>
            </div>
            {/* #620 M2: an INVALID capture paints no summary — "Corregido: 0
                piezas · neto $0.00" over a refused plan is a lie. */}
            {correctPlan && !invalidCorrection && correctPlan.errors.length === 0 ? (
              <div className="space-y-1 rounded-xl bg-paper p-3 ring-1 ring-edge text-sm">
                <p className="text-on-surface-soft">
                  Original: {originalPieces} {originalPieces === 1 ? "pieza" : "piezas"}
                  {originalBajas > 0 ? ` + ${originalBajas} de baja` : ""} · neto {formatMoneyExact(pesos(correctTarget.totals?.netCents ?? 0))}
                </p>
                <p className="font-semibold text-on-surface">
                  Corregido: {correctedPieces} {correctedPieces === 1 ? "pieza" : "piezas"}
                  {correctedBajas > 0 ? ` + ${correctedBajas} de baja` : ""} · comisión {formatMoneyExact(pesos(correctPlan.totals.commissionCents))} · neto {formatMoneyExact(pesos(correctPlan.totals.netCents))}
                </p>
                <p className="text-xs text-on-surface-soft">
                  Quedan {correctPlan.totals.remainingUnits} {correctPlan.totals.remainingUnits === 1 ? "pieza" : "piezas"} en el punto.
                </p>
              </div>
            ) : null}
            {/* The plan's own refusal always reads — the summary above only
                paints over a plan that can be confirmed (#620 M2). */}
            {correctPlan && correctPlan.errors.length > 0 ? (
              <p className="text-xs text-danger">{correctPlan.errors.join(" ")}</p>
            ) : null}
            {/* #620 M2: zero pieces is the annulment's job — say so instead of
                leaving a disabled button with no way forward. */}
            {!invalidCorrection && correctPlan?.errors.length === 0 && correctedPieces === 0 && correctedBajas === 0 && (
              <p className="text-xs text-on-surface-soft">Para quitar todas las piezas de este corte usa «Anular corte».</p>
            )}
            <TextField
              label="Observaciones de la corrección"
              placeholder="Opcional · hasta 500 caracteres"
              maxLength={500}
              value={correctObservations}
              onChange={(e) => setCorrectObservations(e.target.value)}
            />
            <TextField
              label="Motivo de la corrección"
              placeholder="p. ej. eran 2 piezas, no 3"
              value={correctMotive}
              onChange={(e) => setCorrectMotive(e.target.value)}
            />
          </div>
        ) : null}
      </Dialog>

      <StockPointDialog
        open={stocking}
        point={openPoint}
        products={state.products.filter((p) => p.storeId === storeId)}
        tierId={tierId}
        onClose={() => setStocking(false)}
      />

      <Dialog
        open={cutOpen}
        title="Registrar corte"
        onClose={() => setCutOpen(false)}
        wide
        pinnedFooter
        pinnedNotice={
          // #598: the actions stay pinned; the reason that blocks or refused
          // the cut reads right above them, never scrolled out of sight.
          // Nothing to read → null: the flag above is what pins the actions.
          cutError || cutReviewNote || cutAllocationChanged || cutPlan?.errors.length ? (
            <>
              {cutReviewNote && <p role="status" className="text-sm text-on-surface-soft">{cutReviewNote}</p>}
              {cutError && (
                <p ref={cutErrorRef} tabIndex={-1} role="alert" className="text-sm text-danger">
                  {cutError}
                </p>
              )}
              {(cutAllocationChanged || cutError?.includes("Cambió el inventario del corte")) && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const currentEntries = pointEntries;
                    setConfirmEntries(currentEntries);
                    setCutAttempt((attempt) => attempt ? { ...attempt, reviewedEntries: currentEntries } : attempt);
                    setCutError(null);
                    setCutReviewNote("Inventario actualizado. Revisa de nuevo las piezas y el importe antes de confirmar.");
                  }}
                >
                  Revisar inventario actual
                </Button>
              )}
              {!cutError && cutPlan && cutPlan.errors.length > 0 && (
                <p role="alert" className="text-sm text-danger">
                  {cutPlan.errors.join(" ")}
                </p>
              )}
              {!cutError && cutAllocationChanged && (
                <p role="alert" className="text-sm text-danger">
                  Cambió el inventario del corte. La asignación que revisaste ya no está disponible; revisa las piezas antes de confirmar.
                </p>
              )}
            </>
          ) : null
        }
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => setCutOpen(false)}>
              Volver a selección
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                // #605 (H1): cancelling discards the selection, never an
                // unknown outcome — the attempt stays reviewable and the
                // next capture reuses its intent (same rule as «Limpiar»).
                setCutOpen(false);
                setCutAttempt((attempt) => (attempt?.snapshot ? { ...attempt, detached: true, discarded: true } : null));
                setCutError(null);
                setSelectionClearSignal((counter) => counter + 1);
              }}
            >
              Cancelar operación
            </Button>
            {cutAttempt?.reconciliationRequired && (
              <Button variant="secondary" onClick={startNewCutAfterMismatch}>
                Iniciar otro corte
              </Button>
            )}
            <Button
              disabled={
                busy ||
                cutAllocationChanged ||
                cutAttempt?.reconciliationRequired === true ||
                commissionInvalid ||
                !cutRate ||

                (!cutLines.length && !selection?.writeOffs?.length) ||
                !isRealDate(cutDate) ||
                !cutPlan ||
                cutPlan.errors.length > 0
              }
              onClick={() => void confirmCut()}
            >
              Confirmar corte
            </Button>
          </div>
        }
      >
        <div className="space-y-3">
          {cutAttempt?.previousOperation && (
            <p role="status" className="text-sm text-on-surface-soft">
              El corte {cutAttempt.previousOperation.id} ya registró {cutAttempt.previousOperation.units} {cutAttempt.previousOperation.units === 1 ? "pieza" : "piezas"}. La captura editada no se aplicó; si confirmas esta selección, será una operación adicional. Ajusta las cantidades si querías reemplazarla.
            </p>
          )}
          {cutAttempt?.snapshot && (
            <p className="text-sm text-on-surface-soft">
              No llegó la respuesta del intento anterior. Si ya se había registrado, confirmar de nuevo no lo duplica.
            </p>
          )}
          <ul className="space-y-1">
            {cutLines.map((line) => {
              const entry = cutValidationEntries.find((item) => item.productId === line.productId && item.variantId === line.variantId);
              return (
                <li key={JSON.stringify(line)} className="flex flex-wrap justify-between gap-x-3">
                  <span>
                    {entry?.productName ?? "Producto"}
                    {entry?.variantColor ? ` · ${entry.variantColor}` : ""}
                  </span>
                  <span>
                    {line.soldQty} × {formatMoneyExact(pesos(line.markedPriceCents))}
                  </span>
                </li>
              );
            })}
          </ul>
          {selection?.writeOffs?.map((loss, index) => {
            // Each baja names its piece: two losses with the same motive must
            // still be told apart at the last step.
            const lossEntry = cutValidationEntries.find(
              (item) => item.productId === loss.productId && item.variantId === loss.variantId
            );
            return (
              <p key={index}>
                Baja · {lossEntry ? `${lossEntry.productName}${lossEntry.variantColor ? ` · ${lossEntry.variantColor}` : ""}` : "Producto"} ·{" "}
                {loss.qty} {loss.qty === 1 ? "pieza" : "piezas"} · {loss.reason}
              </p>
            );
          })}
          <div className="grid gap-2 sm:grid-cols-2">
            <TextField label="Fecha efectiva" type="date" value={cutDate} onChange={(event) => {
              const value = event.target.value;
              setCutDate(value);
              setCutAttempt((attempt) => attempt ? { ...attempt, cutDate: value } : attempt);
            }} />
            <TextField
              label="Comisión (%)"
              inputMode="decimal"
              placeholder={suggestedCommission}
              aria-invalid={!cutRate || undefined}
              aria-describedby={!cutRate ? "cut-commission-error" : undefined}
              hint={commission.kind === "suggested" ? `En blanco se aplica la del punto: ${suggestedCommission}%.` : undefined}
              value={commissionPct}
              onChange={(event) => {
                const value = event.target.value;
                setCommissionPct(value);
                setCommissionTouched(true);
                setCutAttempt((attempt) => attempt ? { ...attempt, commissionPct: value, commissionTouched: true } : attempt);
              }}
              onInput={() => {
                setCommissionTouched(true);
                setCutAttempt((attempt) => attempt ? { ...attempt, commissionTouched: true } : attempt);
              }}
            />
          </div>
          {!cutRate && <p id="cut-commission-error" role="alert" className="text-sm text-danger">{COMMISSION_ERROR}</p>}
          <TextArea
            label="Observaciones"
            maxLength={500}
            value={cutObservations}
            onChange={(event) => {
              const value = event.target.value;
              setCutObservations(value);
              setCutAttempt((attempt) => attempt ? { ...attempt, observations: value } : attempt);
            }}
          />
          {cutPlan && (
            <>
              {/* #598: two columns read well on a phone and halve the height;
                  the type stays the dialog's own. */}
              {cutPlan.errors.length === 0 && (
              <div className="grid grid-cols-2 gap-x-3 gap-y-2 sm:gap-2">
                <StatRow label="Venta bruta">
                  <Money exact amount={pesos(cutPlan.totals.grossSaleCents)} />
                </StatRow>
                {selection?.comparisonGrossCents !== undefined && selection.grossCents !== null &&
                  selection.comparisonGrossCents !== selection.grossCents ? (
                  <>
                    <StatRow label="Antes de reasignar">
                      <Money exact amount={pesos(selection.comparisonGrossCents)} />
                    </StatRow>
                    <StatRow label="Diferencia">
                      {selection.grossCents > selection.comparisonGrossCents ? "+" : "−"}
                      <Money exact amount={pesos(Math.abs(selection.grossCents - selection.comparisonGrossCents))} />
                    </StatRow>
                  </>
                ) : null}
                {/* #598 «tasa en el resumen»: the applied rate, never the point's suggestion unannounced. */}
                <StatRow label={commissionInvalid ? "Comisión (revisa el porcentaje)" : `Comisión (${commissionPercentText(cutRate?.rate ?? pointRate, cutRate?.decimal)}%)`}>
                  {/* #598: no figure that depends on a rate the operator did not write is painted as known. */}
                  {commissionInvalid ? "—" : <Money exact amount={pesos(cutPlan.totals.commissionCents)} />}
                </StatRow>
                <StatRow label={`Neto para ${activeStore.name}`}>
                  {commissionInvalid ? "—" : <Money exact amount={pesos(cutPlan.totals.netCents)} />}
                </StatRow>
                <StatRow label="Costo vendido">
                  {cutPlan.totals.soldCostCents === null ? "Costo pendiente" : <Money exact amount={pesos(cutPlan.totals.soldCostCents)} />}
                </StatRow>
                <StatRow label="Ganancia después de comisión">
                  {commissionInvalid ? (
                    "—"
                  ) : cutPlan.totals.soldCostCents === null ? (
                    "Costo pendiente"
                  ) : (
                    <Money exact amount={pesos(cutPlan.totals.netCents - cutPlan.totals.soldCostCents)} />
                  )}
                </StatRow>
                {!!selection?.writeOffs?.length && (
                  <StatRow label="Resultado después de bajas">
                    {commissionInvalid ? "—" : cutPlan.totals.resultCents === null ? "Costo pendiente" : <Money exact amount={pesos(cutPlan.totals.resultCents)} />}
                  </StatRow>
                )}
              </div>
              )}
              <p>Quedan {cutPlan.totals.remainingUnits} piezas en el punto.</p>
            </>
          )}
        </div>
      </Dialog>

      <Dialog
        open={withdrawing}
        title="Retirar al almacén"
        onClose={() => setWithdrawing(false)}
        wide
        pinnedFooter
        pinnedNotice={
          // #598: same as the cut — the refusal reads right above the actions.
          withdrawError && (
            <p ref={withdrawErrorRef} tabIndex={-1} role="alert" className="text-sm text-danger">
              {withdrawError}
            </p>
          )
        }
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => setWithdrawing(false)}>
              Volver a selección
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                // #605 (H1): same rule as the corte — the intent of an
                // unknown outcome is never erased by cancelling.
                setWithdrawing(false);
                setWithdrawAttempt((attempt) => (attempt?.snapshot ? { ...attempt, detached: true, discarded: true } : null));
                setWithdrawError(null);
                setSelectionClearSignal((counter) => counter + 1);
              }}
            >
              Cancelar operación
            </Button>
            {withdrawAttempt?.reconciliationRequired && (
              <Button variant="secondary" onClick={startNewWithdrawAfterMismatch}>
                Iniciar otro retiro
              </Button>
            )}
            <Button
              disabled={busy || withdrawAttempt?.reconciliationRequired === true || withdrawTooLargeToCommit || !withdrawal.length || withdrawal.some((row) => row.shortUnits > 0)}
              onClick={() => void confirmWithdraw()}
            >
              Confirmar retiro
            </Button>
          </div>
        }
      >
        <div className="space-y-3">
          {withdrawAttempt?.previousOperation && (
            <p role="status" className="text-sm text-on-surface-soft">
              El retiro {withdrawAttempt.previousOperation.id} ya registró {withdrawAttempt.previousOperation.units} {withdrawAttempt.previousOperation.units === 1 ? "pieza" : "piezas"}. La captura editada no se aplicó; si confirmas esta selección, será una operación adicional. Ajusta las cantidades si querías reemplazarla.
            </p>
          )}
          {withdrawAttempt?.snapshot && (
            <p className="text-sm text-on-surface-soft">
              No llegó la respuesta del intento anterior. Si ya se había aplicado, confirmar de nuevo no lo duplica.
            </p>
          )}
          {withdrawTooLargeToCommit && (
            <p role="alert" className="text-sm text-danger">
              Este retiro toca demasiadas entregas y productos distintos para una sola operación. Retíralo en partes más pequeñas.
            </p>
          )}
          {withdrawal.some((row) => row.shortUnits > 0) && (
            <p role="alert" className="text-sm text-danger">
              Cambió la disponibilidad. Se conservó la cantidad capturada; vuelve a la selección y ajústala antes de confirmar el retiro.
            </p>
          )}
          <ul className="space-y-2">
            {withdrawal.map(({ dimension, entries, allocations, available, warehouse }) => (
              <li key={JSON.stringify(dimension)} className="border-b border-rule pb-2">
                <p className="font-semibold break-words">
                  {entries[0]?.productName ?? "Producto"}
                  {entries[0]?.variantColor ? ` · ${entries[0].variantColor}` : ""} × {dimension.quantity}
                </p>
                <p>
                  Punto {available} → {Math.max(0, available - dimension.quantity)}
                </p>
                {warehouse !== undefined && (
                  <p>
                    Almacén {warehouse} → {warehouse + dimension.quantity}
                  </p>
                )}
                {allocations.map((allocation) => {
                  const entry = entries.find((candidate) => candidate.id === allocation.entryId);
                  return (
                    <p key={allocation.entryId} className="text-xs">
                      {allocation.quantity} de la entrega del {formatDate(entry?.entryDate ?? "")} ·{" "}
                      {entry?.unitCostCents === undefined
                        ? "Costo pendiente"
                        : `${formatMoneyExact(pesos(entry.unitCostCents))} por pieza`}
                    </p>
                  );
                })}
              </li>
            ))}
          </ul>
        </div>
      </Dialog>

      <Dialog
        open={!!payingCorteOp}
        onClose={() => setPayingCorte(null)}
        title="Registrar cobro del corte"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPayingCorte(null)}>Cancelar</Button>
            <Button disabled={busy || !isRealDate(payDate)} onClick={() => void confirmPay()}>
              Registrar cobro
            </Button>
          </>
        }
      >
        {payingCorteOp ? (
          <div className="space-y-3">
            <p className="text-sm text-on-surface-soft">
              Importe completo: <span className="font-semibold text-on-surface"><Money exact amount={pesos(payingCorteOp.totals?.netCents ?? 0)} /></span>{" "}
              (corte del {formatDate(payingCorteOp.effectiveDate ?? "")}).
            </p>
            <TextField
              label="Fecha real del cobro"
              inputMode="numeric"
              placeholder="AAAA-MM-DD"
              value={payDate}
              onChange={(e) => setPayDate(e.target.value)}
            />
            <SelectField
              label="Medio"
              value={payMethod}
              onChange={(value) => setPayMethod(value as "cash" | "transfer")}
              options={[
                { value: "cash", label: "Efectivo" },
                { value: "transfer", label: "Transferencia" },
              ]}
            />
            <p className="text-xs text-on-surface-soft">
              La fecha decide en qué mes entra el dinero, aunque la venta quedó en el mes del corte.
            </p>
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={delivering}
        onClose={() => setDelivering(false)}
        title="Registrar entrega de exhibidores"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDelivering(false)}>Cancelar</Button>
            <Button
              disabled={busy || !exhibitorPlan || exhibitorPlan.filled.length === 0 || !exhibitorPlan.check.canDeliver}
              onClick={() => void confirmExhibitorDelivery()}
            >
              Entregar
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <TextField
            label="Fecha de entrega"
            inputMode="numeric"
            placeholder="AAAA-MM-DD"
            value={exhibDate}
            onChange={(e) => setExhibDate(e.target.value)}
          />
          <CheckboxField
            label="Entrega de apertura"
            caption="Identifica los exhibidores con los que abrió este punto; su costo se conserva como apertura aunque después se retiren."
            checked={exhibOpening}
            onChange={(checked) => setExhibOpening(checked)}
          />
          <div className="space-y-2">
            {exhibLines.map((line, index) => (
              <div key={line.key} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_5rem_7rem_auto] sm:items-end">
                <TextField
                  label="Exhibidor"
                  placeholder="p. ej. Tabla plegable"
                  value={line.name}
                  onChange={(e) => setExhibLines((prev) => prev.map((item, i) => (i === index ? { ...item, name: e.target.value } : item)))}
                />
                <TextField
                  label="Piezas"
                  inputMode="numeric"
                  placeholder="0"
                  value={line.qty}
                  onChange={(e) => setExhibLines((prev) => prev.map((item, i) => (i === index ? { ...item, qty: e.target.value } : item)))}
                />
                <TextField
                  label="Costo por pieza"
                  inputMode="decimal"
                  placeholder="pendiente"
                  value={line.cost}
                  onChange={(e) => setExhibLines((prev) => prev.map((item, i) => (i === index ? { ...item, cost: e.target.value } : item)))}
                />
                <Button
                  variant="ghost"
                  onClick={() => setExhibLines((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== index) : prev))}
                >
                  Quitar
                </Button>
              </div>
            ))}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setExhibLines((prev) => [...prev, { key: uid("exl"), name: "", qty: "", cost: "" }])}
            >
              + Agregar exhibidor
            </Button>
          </div>
          {exhibitorDialogTotal && exhibitorDialogTotal.cents > 0 ? (
            <p className="text-sm text-on-surface-soft">
              Total de la entrega:{" "}
              <span className="font-semibold text-on-surface"><Money exact amount={pesos(exhibitorDialogTotal.cents)} /></span>
              {exhibitorDialogTotal.pending > 0 ? ` · ${exhibitorDialogTotal.pending} ${exhibitorDialogTotal.pending === 1 ? "pieza queda" : "piezas quedan"} por valorar` : ""}
            </p>
          ) : null}
          {exhibitorPlan && exhibitorPlan.check.errors.length > 0 ? (
            <p className="text-xs text-danger">{exhibitorPlan.check.errors.join(" ")}</p>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={confirmingCostKey !== null}
        onClose={() => setConfirmingCostKey(null)}
        title="Confirmar costo del exhibidor"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmingCostKey(null)}>Cancelar</Button>
            <Button disabled={busy || parseAmount(confirmCostValue.trim()) === undefined} onClick={() => void confirmExhibitorCost()}>
              Confirmar costo
            </Button>
          </>
        }
      >
        {(() => {
          const group = exhibitorGroups.find((candidate) => candidate.key === confirmingCostKey) ?? null;
          if (!group) return null;
          const pending = group.pieces.filter((piece) => piece.withdrawnAt === undefined && piece.unitCostCents === undefined);
          return (
            <div className="space-y-3">
              <p className="text-sm text-on-surface-soft">
                {pending.length} {pending.length === 1 ? "pieza" : "piezas"} de «{group.name}» (entrega del {formatDate(group.deliveredAt)}) esperan su costo.
                Una vez confirmado, el importe queda sellado como evidencia.
              </p>
              <TextField
                label="Costo por pieza"
                inputMode="decimal"
                placeholder="p. ej. 104"
                value={confirmCostValue}
                onChange={(e) => setConfirmCostValue(e.target.value)}
              />
            </div>
          );
        })()}
      </Dialog>

      <Dialog
        open={withdrawingExhibitors}
        onClose={() => setWithdrawingExhibitors(false)}
        title="Retirar exhibidores"
        footer={
          <>
            <Button variant="ghost" onClick={() => setWithdrawingExhibitors(false)}>Cancelar</Button>
            <Button
              disabled={busy || !Object.values(exhibWithdrawQty).some((value) => Number(value) > 0) || !isRealDate(exhibWithdrawDate)}
              onClick={() => void confirmExhibitorWithdrawal()}
            >
              Retirar
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <TextField
            label="Fecha del retiro"
            inputMode="numeric"
            placeholder="AAAA-MM-DD"
            value={exhibWithdrawDate}
            onChange={(e) => setExhibWithdrawDate(e.target.value)}
          />
          <p className="text-sm text-on-surface-soft">
            Los exhibidores retirados dejan de contar en el costo asignado, pero la entrega y su fecha quedan en el historial.
          </p>
          <div className="max-h-80 space-y-1 overflow-y-auto">
            {assignedExhibitorGroups.map((group) => {
              const assigned = group.pieces.filter((piece) => piece.withdrawnAt === undefined);
              return (
                <div key={group.key} className="flex flex-wrap items-end justify-between gap-2 border-b border-rule pb-1 last:border-0">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-on-surface">
                      {group.name}
                      {group.opening ? " (apertura)" : ""}
                    </p>
                    <p className="text-xs text-on-surface-soft">
                      {assigned.length} asignado{assigned.length === 1 ? "" : "s"} · desde {formatDate(group.deliveredAt)}
                    </p>
                  </div>
                  <div className="w-24">
                    <TextField
                      label="Piezas"
                      inputMode="numeric"
                      placeholder="0"
                      value={exhibWithdrawQty[group.key] ?? ""}
                      onChange={(e) => setExhibWithdrawQty((prev) => ({ ...prev, [group.key]: e.target.value }))}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </Dialog>
    </Screen>
  );
}
