import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Card, Dialog, Money, Screen, ScreenHeader, SelectField, TextField } from "../../design-system";
import { parseAmount } from "../../lib/money";
import { uid } from "../../lib/ids";
import {
  accumulatedLossBefore,
  latestClosePerPeriod,
  buildProfitDistributionDoc,
  pendingDistributionCents,
  proposeDistribution,
  type ProfitDistributionDoc,
} from "../../lib/profitDistribution";
import type { CloseSnapshotDoc } from "../../lib/closeAuthorization";
import { cardObligations, distributionAvailability, purchaseCardCharges } from "../../lib/cardCycles";
import { positionOfStore } from "../financial/position";
import {
  authorizeProfitDistribution,
  loadCloseReconciliations,
  loadClosesForStore,
  loadProfitDistributions,
  loadStoreProfitDistributions,
} from "../../app/firebase/firestoreData";
import { useStore } from "../../app/StoreProvider";
import type { CloseReconciliationDoc } from "../../lib/collectionReconciliation";

// #459 — REPARTO DE UTILIDADES (real): sobre un periodo CERRADO (#458).
// Resumen disponible por resultados, autorización exclusiva de la dueña del
// monto que ella decida (≤ máximo), motor canónico 50/30/20 de #128 sobre lo
// AUTORIZADO, historial del periodo. La liquidez desconocida nunca se afirma
// como cero ni como efectivo disponible. La simulación pura vive aparte
// (Simulador de reparto): aquí NO hay escenarios hipotéticos ni pagos.

const cents = (text: string): number => {
  const parsed = parseAmount(text);
  return parsed == null ? 0 : Math.round(parsed * 100);
};

// #219 (Cierre/Reparto audit): a REAL money authorization never rounds a
// sub-cent fraction silently — the operator must see the rejection. Compare
// in PESOS after canonical rounding (same contract as Cobros/Compras).
const hasSubCentFraction = (text: string): boolean => {
  const parsed = parseAmount(text);
  return parsed != null && Math.abs(parsed - Math.round(parsed * 100) / 100) > 1e-9;
};

