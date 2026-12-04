import { useEffect, useMemo, useState } from "react";
import { Badge, Button, Card, Screen, ScreenHeader, Sheet, TextField } from "../../design-system";
import { navigate } from "../../lib/router";
import {
  authorizeMonthlyClose,
  loadCloseReconciliation,
  loadStoreProfitDistributions,
  loadLatestClose,
  loadOrderPaymentsDocs,
  saveCloseReconciliation,
} from "../../app/firebase/firestoreData";
import {
  closeReconciliationDocId,
  reconcileCollections,
  type CloseReconciliationDoc,
  type PersonalCardCharge,
  type PriorDistributionTransfer,
} from "../../lib/collectionReconciliation";
import type { ProfitDistributionDoc } from "../../lib/profitDistribution";
import { parseAmount } from "../../lib/money";
import { uid } from "../../lib/ids";
import { formatDate, todayIso } from "../../lib/dates";
import { cdmxMonthKey, cdmxToday, monthlyClose, type CloseMonth } from "../../lib/monthlyClose";
import { pendingQueues, type Queue } from "../../lib/closeQueues";
import { buildCloseSnapshot, closeStatus, collectionsSourcesFingerprint, nextCloseVersion, type CloseSnapshotDoc } from "../../lib/closeAuthorization";
import { Dialog } from "../../design-system/Dialog";
import { useStore } from "../../app/StoreProvider";
import { formatMoneyExact } from "../../lib/money";
import type { OrderPayment } from "../../types";

const hasSubCentFraction = (text: string): boolean => {
  const amount = parseAmount(text);
  return amount != null && Math.abs(amount - Math.round(amount * 100) / 100) > 1e-9;
};

// #129 (etapa de solo lectura) · #455 — composición contractual del dashboard
// de cierre: una columna narrativa con protagonista de resultado, fórmula de
// 5 filas, cobros como flujo DISTINTO y pendientes agrupados por causa (nunca
// un feed de identificadores). No cierra periodos, no autoriza repartos, no
// mueve dinero; los desconocido jamás se pinta como $0.

/** The CURRENT CDMX calendar month (the device's timezone is irrelevant). */
function cdmxCurrentMonth(): CloseMonth {
  const [year, month] = cdmxMonthKey(new Date().toISOString()).split("-").map(Number);
  return { year, month };
}

function shiftMonth(base: CloseMonth, offset: number): CloseMonth {
  const zeroBased = base.year * 12 + (base.month - 1) + offset;
  return { year: Math.floor(zeroBased / 12), month: (zeroBased % 12) + 1 };
}

const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function readableReference(reference: string, date?: string): string {
  if (/^corte_(?:corr_)?/i.test(reference)) return date ? `Corte del ${formatDate(date)}` : "Corte del punto";
  return reference;
}

/** Signed, 2-decimal, es-MX — the formula's costs and expenses carry a minus. */
function signedMoney(cents: number): string {
  const plain = formatMoneyExact(Math.abs(cents) / 100);
  return cents < 0 ? `−${plain}` : plain;
}

/** One aligned formula row: label left, tabular amount right. `cents`
 * null = still loading — a dash placeholder, never a $0 (stable skeleton). */
function FormulaRow({
  label, cents, strong = false, signed = false, onOpen, openLabel,
}: {
  label: string;
  cents: number | null;
  strong?: boolean;
  signed?: boolean;
  /** #456: rows open their traceable detail — “¿De dónde salen estos $X?”. */
  onOpen?: () => void;
  openLabel?: string;
}) {
  const text = cents === null ? "—" : signed ? signedMoney(cents) : formatMoneyExact(cents / 100);
  const body = (
    <>
      <span className={strong ? "text-ink" : "text-on-surface-soft"}>{label}</span>
      <span className={`tnum ${strong ? "text-ink" : "text-on-surface"}`}>{text}</span>
    </>
  );
  if (!onOpen) {
    return <div className={`flex items-baseline justify-between gap-3 py-1 ${strong ? "font-semibold border-t border-rule" : ""}`}>{body}</div>;
  }
  return (
    <Button
      variant="ghost"
      onClick={onOpen}
      aria-label={openLabel ?? `Ver de dónde salen estos ${text}`}
      className={`px-1! py-1! min-h-0! w-full flex justify-between! gap-3 rounded! text-left tracking-normal! ${strong ? "font-semibold! border-t! border-rule!" : "font-normal!"}`}
    >
      {body}
    </Button>
  );
}

/** #456: one figure's drilldown — “¿De dónde salen estos $X?” with the
 * traceable rows, search, progressive load and exact reconciliation. */