const money = (value: number) =>
  `${value < 0 ? "−" : ""}$${(Math.abs(value) / 100).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type StoreLiquidityEvidence =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; storeId: string; reconciliations: CloseReconciliationDoc[]; distributions: Array<ProfitDistributionDoc & { id: string }> };

const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function periodLabel(period: string): string {
  const [year, month] = period.split("-").map(Number);
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

export function ProfitDistributionScreen() {
  const { state, payments, financial, loadFinancialPosition, activeStore, draftOwnerId, stateStatus, retryStateLoad } = useStore();
  const [closes, setCloses] = useState<Array<CloseSnapshotDoc & { id: string }>>([]);
  const [distributions, setDistributions] = useState<Array<ProfitDistributionDoc & { id: string }>>([]);
  const [distributionLoad, setDistributionLoad] = useState<{ period: string; status: "loading" | "ready" | "error" }>({ period: "", status: "loading" });
  const [distributionAttempt, setDistributionAttempt] = useState(0);
  const [period, setPeriod] = useState<string>("");
  const [amountText, setAmountText] = useState("");
  const [authorizing, setAuthorizing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [liquidityEvidence, setLiquidityEvidence] = useState<StoreLiquidityEvidence>({ status: "loading" });
  const [liquidityAttempt, setLiquidityAttempt] = useState(0);
  // #459 r5: authorizing money is a two-step action — the button only opens
  // the review; nothing writes without the explicit «Autorizar» confirmation
  // (AGENTS: seguridad antes que velocidad).
  const [review, setReview] = useState<{ amountCents: number; split: { ferCents: number; oliviaCents: number; investorCents: number } } | null>(null);
  // #459 r6: one STABLE intent id per attempt — a retry after a lost response
  // replays it (idempotent); a NEW authorization mints a fresh one, so two
  // legitimate authorizations of the same amount never collapse.
  const intentIdRef = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    if (!activeStore) return;
    loadClosesForStore(activeStore.id)
      .then((allLoaded) => {
        if (!alive) return;
        // v2 supersedes v1 (#202): the picker and the loss history see ONE
        // version per period — never double-counted.
        const latest = latestClosePerPeriod(allLoaded);
        setCloses(latest);
        setPeriod((current) => current || latest[latest.length - 1]?.period || "");
        setLoaded(true);
      })
      .catch(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, [activeStore?.id]);

  useEffect(() => {
    let alive = true;
    if (!activeStore || !period) return;
    setDistributionLoad({ period, status: "loading" });
    loadProfitDistributions(activeStore.id, period)
      .then((list) => {
        if (!alive) return;
        setDistributions(list);
        setDistributionLoad({ period, status: "ready" });
      })
      .catch(() => { if (alive) setDistributionLoad({ period, status: "error" }); });
    return () => { alive = false; };
  }, [activeStore?.id, period, distributionAttempt]);

  // #632 r2: the SAME liquidity view Inicio shows — committed funds and card
  // obligations must be visible HERE, where the money is authorized, not only
  // on the position card. Read-once loads; no listeners.
  useEffect(() => {
    if (activeStore && financial.status === "idle") void loadFinancialPosition();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStore?.id, financial.status]);
  useEffect(() => {
    let alive = true;
    if (!activeStore) return;
    const storeId = activeStore.id;
    setLiquidityEvidence({ status: "loading" });
    Promise.all([loadStoreProfitDistributions(storeId), loadCloseReconciliations(storeId)])
      .then(([distributions, reconciliations]) => {
        if (alive) setLiquidityEvidence({ status: "ready", storeId, distributions, reconciliations });
      })
      .catch(() => { if (alive) setLiquidityEvidence({ status: "error" }); });
    return () => { alive = false; };
  }, [activeStore?.id, liquidityAttempt]);

  const close = useMemo(() => closes.find((c) => c.period === period) ?? null, [closes, period]);
  const isOwner = !!activeStore?.ownerUid && activeStore.ownerUid === draftOwnerId;

  const lossBefore = useMemo(() => accumulatedLossBefore(closes, period || "~"), [closes, period]);
  const periodDistributionsReady = distributionLoad.status === "ready" && distributionLoad.period === period;
  const alreadyAuthorized = useMemo(
    () => periodDistributionsReady ? distributions.reduce((sum, d) => sum + d.authorizedAmountCents, 0) : 0,
    [distributions, periodDistributionsReady]
  );

  const proposal = useMemo(() => {
    if (!close) return null;
    return proposeDistribution({
      operatingResultCents: close.totals.operatingResultCents ?? 0,
      accumulatedLossCents: lossBefore,
      proposedAmountCents: cents(amountText),
    });
  }, [close, lossBefore, amountText]);

  // #632 r2: liquidity/obligations derived from the SAME evidence as Inicio.
  function calculateLiquidity(
    storeDistributions: Array<ProfitDistributionDoc & { id: string }>,
    reconciliations: CloseReconciliationDoc[]
  ) {
    if (!activeStore || financial.status !== "ready" || !financial.activatedAt || stateStatus !== "ready") return null;
    const storePurchases = state.purchases.filter((purchase) => purchase.storeId === activeStore.id);
    const storeExpenses = state.expenses.filter((expense) => expense.storeId === activeStore.id);
    const position = positionOfStore({
      activatedAt: financial.activatedAt,
      storeId: activeStore.id,
      payments,
      purchases: storePurchases,
      expenses: storeExpenses,
      cardPayments: financial.cardPayments,
      pointOperations: state.pointOperations ?? [],
    });
    const activatedDay = financial.activatedAt.slice(0, 10);
    const onOrAfterActivation = (date: string) => date.slice(0, 10) >= activatedDay;
    const cycles = cardObligations({
      charges: [
        // #632 r3 (dictamen M1): mixed-ticket purchases (#558) classify PER
        // TICKET through the shared helper — same source positionOfStore uses.
        ...storePurchases.filter((purchase) => onOrAfterActivation(purchase.date)).flatMap(purchaseCardCharges),
        ...storeExpenses.filter((expense) => onOrAfterActivation(expense.date)).map((expense) => ({ date: expense.date, cents: Math.round(expense.amount * 100), kind: "expense" as const, paymentMethod: expense.paymentMethod })),
      ],
      cardPayments: financial.cardPayments.filter((payment) => onOrAfterActivation(payment.date)).map((payment) => ({ date: payment.date, cents: payment.amountCents, cyclePeriod: payment.cyclePeriod, cycleEvidence: payment.cycleEvidence })),
      personalCharges: reconciliations.flatMap((doc_) => (doc_.personalCardCharges ?? []).filter((charge) => onOrAfterActivation(charge.date)).map((charge) => ({ date: charge.date, cents: charge.amountCents }))),
      statementConfirmations: reconciliations
      .filter((doc_) => typeof doc_.cardStatement?.businessCents === "number" || typeof doc_.cardStatement?.sharedCents === "number" || !!doc_.cardStatement?.dueDate)
        .map((doc_) => ({
          period: doc_.period,
          ...(typeof doc_.cardStatement?.businessCents === "number" ? { businessCents: doc_.cardStatement.businessCents } : {}),
          ...(typeof doc_.cardStatement?.sharedCents === "number" ? { sharedCents: doc_.cardStatement.sharedCents } : {}),
        ...(doc_.cardStatement?.dueDate ? { dueDate: doc_.cardStatement.dueDate } : {}),
        })),
    });
    const paidCentsByDistribution: Record<string, number> = {};
    for (const doc_ of reconciliations) {
      for (const transfer of doc_.priorDistributionTransfers ?? []) {
        if (!transfer.distributionId) continue;
        paidCentsByDistribution[transfer.distributionId] = (paidCentsByDistribution[transfer.distributionId] ?? 0) + transfer.amountCents;
      }
    }
    const committedCents = pendingDistributionCents(storeDistributions, paidCentsByDistribution);
    return {
      registeredCashCents: position.registeredCashCents,
      pendingCardObligationCents: cycles.pendingObligationCents,
      committedCents,
      cycles: cycles.cycles,
      view: distributionAvailability({
        registeredCashCents: position.registeredCashCents,
        pendingCardObligationCents: cycles.pendingObligationCents,
        pendingDistributionCents: committedCents,
      }),
    };
  }
  const liquidity = useMemo(() => {
    if (liquidityEvidence.status !== "ready" || liquidityEvidence.storeId !== activeStore?.id) return null;
    return calculateLiquidity(liquidityEvidence.distributions, liquidityEvidence.reconciliations);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStore?.id, financial.status, financial.activatedAt, financial.cardPayments, stateStatus, state.purchases, state.expenses, state.pointOperations, payments, liquidityEvidence]);
  const availabilityReady = liquidity !== null;
  const availabilityFailed = liquidityEvidence.status === "error" || financial.status === "error" || stateStatus === "error";

  function retryAvailability() {
    setError(null);
    setLiquidityAttempt((attempt) => attempt + 1);
    setDistributionAttempt((attempt) => attempt + 1);
    if (financial.status !== "ready") void loadFinancialPosition();
    if (stateStatus !== "ready") retryStateLoad();
  }

  async function confirmReview() {
    if (!activeStore || !close || !review || !availabilityReady || !periodDistributionsReady) return;
    setAuthorizing(true);
    setError(null);
    try {
      const [freshStoreDistributions, freshReconciliations, freshPeriodDistributions] = await Promise.all([
        loadStoreProfitDistributions(activeStore.id),
        loadCloseReconciliations(activeStore.id),
        loadProfitDistributions(activeStore.id, close.period),
      ]);
      const freshLiquidity = calculateLiquidity(freshStoreDistributions, freshReconciliations);
      if (!freshLiquidity) throw new Error("La evidencia financiera no está disponible.");
      const freshPending = Math.max(0, (proposal?.baseCents ?? 0) - freshPeriodDistributions.reduce((sum, item) => sum + item.authorizedAmountCents, 0));
      const evidenceChanged =
        JSON.stringify(freshStoreDistributions) !== JSON.stringify(liquidityEvidence.status === "ready" ? liquidityEvidence.distributions : []) ||
        JSON.stringify(freshReconciliations) !== JSON.stringify(liquidityEvidence.status === "ready" ? liquidityEvidence.reconciliations : []) ||
        JSON.stringify(freshPeriodDistributions) !== JSON.stringify(distributions) ||
        freshLiquidity.view.suggestedMaxDistributionCents !== liquidity?.view.suggestedMaxDistributionCents ||
        freshPending !== maxPending;
      setLiquidityEvidence({ status: "ready", storeId: activeStore.id, distributions: freshStoreDistributions, reconciliations: freshReconciliations });
      setDistributions(freshPeriodDistributions);
      setDistributionLoad({ period: close.period, status: "ready" });
      if (evidenceChanged) {
        setReview(null);
        intentIdRef.current = null;
        setError("La evidencia financiera cambió. Revisa nuevamente la disponibilidad antes de autorizar.");
        return;
      }
      const doc = buildProfitDistributionDoc({
        storeId: activeStore.id, period: close.period, closeId: close.id,
        authorizedAmountCents: review.amountCents, split: review.split,
        uid: draftOwnerId, now: new Date().toISOString(),
        intentId: intentIdRef.current ?? uid("dist"),
      });
      await authorizeProfitDistribution(doc);
      const updatedPeriodDistributions = await loadProfitDistributions(activeStore.id, close.period);
      setDistributions(updatedPeriodDistributions);
      setAmountText("");
      setReview(null);
      intentIdRef.current = null;
    } catch {
      setLiquidityEvidence({ status: "error" });
      setError("No se pudo verificar la disponibilidad; no se autorizó el reparto. Reintenta la lectura antes de revisar de nuevo.");
    } finally {
      setAuthorizing(false);
    }
  }
  const suggestedMax = liquidity?.view.suggestedMaxDistributionCents ?? null;
  const excessOverSuggested = review && suggestedMax !== null && review.amountCents > suggestedMax ? review.amountCents - suggestedMax : 0;

  if (!activeStore) return null;

  if (loaded && closes.length === 0) {
    return (
      <Screen>
        <ScreenHeader title="Reparto de utilidades" subtitle="Sobre periodos cerrados" />
        <div className="mx-auto max-w-5xl">
          <Card>
            <p className="text-sm text-on-surface-soft">
              Todavía no hay periodos con cierre oficial. El reparto real requiere un cierre autorizado por la dueña
              (Administración → Cierre mensual); para explorar escenarios usa el Simulador de reparto.
            </p>
          </Card>
        </div>
      </Screen>
    );
  }

  const baseCents = proposal?.baseCents ?? 0;
  const maxPending = periodDistributionsReady ? Math.max(0, baseCents - alreadyAuthorized) : 0;
  const proposalSplit = proposal?.split;


  return (
    <Screen>
      <ScreenHeader
        title="Reparto de utilidades"
        subtitle={close ? `Periodo: ${periodLabel(close.period)}` : "Cargando periodo…"}
        badge={close ? <Badge tone="success">Cerrado · v{close.version}</Badge> : undefined}
        action={
          <div className="w-56 max-w-full">
            <SelectField
              label="Periodo cerrado"
              value={period}
              onChange={(value) => { setPeriod(value); setAmountText(""); }}
              options={[...closes].reverse().map((c) => ({
                value: c.period,
                label: `${periodLabel(c.period)} · v${c.version}`,
              }))}
            />
          </div>
        }
      />
      <div className="mx-auto max-w-5xl space-y-4">
        <Card>
          <h3 className="text-sm font-semibold text-ink">Resumen disponible por resultados</h3>
          <div className="mt-2 space-y-1">
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-on-surface-soft">Utilidad operativa del periodo</span>
              <span className="tnum">{money(close?.totals.operatingResultCents ?? 0)}</span>
            </div>
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-on-surface-soft">Pérdidas previas compensadas</span>
              <span className="tnum">{money(-lossBefore)}</span>
            </div>
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-on-surface-soft">Utilidad ya autorizada</span>
              <span className="tnum">{money(-alreadyAuthorized)}</span>
            </div>
            <div className="flex items-baseline justify-between text-sm border-t border-rule pt-1 font-semibold">
              <span className="text-ink">Máximo por resultados pendiente</span>
              <span className="tnum">{money(maxPending)}</span>
            </div>
          </div>
          {liquidity ? (
            <div className="mt-3 border-t border-rule pt-2 space-y-1">
              <p className="text-xs font-semibold text-ink">Liquidez y obligaciones (mismas cifras que Inicio)</p>
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-on-surface-soft">Caja registrada</span>
                <span className="tnum">{money(liquidity.registeredCashCents)}</span>
              </div>
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-on-surface-soft">Obligación de tarjeta pendiente</span>
                <span className="tnum">{money(liquidity.pendingCardObligationCents)}</span>
              </div>
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-on-surface-soft">Repartos comprometidos sin pagar</span>
                <span className="tnum">{money(liquidity.committedCents)}</span>
              </div>
              <div className="flex items-baseline justify-between text-xs border-t border-rule/60 pt-1 font-semibold">
                <span className="text-ink">Para repartir se sugiere hasta</span>
                <span className="tnum">{money(liquidity.view.suggestedMaxDistributionCents)}</span>
              </div>
              {liquidity.view.restrictions.length > 0 && (
                <ul className="space-y-0.5">
                  {liquidity.view.restrictions.map((restriction) => (
                    <li key={restriction} className="text-xs text-on-surface-soft">· {restriction}</li>
                  ))}
                </ul>
              )}
              {liquidity.cycles.length > 0 && (
                <ul className="space-y-0.5 border-t border-rule/60 pt-1">
                  {liquidity.cycles.map((cycle) => (
                    <li key={cycle.period} className="flex flex-wrap justify-between gap-x-3 text-xs text-on-surface-soft">
                      <span>Corte nominal {cycle.period} (estimada) · Fecha límite {cycle.dueDate ?? "desconocida"}</span>
                      <span>Pago efectivo {cycle.paymentDates.length ? cycle.paymentDates.join(", ") : "sin pagos registrados"} · pendiente {money(cycle.pendingCents)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : availabilityFailed ? (
            <div role="alert" className="mt-2 flex flex-wrap items-center gap-2">
              <p className="text-xs text-danger">No se pudo verificar la disponibilidad para repartir.</p>
              <Button variant="ghost" size="sm" onClick={retryAvailability}>Reintentar</Button>
            </div>
          ) : liquidityEvidence.status === "loading" || financial.status === "loading" || stateStatus === "loading" ? (
            <p role="status" className="mt-2 text-xs text-on-surface-soft">Cargando obligaciones y repartos comprometidos…</p>
          ) : (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <p className="text-xs text-on-surface-soft">
                Liquidez y obligaciones: no confirmadas — no se puede autorizar hasta verificar caja, obligaciones y compromisos (#279).
              </p>
              <Button variant="ghost" size="sm" onClick={retryAvailability}>Reintentar verificación</Button>
            </div>
          )}
        </Card>

        <Card>
          <h3 className="text-sm font-semibold text-ink">¿Cuánto desea autorizar?</h3>
          {isOwner ? (
            <>
              <div className="mt-2 max-w-xs">
                <TextField
                  label="Importe a autorizar"
                  inputMode="decimal"
                  value={amountText}
                  onChange={(event) => setAmountText(event.target.value)}
                  disabled={!periodDistributionsReady}
                  hint={periodDistributionsReady && availabilityReady ? `Hasta ${money(maxPending)} por resultados` : "Espera a verificar los datos financieros y el historial de repartos."}
                />
              </div>
              {!periodDistributionsReady && (
                <div role={distributionLoad.status === "error" ? "alert" : "status"} className="mt-2 flex flex-wrap items-center gap-2">
                  <p className={distributionLoad.status === "error" ? "text-xs text-danger" : "text-xs text-on-surface-soft"}>
                    {distributionLoad.status === "error" ? "No se pudo cargar el historial de repartos; no se puede calcular lo que sigue pendiente." : "Cargando el historial de repartos…"}
                  </p>
                  {distributionLoad.status === "error" && (
                    <Button variant="ghost" size="sm" onClick={() => setDistributionAttempt((attempt) => attempt + 1)}>Reintentar</Button>
                  )}
                </div>
              )}
              {proposalSplit && cents(amountText) > 0 && (
                <div className="mt-3 space-y-1">
                  <p className="text-xs font-semibold text-on-surface-soft">Distribución propuesta sobre lo autorizado</p>
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="text-ink">Fer 50%</span><span className="tnum">{money(proposalSplit.ferCents)}</span>
                  </div>
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="text-ink">Fondo Olivia 30%</span><span className="tnum">{money(proposalSplit.oliviaCents)}</span>
                  </div>
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="text-ink">Inversionista 20%</span><span className="tnum">{money(proposalSplit.investorCents)}</span>
                  </div>
                  <div className="flex items-baseline justify-between text-sm border-t border-rule pt-1">
                    <span className="text-on-surface-soft">Remanente sin autorizar</span>
                    <span className="tnum">{money(Math.max(0, maxPending - cents(amountText)))}</span>
                  </div>
                </div>
              )}
              {cents(amountText) > maxPending && !hasSubCentFraction(amountText) && (
                <p className="mt-2 text-xs text-danger">El importe supera el máximo por resultados pendiente.</p>
              )}
              {hasSubCentFraction(amountText) && (
                <p className="mt-2 text-xs text-danger">Escribe el importe en pesos con centavos (máximo dos decimales).</p>
              )}
              <Button
                className="mt-3"
                disabled={authorizing || !periodDistributionsReady || !availabilityReady || hasSubCentFraction(amountText) || cents(amountText) <= 0 || cents(amountText) > maxPending || !close}
                onClick={() => {
                  if (!close) return;
                  const amount = cents(amountText);
                  const split = proposeDistribution({
                    operatingResultCents: close.totals.operatingResultCents ?? 0,
                    accumulatedLossCents: lossBefore,
                    proposedAmountCents: amount,
                  }).split;
                  // The intent is born WITH the review: a cancelled/failed
                  // attempt never lends its identity to a different amount
                  // later (review r6 minor 2).
                  intentIdRef.current = uid("dist");
                  setReview({ amountCents: amount, split });
                }}
              >
                Revisar y autorizar reparto
              </Button>
              {error && <p className="mt-2 text-xs text-danger">{error}</p>}

              <Dialog
                open={review !== null}
                title="Autorizar reparto"
                onClose={() => { if (!authorizing) setReview(null); }}
                footer={
                  <>
                    <Button variant="ghost" disabled={authorizing} onClick={() => setReview(null)}>Cancelar</Button>
                    <Button disabled={authorizing || !availabilityReady || !periodDistributionsReady} onClick={() => void confirmReview()}>
                      {authorizing ? "Autorizando…" : "Autorizar"}
                    </Button>
                  </>
                }
              >
                <p className="text-sm text-on-surface-soft">
                  Se autoriza repartir <strong><Money exact amount={(review?.amountCents ?? 0) / 100} /></strong> de
                  la utilidad de {periodLabel(close?.period ?? "")} con el reparto propuesto:
                </p>
                {availabilityFailed && (
                  <div role="alert" className="mt-2 flex flex-wrap items-center gap-2">
                    <p className="text-sm text-danger">No se pudo verificar la disponibilidad. No se autorizó el reparto.</p>
                    <Button variant="ghost" size="sm" disabled={authorizing} onClick={retryAvailability}>Reintentar verificación</Button>
                  </div>
                )}
                {error && !availabilityFailed && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
                <ul className="mt-2 space-y-1 text-sm">
                  <li className="flex items-baseline justify-between"><span>Fer 50%</span><span className="tnum"><Money exact amount={(review?.split.ferCents ?? 0) / 100} /></span></li>
                  <li className="flex items-baseline justify-between"><span>Fondo Olivia 30%</span><span className="tnum"><Money exact amount={(review?.split.oliviaCents ?? 0) / 100} /></span></li>
                  <li className="flex items-baseline justify-between"><span>Inversionista 20%</span><span className="tnum"><Money exact amount={(review?.split.investorCents ?? 0) / 100} /></span></li>
                </ul>
                {excessOverSuggested > 0 && (
                  <p role="alert" className="mt-2 text-sm text-warning">
                    Supera el efectivo libre sugerido por {money(excessOverSuggested)} (sugerido: {money(suggestedMax ?? 0)} tras obligaciones
                    de tarjeta y repartos comprometidos). La decisión sigue siendo tuya: confirma que hay caja más allá de la registrada.
                  </p>
                )}
                <p className="mt-2 text-xs text-on-surface-soft">
                  Solo la dueña puede autorizar; la operación queda firmada a su nombre en el historial del periodo.
                </p>
              </Dialog>
            </>
          ) : (
            <p className="mt-1 text-xs text-on-surface-soft">Solo la dueña de la tienda puede autorizar un reparto.</p>
          )}
        </Card>

        {distributions.length > 0 && (
          <Card>
            <h3 className="text-sm font-semibold text-ink">Historial del periodo</h3>
            <div className="mt-2 space-y-1">
              {distributions.map((d) => (
                <div key={d.id} className="flex items-baseline justify-between text-sm border-b border-rule/60 py-1">
                  <span className="text-on-surface-soft">
                    Autorizado {d.authorizedAt.slice(0, 10)} · Fer {money(d.split.ferCents)} · Olivia {money(d.split.oliviaCents)} · Inversionista {money(d.split.investorCents)}
                  </span>
                  <span className="tnum">{money(d.authorizedAmountCents)}</span>
                </div>
              ))}
            </div>
            <p className="mt-2 text-xs text-on-surface-soft">
              Reservas y pagos reales se registran sobre estas autorizaciones; el histórico es inmutable.
            </p>
          </Card>
        )}
      </div>
    </Screen>
  );
}