function FigureDetailSheet({
  open, onClose, title, concept, rows, period, excluded, kindFilter = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  concept: string;
  rows: Array<{ date: string; reference: string; concept: string; amountCents: number; orderId?: string; customerName?: string; kind?: string }>;
  period: string;
  excluded?: Array<{ reference: string; amountCents: number; cause: string }>;
  /** #456 r2: composite sheets (ganancia/resultado) offer a kind filter. */
  kindFilter?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [visible, setVisible] = useState(50);
  const [kind, setKind] = useState<string>("todos");
  useEffect(() => { setQuery(""); setVisible(50); setKind("todos"); }, [open]);
  const filtered = rows.filter((row) => {
    if (kindFilter && kind !== "todos" && row.kind !== kind) return false;
    if (!query.trim()) return true;
    const needle = query.trim().toLowerCase();
    return `${readableReference(row.reference, row.date)} ${row.concept} ${row.customerName ?? ""}`.toLowerCase().includes(needle);
  });
  const sum = rows.reduce((total, row) => total + row.amountCents, 0);
  return (
    <Sheet open={open} onClose={onClose} title={title} contentClassName="max-w-2xl">
      <p className="text-xs text-on-surface-soft">{concept} · {period} · hora Centro de México</p>
      <div className="mt-3 grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2">
        <TextField label="Buscar por folio, clienta o concepto" value={query} onChange={(event) => setQuery(event.target.value)} />
        {kindFilter && (
          <div className="flex items-end gap-1">
            {["todos", "sale", "cost", "expense"].map((option) => (
              <Button key={option} size="sm" variant={kind === option ? "secondary" : "ghost"} onClick={() => setKind(option)}>
                {option === "todos" ? "Todo" : option === "sale" ? "Ventas" : option === "cost" ? "Costos" : "Gastos"}
              </Button>
            ))}
          </div>
        )}
      </div>
      <div className="mt-3 space-y-1 max-h-[50vh] overflow-y-auto">
        {filtered.slice(0, visible).map((row, index) => (
          <div key={`${row.reference}-${row.date}-${index}`} className="flex items-baseline justify-between gap-3 text-sm border-b border-rule/60 pb-1">
            <div className="min-w-0">
              <span className="tnum text-xs text-on-surface-soft">{row.date}</span>{" "}
              <span className="text-ink">{readableReference(row.reference, row.date)}</span>
              {row.customerName && <span className="text-on-surface-soft"> · {row.customerName}</span>}
              <span className="text-on-surface-soft"> · {row.concept}</span>
            </div>
            <div className="flex items-baseline gap-2 shrink-0">
              <span className="tnum">{signedMoney(row.amountCents)}</span>
              {row.orderId && (
                <Button size="sm" variant="ghost" className="px-2! py-0! min-h-0! text-xs!" onClick={() => navigate("/pedidos")}>
                  Ver
                </Button>
              )}
            </div>
          </div>
        ))}
        {filtered.length > visible && (
          <Button size="sm" variant="ghost" className="w-full" onClick={() => setVisible((v) => v + 100)}>
            Mostrar más ({filtered.length - visible} restantes)
          </Button>
        )}
      </div>
      <div className="mt-4 pt-3 border-t border-rule">
        <div className="flex items-baseline justify-between text-sm font-semibold">
          <span>Suma del detalle</span>
          <span className="tnum">{signedMoney(sum)}</span>
        </div>
        <p className="text-xs text-on-surface-soft mt-1">
          {rows.length} {rows.length === 1 ? "movimiento incluido" : "movimientos incluidos"}
          {excluded && excluded.length > 0 ? ` · ${excluded.length} por verificar` : ""} — cuadra con la cifra del panel.
        </p>
        {excluded && excluded.length > 0 && (
          <div className="mt-2">
            <p className="text-xs font-semibold text-on-surface">Fuera del total</p>
            {excluded.map((entry, index) => (
              <p key={index} className="text-xs text-on-surface-soft">
                {readableReference(entry.reference)} · {signedMoney(entry.amountCents)} — {entry.cause}
              </p>
            ))}
          </div>
        )}
      </div>
    </Sheet>
  );
}

/** #457: the filtered review QUEUE for one pending cause — same task, no
 * hash feeds. Search + state/affectation filters + progressive load; the
 * counts never claim a false zero («desconocido» ≠ «no afecta»). */
function QueueSheet({
  open, onClose, title, queue,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  queue: Queue;
}) {
  const [query, setQuery] = useState("");
  const [affectation, setAffectation] = useState<"todas" | "desconocido">("todas");
  const [visible, setVisible] = useState(20);
  useEffect(() => { setQuery(""); setAffectation("todas"); setVisible(20); }, [open]);
  const filtered = queue.rows.filter((row) => {
    if (affectation !== "todas" && row.affectsMonth !== affectation) return false;
    if (!query.trim()) return true;
    const needle = query.trim().toLowerCase();
    return `${row.reference} ${row.customerName} ${row.productName ?? ""}`.toLowerCase().includes(needle);
  });
  return (
    <Sheet open={open} onClose={onClose} title={title} contentClassName="max-w-2xl">
      <p className="text-xs text-on-surface-soft">
        {queue.total} por revisar · {queue.mesDesconocido} con periodo por determinar (desconocido, no «fuera del mes»)
      </p>
      <div className="mt-3 grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2">
        <TextField label="Buscar por folio, clienta o producto" value={query} onChange={(event) => setQuery(event.target.value)} />
        <div className="flex items-end">
          <Button size="sm" variant={affectation === "desconocido" ? "secondary" : "ghost"} onClick={() => setAffectation((v) => (v === "desconocido" ? "todas" : "desconocido"))}>
            Solo por determinar
          </Button>
        </div>
      </div>
      <div className="mt-3 space-y-2 max-h-[50vh] overflow-y-auto">
        {filtered.slice(0, visible).map((row) => (
          <div key={`${row.orderId}-${row.paymentId ?? row.reference}`} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-rule/60 pb-2">
            <div className="min-w-0">
              <p className="text-sm text-ink">
                {row.reference} · {row.customerName}
              </p>
              <p className="text-xs text-on-surface-soft">
                {row.concept}
                {row.productName ? ` · ${row.productName}${row.quantity ? ` ×${row.quantity}` : ""}` : ""}
                {typeof row.amountCents === "number" ? ` · ${formatMoneyExact(row.amountCents / 100)}` : ""}
              </p>
            </div>
            <Button size="sm" variant="secondary" onClick={() => navigate(row.linkPath)}>
              {row.linkPath === "/productos" ? "Ver producto" : row.linkPath.startsWith("/pedidos/") ? "Ver este pedido" : "Ver pedido"}
            </Button>
          </div>
        ))}
        {filtered.length > visible && (
          <Button size="sm" variant="ghost" className="w-full" onClick={() => setVisible((v) => v + 40)}>
            Cargar más ({filtered.length - visible} restantes)
          </Button>
        )}
        {filtered.length === 0 && <p className="text-sm text-on-surface-soft">Sin registros con esos criterios.</p>}
      </div>
      <p className="mt-3 text-xs text-ink-soft">
        Las correcciones se registran en la entidad de origen con evidencia; nada se inventa para «poner en verde».
      </p>
    </Sheet>
  );
}

/** #631: one personal card charge — date, amount, motive; stamped on add. */
function PersonalChargeForm({ onAdd }: { onAdd: (charge: PersonalCardCharge) => void }) {
  const [date, setDate] = useState(todayIso());
  const [amountText, setAmountText] = useState("");
  const [motive, setMotive] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[9rem_8rem_1fr_auto] sm:items-end">
      <TextField label="Fecha" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      <TextField label="Importe" inputMode="decimal" placeholder="0.00" value={amountText} onChange={(event) => setAmountText(event.target.value)} />
      <TextField label="Motivo" placeholder="p. ej. compra personal" value={motive} onChange={(event) => setMotive(event.target.value)} />
      <Button
        variant="ghost"
        onClick={() => {
          const amount = parseAmount(amountText);
          if (hasSubCentFraction(amountText)) {
            setError("Usa máximo dos decimales; no se redondean fracciones de centavo.");
            return;
          }
          if (!date || amount == null || amount <= 0 || !motive.trim()) {
            setError("Completa fecha, importe y motivo.");
            return;
          }
          setError(null);
          onAdd({
            id: `pc_${uid()}`,
            date,
            amountCents: Math.round(amount * 100),
            motive: motive.trim(),
            confirmedBy: "owner",
            confirmedAt: new Date().toISOString(),
          });
          setAmountText("");
          setMotive("");
        }}
      >
        Agregar
      </Button>
      {error && <p role="alert" className="text-xs text-danger sm:col-span-4">{error}</p>}
    </div>
  );
}

/** #631: one transfer that pays a PRIOR profit distribution. */
function PriorTransferForm({ onAdd }: { onAdd: (transfer: PriorDistributionTransfer) => void }) {
  const [date, setDate] = useState(todayIso());
  const [amountText, setAmountText] = useState("");
  const [distributionId, setDistributionId] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[9rem_8rem_1fr_auto] sm:items-end">
      <TextField label="Fecha" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      <TextField label="Importe" inputMode="decimal" placeholder="0.00" value={amountText} onChange={(event) => setAmountText(event.target.value)} />
      <TextField label="Reparto enlazado (opcional)" placeholder="id del reparto" value={distributionId} onChange={(event) => setDistributionId(event.target.value)} />
      <Button
        variant="ghost"
        onClick={() => {
          const amount = parseAmount(amountText);
          if (hasSubCentFraction(amountText)) {
            setError("Usa máximo dos decimales; no se redondean fracciones de centavo.");
            return;
          }
          if (!date || amount == null || amount <= 0) {
            setError("Completa fecha e importe.");
            return;
          }
          setError(null);
          onAdd({
            id: `tr_${uid()}`,
            date,
            amountCents: Math.round(amount * 100),
            medium: "transfer",
            ...(distributionId.trim() ? { distributionId: distributionId.trim() } : {}),
            confirmedBy: "owner",
            confirmedAt: new Date().toISOString(),
          });
          setAmountText("");
          setDistributionId("");
        }}
      >
        Agregar
      </Button>
      {error && <p role="alert" className="text-xs text-danger sm:col-span-4">{error}</p>}
    </div>
  );
}

export function MonthlyCloseScreen() {
  const { state, activeStore, stateStatus, draftOwnerId } = useStore();
  const [offset, setOffset] = useState(0);
  // #456: which figure's drilldown sheet is open (null = none).
  const [detail, setDetail] = useState<null | "sales" | "costs" | "expenses" | "margin" | "result" | "collections">(null);
  // #457: which review QUEUE is open (null = none).
  const [queue, setQueue] = useState<null | "pedidos" | "cobros" | "costo">(null);
  // #458: the period's AUTHORIZED snapshot (null = not closed) + confirm dialog.
  const [existingClose, setExistingClose] = useState<(CloseSnapshotDoc & { id: string }) | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [authorizing, setAuthorizing] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [paymentsByOrder, setPaymentsByOrder] = useState<Record<string, OrderPayment[]>>({});
  const [loadingPayments, setLoadingPayments] = useState(true);
  // #129: a failed cobros load must SAY so — silent $0 would read as "no hay
  // cobros" and mislead the preview.
  const [paymentsFailed, setPaymentsFailed] = useState(false);

  const month = useMemo(() => shiftMonth(cdmxCurrentMonth(), offset), [offset]);
  const storeOrders = useMemo(
    () => state.orders.filter((order) => order.storeId === activeStore?.id),
    [state.orders, activeStore?.id]
  );
  // Cobros on demand: only orders with delivery evidence or a pending legacy
  // anticipo can contribute dated cobros — the preview's own reads (no listener).
  const paymentOrderIds = useMemo(
    () => storeOrders
      .filter((order) => (order.deliveries?.length ?? 0) > 0 || order.deposit > 0 || (order.paymentsReceivedCents ?? 0) > 0)
      .map((order) => order.id),
    [storeOrders]
  );

  useEffect(() => {
    let alive = true;
    setLoadingPayments(true);
    loadOrderPaymentsDocs(paymentOrderIds)
      .then((loaded) => {
        if (alive) {
          setPaymentsByOrder(loaded);
          setPaymentsFailed(false);
        }
      })
      .catch(() => {
        if (alive) {
          setPaymentsByOrder({});
          setPaymentsFailed(true);
        }
      })
      .finally(() => {
        if (alive) setLoadingPayments(false);
      });
    return () => {
      alive = false;
    };
  }, [paymentOrderIds.join(",")]);

  const periodKey = `${month.year}-${String(month.month).padStart(2, "0")}`;
  const activeStoreId = activeStore?.id ?? "";
  useEffect(() => {
    let alive = true;
    if (!activeStoreId) return;
    loadLatestClose(activeStoreId, periodKey)
      .then((snapshot) => { if (alive) setExistingClose(snapshot); })
      .catch(() => { if (alive) setExistingClose(null); });
    return () => { alive = false; };
  }, [activeStoreId, periodKey]);

  // #631: the period's collections reconciliation — Fer's observed totals per
  // medium plus personal-card/prior-distribution annotations (owner writes).
  const [reconciliation, setReconciliation] = useState<CloseReconciliationDoc | null>(null);
  const [reconError, setReconError] = useState(false);
  const [observedCashText, setObservedCashText] = useState("");
  const [observedTransferText, setObservedTransferText] = useState("");
  const [personalCharges, setPersonalCharges] = useState<PersonalCardCharge[]>([]);
  const [priorTransfers, setPriorTransfers] = useState<PriorDistributionTransfer[]>([]);
  const [savingRecon, setSavingRecon] = useState(false);
  const [reconSaveError, setReconSaveError] = useState<string | null>(null);
  // #632: the BUSINESS total of the shared card statement Fer confirms.
  const [cardStatementText, setCardStatementText] = useState("");
  const [sharedCardStatementText, setSharedCardStatementText] = useState("");
  const [dueDateText, setDueDateText] = useState("");
  const [dueDateRemovalOpen, setDueDateRemovalOpen] = useState(false);
  const [dueDateRemovalReason, setDueDateRemovalReason] = useState("");
  const [dueDateChangeReason, setDueDateChangeReason] = useState("");
  const [statementRetirementOpen, setStatementRetirementOpen] = useState(false);
  const [statementRetirementReason, setStatementRetirementReason] = useState("");
  // #631 r2 (revisión): the identity whose reconciliation FINISHED loading —
  // drafts never survive an identity switch, and saving is disabled until the
  // load of the CURRENT store+period resolves (no crossing contexts).
  const [reconLoadedId, setReconLoadedId] = useState<string | null>(null);
  // The store's repartos, to resolve prior-distribution transfer links.
  const [distributions, setDistributions] = useState<ProfitDistributionDoc[]>([]);
  useEffect(() => {
    let alive = true;
    if (!activeStoreId) return;
    loadStoreProfitDistributions(activeStoreId)
      .then((docs) => { if (alive) setDistributions(docs); })
      .catch(() => { if (alive) setDistributions([]); });
    return () => { alive = false; };
  }, [activeStoreId]);
  useEffect(() => {
    let alive = true;
    const identity = `${activeStoreId}__${periodKey}`;
    if (!activeStoreId) return;
    // Reset FIRST: the previous period's doc/drafts must not render nor save
    // under this identity while its own load is in flight.
    setReconError(false);
    setReconciliation(null);
    setObservedCashText("");
    setObservedTransferText("");
    setPersonalCharges([]);
    setPriorTransfers([]);
    setCardStatementText("");
    setSharedCardStatementText("");
    setDueDateText("");
    setDueDateChangeReason("");
    setReconLoadedId(null);
    loadCloseReconciliation(activeStoreId, periodKey)
      .then((doc_) => {
        if (!alive) return;
        setReconciliation(doc_);
        setObservedCashText(typeof doc_?.observed?.cashCents === "number" ? String(doc_.observed.cashCents / 100) : "");
        setObservedTransferText(typeof doc_?.observed?.transferCents === "number" ? String(doc_.observed.transferCents / 100) : "");
        setPersonalCharges(doc_?.personalCardCharges ?? []);
        setPriorTransfers(doc_?.priorDistributionTransfers ?? []);
        setCardStatementText(typeof doc_?.cardStatement?.businessCents === "number" ? String(doc_.cardStatement.businessCents / 100) : "");
        setSharedCardStatementText(typeof doc_?.cardStatement?.sharedCents === "number" ? String(doc_.cardStatement.sharedCents / 100) : "");
        setDueDateText(doc_?.cardStatement?.dueDate ?? "");
        setReconLoadedId(identity);
      })
      .catch(() => {
        if (!alive) return;
        setReconError(true);
        setReconLoadedId(identity);
      });
    return () => { alive = false; };
  }, [activeStoreId, periodKey]);

  if (!activeStore) return null;
  const close = monthlyClose({
    storeId: activeStore.id,
    month,
    orders: storeOrders,
    paymentsByOrder,
    expenses: state.expenses,
    customers: state.customers ?? [],
    // #524: physical points' cortes/cobros fold into the month by their own
    // effective/real dates, with their channel subtotal.
    pointOperations: state.pointOperations,
    points: state.points,
  });

  // #455: skeleton of stable structure while anything is still loading — a
  // dash placeholder, never a $0 with a definitive look (#406 lesson).
  const loading = stateStatus !== "ready" || loadingPayments;
  const monthName = `${MONTH_NAMES[month.month - 1]} ${month.year}`;
  const isCurrentMonth = offset === 0;

  const c = close.coverage;
  const queues = pendingQueues({
    storeId: activeStore.id,
    month,
    coverage: c,
    orders: storeOrders,
    customers: state.customers ?? [],
  });
  // Grouped pendings: one row per CAUSE with a count and a human explanation —
  // never a feed of individual hashes.
  const pendings: Array<{ count: number; label: string; explanation: string; onOpen?: () => void }> = [];
  if (c.deliveredWithoutDate.length > 0) {
    pendings.push({
      count: c.deliveredWithoutDate.length,
      label: c.deliveredWithoutDate.length === 1 ? "pedido entregado sin fecha verificable" : "pedidos entregados sin fecha verificable",
      explanation: "No podemos determinar a qué mes pertenecen sus ventas.",
      onOpen: () => setQueue("pedidos"),
    });
  }
  if (c.unconfirmedCollections.length > 0) {
    pendings.push({
      count: c.unconfirmedCollections.length,
      label: c.unconfirmedCollections.length === 1 ? "cobro sin fecha" : "cobros sin fecha",
      explanation: "No sabemos en qué periodo debe reconocerse cada entrada de dinero.",
      onOpen: () => setQueue("cobros"),
    });
  }
  if (c.linesWithoutCost.length > 0) {
    const pieces = c.linesWithoutCost.reduce((sum, entry) => sum + entry.quantity, 0);
    pendings.push({
      count: pieces,
      label: pieces === 1 ? "producto vendido sin costo conocido" : "productos vendidos sin costo conocido",
      explanation: "Puede afectar la utilidad.",
      onOpen: () => setQueue("costo"),
    });
  }
  if (c.deliveredWithoutLine.length > 0) {
    const pieces = c.deliveredWithoutLine.reduce((sum, entry) => sum + entry.quantity, 0);
    pendings.push({
      count: pieces,
      label: pieces === 1 ? "pieza entregada que ya no está en el pedido" : "piezas entregadas que ya no están en el pedido",
      explanation: "La evidencia de entrega se conserva; la línea salió del pedido.",
    });
  }
  if (c.unreadableData.length > 0) {
    pendings.push({
      count: c.unreadableData.length,
      label: c.unreadableData.length === 1 ? "pedido con datos no interpretables" : "pedidos con datos no interpretables",
      explanation: "Un dato dañado impide leer este pedido; no se rompe el periodo.",
    });
  }

  // #631 r2: modifying an origin invalidates the affected verification — the
  // saved doc stores the fingerprint of the cobros it cotejó; a mismatch (or
  // a pre-fix doc without one) reads as INVALIDADA, never as «Guardada».
  const sourcesFingerprint = collectionsSourcesFingerprint(close);
  const reconciliationStale = !!reconciliation && reconciliation.sourceFingerprint !== sourcesFingerprint;

  // #458 r2: CDMX date (never the UTC slice — the UTC day rolls 6h early)
  // and the store's activation date: a mid-month activation makes the period
  // PARTIAL — never declared «íntegro» without an explicit PO policy.
  const official = closeStatus({
    month,
    today: cdmxToday(),
    close,
    existing: existingClose ?? undefined,
    activationDate: activeStore.createdAt?.slice(0, 10),
    // #631 r2: a saved reconciliation over OTHER sources is stale — the
    // period cannot be declared íntegro on top of a dead verification.
    reconciliationStale,
  });
  const isOwner = !!activeStore.ownerUid && activeStore.ownerUid === draftOwnerId;
  // Actor display: the owner reads as «la dueña» (platform users are not in
  // the store's state); any other actor keeps its UID (auditable).
  const ownerName = existingClose?.authorizedByUid === activeStore.ownerUid ? "la dueña" : existingClose?.authorizedByUid ?? "";

  // #631: pure derivation over the loaded doc + the drafts in the inputs.
  const observedCash = parseAmount(observedCashText);
  const observedTransfer = parseAmount(observedTransferText);
  const reconciliationView = reconcileCollections({
    registered: close.collectionsByMedium,
    observed: {
      ...(observedCash != null ? { cashCents: Math.round(observedCash * 100) } : {}),
      ...(observedTransfer != null ? { transferCents: Math.round(observedTransfer * 100) } : {}),
    },
    personalCardCharges: personalCharges,
    priorDistributionTransfers: priorTransfers,
    distributions,
  });

  async function saveReconciliation() {
    if (!activeStore || !isOwner) return;
    setReconSaveError(null);
    const cash = parseAmount(observedCashText) ?? null;
    const transfer = parseAmount(observedTransferText) ?? null;
    const businessStatement = parseAmount(cardStatementText);
    const sharedStatement = parseAmount(sharedCardStatementText);
    if ([observedCashText, observedTransferText, cardStatementText, sharedCardStatementText].some(hasSubCentFraction)) {
      setReconSaveError("Usa máximo dos decimales; no se redondean fracciones de centavo.");
      return;
    }
    if ((businessStatement != null && businessStatement < 0) || (sharedStatement != null && sharedStatement < 0)) {
      setReconSaveError("Los importes del estado de la tarjeta no pueden ser negativos.");
      return;
    }
    const previousDueDate = reconciliation?.cardStatement?.dueDate ?? null;
    const nextDueDate = dueDateText || null;
    const nextBusinessCents = businessStatement == null ? null : Math.round(businessStatement * 100);
    const nextSharedCents = sharedStatement == null ? null : Math.round(sharedStatement * 100);
    const statementAmountsChanged = nextBusinessCents !== (reconciliation?.cardStatement?.businessCents ?? null) ||
      nextSharedCents !== (reconciliation?.cardStatement?.sharedCents ?? null);
    if ((typeof reconciliation?.cardStatement?.businessCents === "number" && businessStatement == null) ||
      (typeof reconciliation?.cardStatement?.sharedCents === "number" && sharedStatement == null)) {
      setReconSaveError("Los importes confirmados siguen vigentes. Usa la acción explícita de retiro si deben quitarse.");
      return;
    }
    if (previousDueDate && !nextDueDate && !dueDateChangeReason) {
      setReconSaveError("Para quitar la fecha límite confirmada, usa la acción explícita de retiro.");
      return;
    }
    setSavingRecon(true);
    try {
      const savedAt = new Date().toISOString();
      const saved = await saveCloseReconciliation({
        id: closeReconciliationDocId(activeStore.id, periodKey),
        storeId: activeStore.id,
        period: periodKey,
        ...(cash !== null || transfer !== null
          ? { observed: { ...(cash !== null ? { cashCents: Math.round(cash * 100) } : {}), ...(transfer !== null ? { transferCents: Math.round(transfer * 100) } : {}) } }
          : {}),
        ...(personalCharges.length > 0 ? { personalCardCharges: personalCharges } : {}),
        ...(priorTransfers.length > 0 ? { priorDistributionTransfers: priorTransfers } : {}),
        ...(businessStatement != null || sharedStatement != null || nextDueDate || previousDueDate !== nextDueDate || reconciliation?.cardStatement?.dueDateHistory?.length || reconciliation?.cardStatement?.confirmationRetirements?.length ? {
          cardStatement: {
            ...(sharedStatement != null ? { sharedCents: Math.round(sharedStatement * 100) } : {}),
            ...(businessStatement != null ? { businessCents: Math.round(businessStatement * 100) } : {}),
            ...((businessStatement != null || sharedStatement != null) ? {
              confirmedBy: statementAmountsChanged ? draftOwnerId ?? "" : reconciliation?.cardStatement?.confirmedBy ?? reconciliation?.updatedBy ?? draftOwnerId ?? "",
              confirmedAt: statementAmountsChanged ? savedAt : reconciliation?.cardStatement?.confirmedAt ?? reconciliation?.updatedAt ?? savedAt,
            } : {}),
            ...(nextDueDate ? { dueDate: nextDueDate } : {}),
            ...(reconciliation?.cardStatement?.confirmationRetirements?.length ? { confirmationRetirements: reconciliation.cardStatement.confirmationRetirements } : {}),
            ...((reconciliation?.cardStatement?.dueDateHistory?.length || previousDueDate !== nextDueDate) ? {
              dueDateHistory: [
                ...(reconciliation?.cardStatement?.dueDateHistory ?? []),
                ...(previousDueDate !== nextDueDate ? [{
                  event: nextDueDate ? "due_date_changed" as const : "due_date_removed" as const,
                  previousDueDate,
                  nextDueDate,
                  ...(dueDateChangeReason ? { reason: dueDateChangeReason } : {}),
                  changedBy: draftOwnerId ?? "",
                  changedAt: savedAt,
                }] : []),
              ],
            } : {}),
          },
        } : {}),
        sourceFingerprint: collectionsSourcesFingerprint(close),
        revision: reconciliation?.revision ?? 0,
        updatedBy: draftOwnerId ?? "",
        updatedAt: savedAt,
      });
      setReconciliation(saved);
      setReconLoadedId(`${activeStore.id}__${periodKey}`);
      setDueDateChangeReason("");
    } catch (error) {
      setReconSaveError(error instanceof Error ? error.message : "No se pudo guardar la conciliación.");
    } finally {
      setSavingRecon(false);
    }
  }

  async function retireStatementConfirmation() {
    if (!activeStore || !reconciliation || !statementRetirementReason.trim()) return;
    const statement = reconciliation.cardStatement;
    if (typeof statement?.businessCents !== "number" && typeof statement?.sharedCents !== "number") return;
    const retiredAt = new Date().toISOString();
    setSavingRecon(true);
    setReconSaveError(null);
    try {
      const saved = await saveCloseReconciliation({
        ...reconciliation,
        cardStatement: {
          ...(statement.dueDate ? { dueDate: statement.dueDate } : {}),
          ...(statement.dueDateHistory?.length ? { dueDateHistory: statement.dueDateHistory } : {}),
          confirmationRetirements: [
            ...(statement.confirmationRetirements ?? []),
            {
              event: "statement_confirmation_retired",
              ...(typeof statement.sharedCents === "number" ? { previousSharedCents: statement.sharedCents } : {}),
              ...(typeof statement.businessCents === "number" ? { previousBusinessCents: statement.businessCents } : {}),
              previousConfirmedBy: statement.confirmedBy ?? reconciliation.updatedBy,
              previousConfirmedAt: statement.confirmedAt ?? reconciliation.updatedAt,
              reason: statementRetirementReason.trim(),
              retiredBy: draftOwnerId ?? "",
              retiredAt,
            },
          ],
        },
        revision: reconciliation.revision,
        updatedBy: draftOwnerId ?? "",
        updatedAt: retiredAt,
      });
      setReconciliation(saved);
      setCardStatementText("");
      setSharedCardStatementText("");
      setStatementRetirementOpen(false);
      setStatementRetirementReason("");
      setReconLoadedId(`${activeStore.id}__${periodKey}`);
    } catch (error) {
      setReconSaveError(error instanceof Error ? error.message : "No se pudo retirar la confirmación.");
    } finally {
      setSavingRecon(false);
    }
  }

  const resultCents = close.operatingResultCents;
  // #455 r2 (revisión): a partial estimate is indeterminate — even a positive
  // result gets the NEUTRAL tone while a cost is missing.
  const resultTone =
    resultCents < 0 ? "danger" : resultCents > 0 && !close.costCoverage.partialByMissingCost ? "success" : "default";
  const heroLabel = resultCents < 0 ? "PÉRDIDA OPERATIVA ESTIMADA" : "GANANCIA OPERATIVA ESTIMADA";

  return (
    <Screen>
      <ScreenHeader
        title="Cierre mensual"
        subtitle={`${monthName} · ${isCurrentMonth ? "Periodo en curso · " : existingClose ? "Cerrado · importes de la versión sellada" : "Vista preliminar"}`}
        action={
          <div className="flex items-center gap-1" aria-label="Cambio de mes">
            <Button variant="ghost" aria-label="Mes anterior" className="min-w-10" onClick={() => setOffset((v) => v - 1)}>‹</Button>
            <Button variant="ghost" aria-label="Mes siguiente" className="min-w-10" disabled={offset >= 0} onClick={() => setOffset((v) => Math.min(0, v + 1))}>›</Button>
          </div>
        }
        badge={pendings.length > 0 ? <Badge tone="warning">En revisión</Badge> : undefined}
      />

      <div className="mx-auto max-w-5xl space-y-4">
        {/* Protagonist: the period's operative result — never presented as
            available cash, never authorized from this screen. */}
        <Card>
          <p className="text-xs font-semibold tracking-wide text-on-surface-soft">
            {heroLabel}{" "}
            {close.costCoverage.partialByMissingCost && <Badge tone="warning">Estimación incompleta</Badge>}
          </p>
          <p className={`serif-display tnum text-4xl leading-tight mt-1 ${resultTone === "success" ? "text-success" : resultTone === "danger" ? "text-danger" : "text-ink"}`}>
            {loading ? "—" : existingClose ? signedMoney(existingClose.totals.operatingResultCents ?? resultCents) : signedMoney(resultCents)}
          </p>
          <p className="text-sm text-on-surface-soft mt-2">
            {existingClose
              ? "Importe de la versión sellada; los cambios posteriores generan una versión nueva."
              : "Este monto todavía no está autorizado para reparto."}
          </p>
        </Card>

        {/* The 5-row formula — aligned, tabular, subtotals as separators. */}
        {!loading && close.salesCents === 0 && close.expensesCents === 0 && close.collectionsCents === 0 ? (
          <Card>
            <p className="text-sm text-on-surface-soft">Todavía no hay entregas verificadas en este periodo.</p>
          </Card>
        ) : (
          <Card>
            <h3 className="text-sm font-semibold text-ink">¿Cómo llegamos a este resultado?</h3>
            {!loading && close.salesCents === 0 && (
              <p className="text-xs text-on-surface-soft mt-1">Todavía no hay entregas verificadas en este periodo.</p>
            )}
            <div className="mt-2">
              <FormulaRow label="Ventas de productos entregados" cents={loading ? null : close.salesCents} onOpen={() => setDetail("sales")} />
              {close.salesByChannel.map((channel) =>
                channel.channel === "puntos_fisicos" && channel.totalCents > 0 ? (
                  <FormulaRow key={channel.channel} label={`· ${channel.label}`} cents={loading ? null : channel.totalCents} onOpen={() => setDetail("sales")} />
                ) : null
              )}
              {/* #455 r3 (UX): net sales vs the operadora's notebook — the
                  returns line is VISIBLE, not hidden inside the drilldown. */}
              {!loading && close.posventaAdjustmentCents !== 0 && (
                <p className="text-xs text-on-surface-soft -mt-0.5">
                  Incluye {signedMoney(close.posventaAdjustmentCents)} de devoluciones y ajustes de posventa confirmados
                  este mes.
                </p>
              )}
              <FormulaRow label="Costo de los productos vendidos" cents={loading ? null : -close.costCents} signed onOpen={() => setDetail("costs")} />
              <FormulaRow label="Ganancia antes de gastos" cents={loading ? null : close.grossMarginCents} strong onOpen={() => setDetail("margin")} />
              <FormulaRow label="Gastos operativos del mes" cents={loading ? null : -close.expensesCents} signed onOpen={() => setDetail("expenses")} />
              <FormulaRow label="Resultado operativo" cents={loading ? null : close.operatingResultCents} strong onOpen={() => setDetail("result")} />
            </div>
          </Card>
        )}

        {/* Collections: a DIFFERENT flow — money received in the period, never
            an extra profit line inside the formula. */}
        <Card>
          <div className="flex items-baseline justify-between gap-3">
            <Button variant="ghost" onClick={() => setDetail("collections")} className="px-0! py-0! min-h-0! text-left text-sm! font-semibold! text-ink hover:underline!">
              Dinero recibido durante {MONTH_NAMES[month.month - 1]}
            </Button>
            <span className="text-xs rounded-full border border-edge px-2 py-0.5 text-on-surface-soft">Por fecha de cobro</span>
          </div>
          <p className={`serif-display tnum text-2xl mt-1 ${paymentsFailed ? "text-on-surface-soft" : "text-ink"}`}>
            {loading ? "—" : paymentsFailed ? "no disponibles" : formatMoneyExact(close.collectionsCents / 100)}
          </p>
          <p className="text-sm text-on-surface-soft mt-2">
            Incluye pagos registrados en {MONTH_NAMES[month.month - 1]}, aunque correspondan a ventas de otros meses o anticipos.
            No representa una ganancia adicional.
          </p>
          {/* #456: groups reconcile the origin of the money; the sales≠collections
              gap is a DATES difference, never an invented profit or loss. */}
          {close.collectionGroups.length > 0 && (
            <div className="mt-3">
              {close.collectionGroups.map((group) => (
                <div key={group.group} className="flex items-baseline justify-between gap-3 text-sm border-b border-rule/60 py-1">
                  <span className="text-on-surface-soft">
                    {group.label} <span className="text-xs">({group.count})</span>
                  </span>
                  <span className="tnum">{formatMoneyExact(group.totalCents / 100)}</span>
                </div>
              ))}
              <p className="text-xs text-on-surface-soft mt-2">
                Ventas y cobros se agrupan por fechas distintas: la venta cuenta al entregarse; el cobro, al entrar el dinero.
                La diferencia entre ambas cifras no es una ganancia ni un faltante.
              </p>
            </div>
          )}
        </Card>

        {/* #631: guided collections reconciliation — registered vs observed per
            medium. A difference STAYS a difference; personal card charges and
            prior-distribution transfers annotate without inventing moves. */}
        {!loading && (
          <Card>
            <h3 className="text-sm font-semibold text-ink">Conciliación de cobros</h3>
            <p className="text-xs text-on-surface-soft mt-0.5">
              Contrasta lo registrado con lo que observaste en tu estado de cuenta o arqueo, por medio. Una diferencia queda pendiente: no se clasifica sola.
            </p>
            {reconError && <p role="alert" className="text-sm text-danger mt-2">No se pudo cargar la conciliación del periodo.</p>}
            <div className="mt-2 space-y-2">
              {reconciliationView.media.map((row) => (
                <div key={row.medium} className="flex flex-wrap items-end justify-between gap-2 border-b border-rule/60 pb-2 last:border-0">
                  <div>
                    <p className="text-sm text-ink">{row.label}</p>
                    <p className="text-xs text-on-surface-soft">Registrado: <span className="tnum">{formatMoneyExact(row.registeredCents / 100)}</span></p>
                  </div>
                  <div className="flex items-end gap-2">
                    {isOwner ? (
                      <div className="w-36">
                        <TextField
                          label={`Observado (${row.label.toLowerCase()})`}
                          inputMode="decimal"
                          placeholder="0.00"
                          value={row.medium === "cash" ? observedCashText : observedTransferText}
                          onChange={(event) => (row.medium === "cash" ? setObservedCashText(event.target.value) : setObservedTransferText(event.target.value))}
                        />
                      </div>
                    ) : (
                      <p className="text-xs tnum text-on-surface-soft">
                        Observado: {row.observedCents === null ? "sin cotejar" : formatMoneyExact(row.observedCents / 100)}
                      </p>
                    )}
                    <span className="pb-2 text-xs">
                      {row.status === "cuadra" && <Badge tone="success">{row.attributedCents > 0 ? `cuadra · ${signedMoney(row.attributedCents)} de repartos previos` : "cuadra"}</Badge>}
                      {row.status === "diferencia_pendiente" && <Badge tone="warning">diferencia {signedMoney(row.differenceCents ?? 0)}{row.attributedCents > 0 ? ` · ${signedMoney(row.attributedCents)} de repartos previos` : ""}</Badge>}
                      {row.status === "sin_cotejar" && <Badge>sin cotejar</Badge>}
                    </span>
                  </div>
                </div>
              ))}
              {close.collectionsByMedium.undatedCents > 0 && (
                <p className="text-xs text-on-surface-soft">
                  Cobros «Fecha por confirmar» por {formatMoneyExact(close.collectionsByMedium.undatedCents / 100)} quedan fuera del cotejo hasta registrar su fecha.
                </p>
              )}
              {(close.collectionsByMedium.adjustmentsCents ?? 0) !== 0 && (
                <p className="text-xs text-on-surface-soft">
                  Ajustes correctivos sin medio por {signedMoney(close.collectionsByMedium.adjustmentsCents)} participan en el total registrado.
                </p>
              )}
              {reconciliationView.notes
                .filter((note) => note.includes("reparto") || note.includes("ajustes correctivos sin medio"))
                .map((note) => (
                  <p key={note} className="text-xs text-on-surface-soft">{note}</p>
                ))}
            </div>

            {isOwner && (
              <div className="mt-3 space-y-2">
                <p className="text-sm font-semibold text-ink">Cargo personal de la tarjeta</p>
                <PersonalChargeForm onAdd={(charge) => setPersonalCharges((prev) => [...prev, charge])} />
                {personalCharges.map((charge) => (
                  <p key={charge.id} className="text-xs text-on-surface-soft">
                    {formatDate(charge.date)} · <span className="tnum">{formatMoneyExact(charge.amountCents / 100)}</span> fuera de gastos de tienda — {charge.motive}
                  </p>
                ))}
                {reconciliationView.personalCardChargesCents > 0 && (
                  <p className="text-xs text-on-surface-soft">
                    Total personal: <span className="tnum">{formatMoneyExact(reconciliationView.personalCardChargesCents / 100)}</span>
                  </p>
                )}

                <p className="pt-2 text-sm font-semibold text-ink">Estado de la tarjeta compartida</p>
                <p className="text-xs text-on-surface-soft">
                  Captura el total compartido y la parte identificada como negocio. Lo restante sigue «sin clasificar»: no se considera deuda de la tienda ni gasto personal.
                </p>
                <div className="max-w-xs">
                  <TextField
                    label="Total del estado compartido (opcional)"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={sharedCardStatementText}
                    onChange={(event) => setSharedCardStatementText(event.target.value)}
                  />
                  <TextField
                    label="Negocio en el estado (opcional)"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={cardStatementText}
                    onChange={(event) => setCardStatementText(event.target.value)}
                  />
                  {(typeof reconciliation?.cardStatement?.sharedCents === "number" || typeof reconciliation?.cardStatement?.businessCents === "number") && (
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-on-surface-soft">
                      <p>
                        Confirmado actualmente: {typeof reconciliation.cardStatement.sharedCents === "number" ? `compartido ${formatMoneyExact(reconciliation.cardStatement.sharedCents / 100)}` : ""}
                        {typeof reconciliation.cardStatement.sharedCents === "number" && typeof reconciliation.cardStatement.businessCents === "number" ? " · " : ""}
                        {typeof reconciliation.cardStatement.businessCents === "number" ? `negocio ${formatMoneyExact(reconciliation.cardStatement.businessCents / 100)}` : ""}
                      </p>
                      <Button size="sm" variant="ghost" disabled={savingRecon} onClick={() => { setStatementRetirementReason(""); setStatementRetirementOpen(true); }}>Retirar confirmación de importes</Button>
                    </div>
                  )}
                  <TextField
                    label="Fecha límite de pago (del estado de cuenta)"
                    type="date"
                    value={dueDateText}
                    onChange={(event) => { setDueDateText(event.target.value); setDueDateChangeReason(""); }}
                  />
                  {reconciliation?.cardStatement?.dueDate && (
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-on-surface-soft">
                      <span>Fecha límite confirmada: {formatDate(reconciliation.cardStatement.dueDate)}</span>
                      <Button size="sm" variant="ghost" onClick={() => { setDueDateRemovalReason(""); setDueDateRemovalOpen(true); }}>Quitar fecha confirmada</Button>
                    </div>
                  )}
                </div>

                <p className="pt-2 text-sm font-semibold text-ink">Transferencia de reparto previo</p>
                <PriorTransferForm onAdd={(transfer) => setPriorTransfers((prev) => [...prev, transfer])} />
                {priorTransfers.map((transfer) => (
                  <p key={transfer.id} className="text-xs text-on-surface-soft">
                    {formatDate(transfer.date)} · <span className="tnum">{formatMoneyExact(transfer.amountCents / 100)}</span> de un reparto previo
                    {transfer.distributionId ? ` (${transfer.distributionId})` : ""} — no es gasto ni venta de este periodo.
                  </p>
                ))}
              </div>
            )}

            {isOwner && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={savingRecon || reconLoadedId !== `${activeStoreId}__${periodKey}`}
                  onClick={saveReconciliation}
                >
                  {savingRecon ? "Guardando…" : "Guardar conciliación"}
                </Button>
                {reconSaveError && <p role="alert" className="text-sm text-danger">{reconSaveError}</p>}
                {!reconSaveError && reconciliationStale && (
                  <p className="text-xs text-warning">
                    Invalidada · los cobros cambiaron después de cotejarse (revisión {reconciliation?.revision}). Vuelve a cotejar y guarda.
                  </p>
                )}
                {!reconSaveError && !reconciliationStale && reconciliation && (
                  <p className="text-xs text-on-surface-soft">Guardada · revisión {reconciliation.revision}</p>
                )}
              </div>
            )}
          </Card>
        )}

        <Dialog
          open={dueDateRemovalOpen}
          title="Quitar fecha límite confirmada"
          onClose={() => setDueDateRemovalOpen(false)}
          footer={(
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setDueDateRemovalOpen(false)}>Cancelar</Button>
              <Button
                disabled={!dueDateRemovalReason.trim()}
                onClick={() => {
                  setDueDateText("");
                  setDueDateChangeReason(dueDateRemovalReason.trim());
                  setDueDateRemovalOpen(false);
                }}
              >Confirmar retiro</Button>
            </div>
          )}
        >
          <p className="text-sm text-on-surface">La fecha se quitará al guardar la conciliación. La obligación y el importe reservado no cambian.</p>
          <TextField label="Motivo del retiro" value={dueDateRemovalReason} onChange={(event) => setDueDateRemovalReason(event.target.value)} />
        </Dialog>

        <Dialog
          open={statementRetirementOpen}
          title="Retirar confirmación de importes"
          onClose={() => { if (!savingRecon) setStatementRetirementOpen(false); }}
          footer={(
            <div className="flex justify-end gap-2">
              <Button variant="secondary" disabled={savingRecon} onClick={() => setStatementRetirementOpen(false)}>Cancelar</Button>
              <Button disabled={savingRecon || !statementRetirementReason.trim()} onClick={() => void retireStatementConfirmation()}>
                {savingRecon ? "Retirando…" : "Confirmar retiro"}
              </Button>
            </div>
          )}
        >
          <p className="text-sm text-on-surface">Se retirarán los importes activos, sin registrar un saldo de $0 ni borrar el historial. La obligación y la disponibilidad se recalcularán con la evidencia restante.</p>
          <TextField label="Motivo del retiro" value={statementRetirementReason} onChange={(event) => setStatementRetirementReason(event.target.value)} />
        </Dialog>

        {paymentsFailed && (
          <Card className="bg-terracotta-soft/60! ring-terracotta/20">
            <p className="text-sm font-semibold text-terracotta">No se pudieron cargar los cobros.</p>
            <p className="text-xs text-on-surface-soft">
              Ventas y gastos no dependen de ellos; los cobros de este mes quedan como no disponibles.
              Revisa tu conexión y vuelve a entrar.
            </p>
          </Card>
        )}

        {/* Grouped pendings: one row per cause. No empty warning container. */}
        {pendings.length > 0 ? (
          <Card>
            <h3 className="text-sm font-semibold text-ink">⚠ Hay información pendiente de revisar</h3>
            <div className="mt-2 space-y-2">
              {pendings.map((pending) => (
                <div key={pending.label} className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <p className="text-sm text-ink">
                      {pending.count} {pending.label}
                    </p>
                    <p className="text-xs text-on-surface-soft">{pending.explanation}</p>
                  </div>
                  {pending.onOpen && (
                    <Button size="sm" variant="secondary" onClick={pending.onOpen}>
                      Revisar
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </Card>
        ) : (
          !loading && storeOrders.length > 0 && (
            <p className="text-sm text-on-surface-soft px-1">Sin pendientes detectados para este periodo.</p>
          )
        )}

        {/* #458: Revisión antes de cerrar — the formal act, owner-only. */}
        {official.state === "cerrado" && existingClose ? (
          <Card>
            <div className="flex items-baseline justify-between gap-3">
              <h3 className="text-sm font-semibold text-ink">
                Cerrado <Badge tone="success">versión {existingClose.version}</Badge>
              </h3>
              <Button size="sm" variant="secondary" onClick={() => navigate("/productos/reparto")}>
                Ir a reparto de utilidades
              </Button>
            </div>
            {/* The SEALED amounts govern — the live preview never overwrites them. */}
            <div className="mt-2 space-y-1">
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-on-surface-soft">Ventas selladas</span>
                <span className="tnum">{formatMoneyExact((existingClose.totals.salesCents ?? 0) / 100)}</span>
              </div>
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-on-surface-soft">Costo sellado</span>
                <span className="tnum">{formatMoneyExact((existingClose.totals.costCents ?? 0) / 100)}</span>
              </div>
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-on-surface-soft">Gastos sellados</span>
                <span className="tnum">{formatMoneyExact((existingClose.totals.expensesCents ?? 0) / 100)}</span>
              </div>
              <div className="flex items-baseline justify-between text-sm font-semibold border-t border-rule pt-1">
                <span className="text-ink">Resultado sellado</span>
                <span className="tnum">{formatMoneyExact((existingClose.totals.operatingResultCents ?? 0) / 100)}</span>
              </div>
            </div>
            {/* Divergence: later edits recalculate a DIFFERENT live figure —
                visible, never silently overriding the sealed version. */}
            {typeof existingClose.totals.operatingResultCents === "number" &&
              existingClose.totals.operatingResultCents !== close.operatingResultCents && (
                <p className="text-xs text-warning mt-2">
                  El recálculo actual ({formatMoneyExact(close.operatingResultCents / 100)}) difiere del periodo sellado:
                  los datos cambiaron tras el cierre.
                </p>
              )}
            <p className="text-xs text-on-surface-soft mt-1">
              Autorizado por {ownerName || "la dueña"} el {official.closedAt?.slice(0, 10)}. Los importes de esta versión son
              inmutables; correcciones posteriores generan una nueva versión (#202), nunca editan ésta.
            </p>
          </Card>
        ) : official.state !== "en_curso" || existingClose === null ? (
          <Card>
            <h3 className="text-sm font-semibold text-ink">Revisión antes de cerrar</h3>
            {official.state === "en_curso" ? (
              <p className="text-xs text-on-surface-soft mt-1">El mes aún no termina — un cierre sólo puede autorizarse al finalizar el periodo.</p>
            ) : official.impediments.length > 0 ? (
              <div className="mt-2 space-y-1">
                {official.impediments.map((impediment) => (
                  <div key={impediment.reason} className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="text-sm text-on-surface">· {impediment.reason}</p>
                    {impediment.queue && (
                      <Button size="sm" variant="ghost" className="px-0!" onClick={() => setQueue(impediment.queue!)}>
                        Revisar {impediment.queue === "pedidos" ? "pedidos" : impediment.queue === "cobros" ? "cobros" : "costo"}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            ) : isOwner ? (
              <div className="mt-2">
                <p className="text-xs text-on-surface-soft">
                  Periodo íntegro y verificado. Cerrar fija una versión del periodo; no autoriza ni realiza un reparto.
                </p>
                <Button className="mt-2" onClick={() => setConfirmClose(true)}>Cerrar {close.monthLabel}</Button>
              </div>
            ) : (
              <p className="text-xs text-on-surface-soft mt-1">
                Periodo verificado. Solo la dueña de la tienda puede confirmar este cierre.
              </p>
            )}
            {/* #594: a refusal reads where the operator is looking — inside the
                confirmation while it stays open, on the card once it closed. */}
            {closeError && !confirmClose && <p role="alert" className="text-xs text-danger mt-2">{closeError}</p>}
          </Card>
        ) : null}

        <Dialog
          open={confirmClose}
          title={`Confirmar cierre de ${close.monthLabel}`}
          onClose={() => setConfirmClose(false)}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setConfirmClose(false)}>Cancelar</Button>
              <Button
                disabled={authorizing}
                onClick={() => {
                  setAuthorizing(true);
                  setCloseError(null);
                  const snapshot = buildCloseSnapshot({
                    storeId: activeStore.id,
                    close,
                    uid: draftOwnerId,
                    now: new Date().toISOString(),
                    version: nextCloseVersion(existingClose?.version),
                  });
                  authorizeMonthlyClose(snapshot, state.pointOperations)
                    .then(() => {
                      setConfirmClose(false);
                      return loadLatestClose(activeStore.id, periodKey);
                    })
                    .then((latest) => setExistingClose(latest))
                    .catch((error: unknown) => {
                      if (error instanceof Error && error.name === "PointCloseConflict") {
                        setConfirmClose(false);
                        setCloseError(error.message);
                      } else {
                        setCloseError("No se pudo autorizar el cierre. Revisa tu conexión; si persiste, verifica que eres la dueña de la tienda.");
                      }
                    })
                    .finally(() => setAuthorizing(false));
                }}
              >
                {authorizing ? "Autorizando…" : "Confirmar cierre"}
              </Button>
            </div>
          }
        >
          <p className="text-sm text-on-surface">
            Ventas {formatMoneyExact(close.salesCents / 100)} · Costo {formatMoneyExact(close.costCents / 100)} · Gastos{" "}
            {formatMoneyExact(close.expensesCents / 100)} · Resultado {formatMoneyExact(close.operatingResultCents / 100)} · Cobros{" "}
            {formatMoneyExact(close.collectionsCents / 100)}.
          </p>
          <p className="text-xs text-on-surface-soft mt-2">
            Cobertura del periodo: {close.coverage.complete ? "completa" : "incompleta"}. Cerrar fija una versión
            inmutable del periodo a tu nombre. No autoriza ni realiza un reparto; las correcciones posteriores generan
            versiones nuevas, nunca editan ésta.
          </p>
          {closeError && <p role="alert" className="text-sm text-danger mt-3">{closeError}</p>}
        </Dialog>

        <p className="text-xs text-ink-soft px-1">
          Vista preliminar: ventas al confirmar entrega de cada pieza, cobros en su fecha real, gastos contados una sola vez.
          El cierre oficial y los repartos quedan para su etapa operativa.
        </p>
      </div>

      {/* #456 drilldowns — the same-task detail for every figure. */}
      <FigureDetailSheet
        open={detail === "sales"} onClose={() => setDetail(null)}
        title={`¿De dónde salen estas ${formatMoneyExact(close.salesCents / 100)}?`}
        concept="Ventas de productos entregados" period={monthName}
        rows={close.details.sales}
      />
      <FigureDetailSheet
        open={detail === "costs"} onClose={() => setDetail(null)}
        title={`¿De dónde salen estos ${formatMoneyExact(close.costCents / 100)}?`}
        concept="Costo de los productos vendidos" period={monthName}
        rows={close.details.costs}
      />
      <FigureDetailSheet
        open={detail === "margin"} onClose={() => setDetail(null)}
        title={`¿De dónde salen estas ${formatMoneyExact(close.grossMarginCents / 100)}?`}
        concept="Ganancia antes de gastos (ventas − costo)" period={monthName}
        rows={[...close.details.sales, ...close.details.costs]} kindFilter
      />
      <FigureDetailSheet
        open={detail === "expenses"} onClose={() => setDetail(null)}
        title={`¿De dónde salen estos ${formatMoneyExact(close.expensesCents / 100)}?`}
        concept="Gastos operativos del mes" period={monthName}
        rows={close.details.expenses}
      />
      <FigureDetailSheet
        open={detail === "result"} onClose={() => setDetail(null)}
        title={`¿De dónde salen estas ${formatMoneyExact(close.operatingResultCents / 100)}?`}
        concept="Resultado operativo (ventas − costo − gastos)" period={monthName}
        rows={[...close.details.sales, ...close.details.costs, ...close.details.expenses]} kindFilter
      />
      {/* #457 review queues — same task, filtered and searchable. */}
      <QueueSheet open={queue === "pedidos"} onClose={() => setQueue(null)} title="Pedidos entregados sin fecha" queue={queues.pedidosSinFecha} />
      <QueueSheet open={queue === "cobros"} onClose={() => setQueue(null)} title="Cobros sin fecha" queue={queues.cobrosSinFecha} />
      <QueueSheet open={queue === "costo"} onClose={() => setQueue(null)} title="Productos sin costo" queue={queues.sinCosto} />

      <FigureDetailSheet
        open={detail === "collections"} onClose={() => setDetail(null)}
        title={paymentsFailed ? "Cobros no disponibles" : `¿De dónde salen estos ${formatMoneyExact(close.collectionsCents / 100)}?`}
        concept="Dinero recibido durante el mes" period={monthName}
        rows={close.details.collections}
        excluded={close.details.excludedCollections}
      />
    </Screen>
  );
}
