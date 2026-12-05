// #280 — Estrategia de precios: analyze one category's real costs, propose an
// explainable band table (limits + Iconic/Girly/Regular prices), let Fer edit
// it, and save ONLY that category's rules — transactionally, so other
// categories, level rules and product exceptions are never touched. Applying
// prices to products stays in Reglas de venta; this screen never edits prices.
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore, CategoryRulesConflictError } from "../../app/StoreProvider";
import { useAuth } from "../../app/firebase/AuthProvider";
import {
  Badge,
  Button,
  Card,
  Disclosure,
  Dialog,
  Money,
  Screen,
  ScreenHeader,
  SelectField,
  TextField,
  useToast,
} from "../../design-system";
import { navigate } from "../../lib/router";
import { setBandSimulatorPrefill } from "../../lib/bandSimulatorPrefill";
import { tiersForStore } from "../../lib/pricing";
import { parseAmount, sanitizeMoneyInput } from "../../lib/money";
import { resolveRule, suggestedPriceFor, baseCostForTier, validateBands, rulesSignature, moneyCaptureInvalid, MONEY_CAPTURE_ERROR } from "../../lib/pricingRules";
import {
  analyzeCategory,
  bandSplitCut,
  evidenceForTable,
  packagingConfigured,
  packagingGaps,
  proposeCategoryBands,
  canonicalTiers,
  tierEvidence,
  type BandProposal,
  type PriceSupport,
} from "../../lib/pricingBands";
import type { PricingRule, Product } from "../../types";
import { clearStrategyDraft, loadStrategyDraft, saveStrategyDraft, type StrategyTableDraft } from "./strategyDraft";

// The editor's model: ONE table per category with SHARED limits and one price
// column per level — serialized into three `bands` rules on save. The same
// shape persists as the per-person draft (#538).
type TableDraft = StrategyTableDraft;

const SUPPORT_LABEL: Record<string, string> = { high: "soporte alto", medium: "soporte medio", low: "soporte bajo" };
const EVIDENCE_LABEL = {
  orders: "canal con más pedidos en el mix GLOBAL de la tienda (no prueba la demanda de esta categoría)",
  prices: "respaldado solo por los precios actuales de la categoría",
  reference: "referencia, pendiente de validar en puntos físicos",
} as const;
const SUPPORT_HINT: Record<PriceSupport, string> = {
  strong: "sólido",
  weak: "poco respaldado",
  pending: "pendiente: sin evidencia",
};

/** #526: «A, B y C» with Spanish conjunction («e» before i-/hi- sounds). */
/**
 * #538: the rules a draft would write — one bands rule per VISIBLE tier, and
 * the saved rules of HIDDEN tiers riding along untouched. Pure: the screen's
 * memo and the "this draft is already saved" check share it.
 */
export function serializeDraft(
  draft: StrategyTableDraft,
  tiers: Array<{ id: string }>,
  savedByCategory: Record<string, PricingRule> | undefined
): Record<string, PricingRule> | null {
  if (draft.limits.length === 0) return null;
  const rules: Record<string, PricingRule> = {};
  for (const tier of tiers) {
    const prices = draft.prices[tier.id] ?? [];
    rules[tier.id] = {
      kind: "bands",
      bands: draft.limits.map((limit, index) => ({
        min: limit.min,
        ...(limit.max !== undefined ? { max: limit.max } : {}),
        price: prices[index] ?? 0,
      })),
      rounding: "none",
    };
  }
  const visible = new Set(tiers.map((t) => t.id));
  for (const [tierId, rule] of Object.entries(savedByCategory ?? {})) {
    if (!visible.has(tierId)) rules[tierId] = rule;
  }
  return rules;
}

function joinSpanish(items: string[]): string {
  if (items.length <= 1) return items.join("");
  const head = items.slice(0, -1).join(", ");
  const last = items[items.length - 1];
  return `${head} ${/^[iIhH]/.test(last) ? "e" : "y"} ${last}`;
}

// #531: the last category chosen THIS session, scoped to its store (a
// category id from store A must never preselect inside store B). Menu/
// shortcut re-entries come with a clean URL, and nobody re-chooses what the
// session already knows.
let lastChosenCategory = "";
let lastChosenStore = "";

/**
 * #531: the in-progress draft of the simulator round-trip. «Simular banda»
 * stashes the current table so «Volver a Estrategia» lands back on the SAME
 * editing session instead of silently discarding it (UX misión 3).
 */
let simulatorRoundTripDraft: { storeId: string; categoryId: string; draft: TableDraft; draftBase: string } | null = null;

/** Test-only: isolate the session-level category between cases. */
export function resetPricingStrategyCategoryForTests(): void {
  lastChosenCategory = "";
  lastChosenStore = "";
  simulatorRoundTripDraft = null;
}

export function PricingStrategyScreen() {
  const { state, activeStore, saveCategoryPricingRules } = useStore();
  const { user } = useAuth();
  const toast = useToast();
  // #531: the chosen category survives leaving the screen (Inicio, simulator,
  // menu) the same way Reglas preserves it (?categoria=) — nobody re-chooses
  // what the system already knows.
  const [categoryId, setCategoryId] = useState<string>(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("categoria");
    if (fromUrl) return fromUrl;
    // Same-store session memory only — another store's category is an orphan.
    return activeStore?.id === lastChosenStore ? lastChosenCategory : "";
  });
  const requestedReview = new URLSearchParams(window.location.search).get("revisar");
  // #538: Fer's unsaved edits of a category survive Diagnóstico, Inicio,
  // another category and a reload of the same tab. The stored draft is read
  // ONCE per entry — here at mount and in `adopt` at every choice — never from
  // an effect: that re-read on every saved-signature change (a save's own
  // update resurrected the draft it had just retired) and, under StrictMode's
  // double pass, the second read retired the draft (review 24-nov).
  const tierIdsNow = () => tiersForStore(activeStore).map((t) => t.id);
  const readStoredDraft = (forCategory: string) =>
    forCategory && user && activeStore ? loadStrategyDraft(user.uid, activeStore.id, forCategory, tierIdsNow()) : null;
  const [entry] = useState(() => readStoredDraft(categoryId));
  const [draft, setDraft] = useState<TableDraft | null>(() => (entry ? { ...entry.draft, dirty: true } : null));
  const [draftBase, setDraftBase] = useState<string>(entry?.draftBase ?? "");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmTierOrder, setConfirmTierOrder] = useState(false);
  const [replaceExisting, setReplaceExisting] = useState(false);
  // #538: a draft recovered from storage (it survived Diagnóstico, Inicio,
  // another category or a reload) says so; «Restaurar propuesta» asks before
  // replacing unsaved edits.
  const [restoredFromDraft, setRestoredFromDraft] = useState(entry !== null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  // #538 (review 24-nov, M3): «Reemplazar con la propuesta» is the same
  // replacement — when confirmed, it also flags the incompatible rules as replaced.
  const [restoreReplacesRules, setRestoreReplacesRules] = useState(false);
  // #538 (QA 24-nov, bloqueante): a save refused by a concurrent change must
  // stay VISIBLE — a transient toast let the operator believe it saved while
  // Firestore kept the other session's table. The refusal is a decision, and
  // the operator gets to finish her work on top of the fresh table.
  const [conflictRefusal, setConflictRefusal] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  // The category of the render in progress: a save that finishes later must
  // only settle the session it was sent from (review 24-nov, M1).
  const categoryIdNow = useRef(categoryId);
  categoryIdNow.current = categoryId;
  // What the adoption effect reads when the SAVED table changes: the draft as
  // of that render, without re-running the effect on every keystroke.
  const liveDraft = useRef<{ draft: TableDraft | null; draftBase: string }>({ draft, draftBase });
  liveDraft.current = { draft, draftBase };

  const tiers = useMemo(() => tiersForStore(activeStore), [activeStore]);
  const categories = useMemo(
    () => state.categories.filter((c) => c.storeId === activeStore?.id && c.active).sort((a, b) => a.name.localeCompare(b.name)),
    [state.categories, activeStore?.id]
  );
  const categoryName = categories.find((c) => c.id === categoryId)?.name;
  const products = useMemo(
    () => state.products.filter((p) => p.storeId === activeStore?.id),
    [state.products, activeStore?.id]
  );

  const analysis = useMemo(
    () => (categoryId ? analyzeCategory(products, categoryId, tiers) : null),
    [products, categoryId, tiers]
  );
  const proposal = useMemo(
    () =>
      categoryId
        ? proposeCategoryBands({ products, categoryId, tiers, packaging: activeStore?.packaging })
        : null,
    [products, categoryId, tiers, activeStore?.packaging]
  );

  // #531: per-band evidence follows the table Fer actually has in front of
  // her — the DRAFT's limits and prices, recomputed from the same primitives
  // as the proposal. Positional pairing with the auto proposal's bands showed
  // members/contributions of the WRONG band after Dividir/Quitar, and the
  // stale figures even survived the save.
  const bandEvidence = useMemo(
    () =>
      categoryId && draft
        ? evidenceForTable({ products, categoryId, tiers, packaging: activeStore?.packaging }, draft.limits, draft.prices)
        : null,
    [products, categoryId, tiers, activeStore?.packaging, draft]
  );

  // #531: every member cost in the category feeds bandSplitCut — the cut is
  // data-driven per band, and «Dividir» needs a real answer when no cut exists.
  const memberCosts = useMemo(
    () => (proposal?.bands ?? []).flatMap((b) => b.members.map((m) => m.cost)),
    [proposal]
  );

  // Existing saved rules for the category — compatible when every visible tier
  // carries a bands rule with IDENTICAL limits (what this editor writes).
  const existing = useMemo(() => {
    if (!categoryId) return null;
    const byCategory = activeStore?.pricingRules?.byCategory?.[categoryId];
    if (!byCategory) return null;
    const bandsByTier = tiers.map((tier) => {
      const rule = byCategory[tier.id];
      return { tier, rule };
    });
    const allBands = bandsByTier.filter((e) => e.rule?.kind === "bands");
    if (bandsByTier.length === 0 || allBands.length !== bandsByTier.length) {
      return { compatible: false as const, byCategory };
    }
    const signature = (rule: PricingRule) =>
      rule.kind === "bands" ? JSON.stringify(rule.bands.map((b) => [b.min, b.max])) : "";
    const shared = signature(bandsByTier[0].rule!);
    if (!bandsByTier.every((e) => signature(e.rule!) === shared)) {
      return { compatible: false as const, byCategory };
    }
    const bands = (bandsByTier[0].rule as { bands: Array<{ min: number; max?: number; price: number }> }).bands;
    return {
      compatible: true as const,
      draft: {
        limits: bands.map((b) => ({ min: b.min, max: b.max })),
        // Each tier's prices come from ITS OWN bands — never from the first
        // tier's rule (e2e caught the cross-tier leak: Iconic loading Regular's
        // prices after a reload).
        prices: Object.fromEntries(
          tiers.map((t) => {
            const rule = byCategory[t.id];
            return [t.id, rule?.kind === "bands" ? rule.bands.map((b) => b.price) : bands.map(() => null)];
          })
        ),
        dirty: false,
      } as TableDraft,
    };
  }, [categoryId, activeStore?.pricingRules, tiers]);

  // Concurrency: the saved table changed under a dirty draft (another session).
  const savedSignature = useMemo(
    () => (categoryId ? rulesSignature(activeStore?.pricingRules?.byCategory?.[categoryId] ?? null) : ""),
    [categoryId, activeStore?.pricingRules]
  );
  // #538 (review r2, H3): the overwrite retry must send the signature the
  // transaction will ACTUALLY see. A closure capture goes stale when the
  // listener delivers the fresh table between render and click; read it live.
  const savedSignatureNow = useRef(savedSignature);
  savedSignatureNow.current = savedSignature;
  const concurrentChange = !!draft?.dirty && savedSignature !== draftBase;

  function loadFromProposal(bands: BandProposal[] | null) {
    // #219 (dictamen #517): a fresh table must not inherit raw captures —
    // a rejected text from the previous context would surface as a ghost
    // value/error and block the save.
    setRawCaptures({});
    // #538 (review 24-nov, M5): the proposal replaces the recovered session;
    // the notice about it must not outlive it.
    setRestoredFromDraft(false);
    if (!bands || bands.length === 0) {
      // #538: an explicit restore with nothing to restore drops the stored
      // draft too — it must not resurrect on the next visit.
      setDraft(null);
      forgetStoredDraft();
      return;
    }
    const proposalDraft: TableDraft = {
      limits: bands.map((b) => ({ min: b.min, max: b.max })),
      prices: Object.fromEntries(tiers.map((t) => [t.id, bands.map((b) => b.prices[t.id] ?? null)])),
      dirty: true,
    };
    const proposedRules = serializeDraft(proposalDraft, tiers, activeStore?.pricingRules?.byCategory?.[categoryId]);
    const identicalToSaved = !!proposedRules && rulesSignature(proposedRules) === savedSignature;
    // Adopt a real change as a draft, but do not persist a false unsaved copy
    // when the proposal already matches the saved table.
    setDraft({ ...proposalDraft, dirty: !identicalToSaved });
    if (identicalToSaved) {
      setDraftBase(savedSignature);
      forgetStoredDraft();
    }
  }

  /** #538: replacing UNSAVED edits is a loss — ask first, from either entry. */
  function askToRestore(replacesRules: boolean) {
    if (draft?.dirty) {
      setRestoreReplacesRules(replacesRules);
      setConfirmRestore(true);
      return;
    }
    loadFromProposal(proposal?.bands ?? null);
    if (replacesRules) setReplaceExisting(true);
  }

  // UX operadora #3: choosing a category is the big decision — take Fer to
  // the analysis/proposal, not the top of the page.
  const proposalRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (requestedReview !== "empaques" || !categoryName) return;
    const frame = requestAnimationFrame(() => {
      proposalRef.current?.scrollIntoView?.({ behavior: "smooth" });
      const url = new URL(window.location.href);
      url.searchParams.delete("revisar");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    });
    return () => cancelAnimationFrame(frame);
  }, [categoryName, requestedReview]);
  /** #538: drops the stored draft of the current category (explicit discard,
      delete, or a restore that leaves nothing). */
  function forgetStoredDraft() {
    if (user && activeStore && categoryId) clearStrategyDraft(user.uid, activeStore.id, categoryId);
  }

  function adopt(categoryIdNext: string) {
    setCategoryId(categoryIdNext);
    lastChosenCategory = categoryIdNext;
    lastChosenStore = activeStore?.id ?? "";
    // #538 (review r2, H2): a refusal belongs to the category it happened
    // in — carrying it to another category shows a false rejection banner
    // and an overwrite decision for a save that was never refused.
    setConflictRefusal(false);
    setConfirmOverwrite(false);
    setReplaceExisting(false);
    // #538: a new entry reads the chosen category's stored draft.
    const stored = readStoredDraft(categoryIdNext);
    setDraft(stored ? { ...stored.draft, dirty: true } : null);
    setDraftBase(stored?.draftBase ?? "");
    setRestoredFromDraft(stored !== null);
    // #219 (dictamen #517): raw captures belong to the previous category's
    // fields — the new context starts clean.
    setRawCaptures({});
    // #531: keep the chosen category in the URL (replace, not push — the
    // choice is state, not a page) so Inicio/simulator round-trips restore it.
    window.history.replaceState(
      {},
      "",
      categoryIdNext ? `/productos/estrategia?categoria=${encodeURIComponent(categoryIdNext)}` : "/productos/estrategia"
    );
    if (categoryIdNext) requestAnimationFrame(() => proposalRef.current?.scrollIntoView?.({ behavior: "smooth" }));
  }

  // Adopt the saved table (when compatible) or start from the proposal card.
  // A DIRTY draft is never clobbered here — concurrent saves surface through
  // the banner instead (and the transactional save keeps them safe).
  useEffect(() => {
    if (!categoryId) return;
    // #531: coming back from the simulator, restore the SAME editing session.
    // Review rule: a concurrent save must SURFACE (the existing banner) and
    // never silently discard the in-progress table — the transactional save
    // still rejects stale writes. A CLEAN stale stash (nothing in progress)
    // yields to the fresh saved table instead of showing it outdated.
    if (
      simulatorRoundTripDraft &&
      simulatorRoundTripDraft.categoryId === categoryId &&
      simulatorRoundTripDraft.storeId === (activeStore?.id ?? "")
    ) {
      const stash = simulatorRoundTripDraft;
      simulatorRoundTripDraft = null;
      if (stash.draft.dirty || stash.draftBase === savedSignature) {
        setDraft(stash.draft);
        setDraftBase(stash.draftBase);
        setRestoredFromDraft(false); // a round trip, not a recovery
        return;
      }
    }
    const { draft: current, draftBase: currentBase } = liveDraft.current;
    if (current?.dirty) {
      // #538 (review 24-nov, M4): the saved table just became EXACTLY this
      // draft — a save of ours that completed after the screen was left
      // mid-save. It is saved now: settle it, or it came back as "changed in
      // another session" by its own hand.
      const asRules = serializeDraft(current, tiers, activeStore?.pricingRules?.byCategory?.[categoryId]);
      if (asRules && savedSignature !== currentBase && rulesSignature(asRules) === savedSignature) {
        forgetStoredDraft();
        setDraft({ ...current, dirty: false });
        setDraftBase(savedSignature);
        setRestoredFromDraft(false);
      }
      return;
    }
    setRestoredFromDraft(false);
    if (existing?.compatible) setDraft(existing.draft);
    setDraftBase(savedSignature);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [categoryId, savedSignature]);

  // #538: a category that came from the session memory travels in the URL
  // too, like one just chosen — the memory does not survive a reload, so
  // without it «Inicio → menú → F5» lost the category (and its draft with it).
  useEffect(() => {
    if (!categoryId) return;
    if (new URLSearchParams(window.location.search).get("categoria") === categoryId) return;
    window.history.replaceState({}, "", `/productos/estrategia?categoria=${encodeURIComponent(categoryId)}`);
  }, [categoryId]);

  // #538: persistence follows the draft — dirty edits land in storage; a
  // CLEAN draft (saved, discarded or reloaded from the fresh table) clears
  // it. A null draft is skipped: it is either the instant before adoption
  // (the stored draft has not been read yet) or a category with no table.
  // Best effort only; memory stays the truth while mounted.
  useEffect(() => {
    if (!categoryId || !user || !activeStore || !draft) return;
    if (draft.dirty) saveStrategyDraft(user.uid, activeStore.id, categoryId, draft, draftBase);
    else clearStrategyDraft(user.uid, activeStore.id, categoryId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, categoryId]);

  // The serialized rules this draft will save (also drives the impact preview).
  // Rules for tiers that are currently HIDDEN ride along untouched — hiding a
  // level must not silently delete its saved table.
  const serialized: Record<string, PricingRule> | null = useMemo(
    () => (draft ? serializeDraft(draft, tiers, activeStore?.pricingRules?.byCategory?.[categoryId ?? ""]) : null),
    [draft, tiers, activeStore?.pricingRules, categoryId]
  );

  const limitError = useMemo(() => {
    if (!draft) return null;
    return validateBands(draft.limits.map((l) => ({ min: l.min, max: l.max, price: 1 })));
  }, [draft]);

  const pendingPrices = useMemo(() => {
    if (!draft) return [];
    return tiers.filter((tier) => (draft.prices[tier.id] ?? []).some((p) => p === null || p === undefined || !(p > 0)));
  }, [draft, tiers]);

  const hasUnsavedChanges = !!draft && !!serialized && rulesSignature(serialized) !== draftBase;
  const pendingPricesReason = pendingPrices.length > 0
    ? `Completa ${joinSpanish(pendingPrices.map((tier) => tier.label))} para guardar.`
    : "";

  const excludedByFinalBand = useMemo(() => {
    if (!categoryId || !draft || draft.limits.length === 0) return [];
    const finalMax = draft.limits[draft.limits.length - 1].max;
    if (finalMax === undefined) return [];
    return products
      .filter((product) =>
        product.categoryIds?.includes(categoryId) &&
        typeof product.cost === "number" && Number.isFinite(product.cost) &&
        product.cost >= finalMax
      )
      .sort((a, b) => (a.cost ?? 0) - (b.cost ?? 0) || a.name.localeCompare(b.name));
  }, [categoryId, draft, products]);

  const tierOrderInversions = useMemo(() => {
    if (!draft) return [];
    const canonical = canonicalTiers(tiers);
    if (!canonical) return [];
    const labelById = new Map(tiers.map((tier) => [tier.id, tier.label]));
    const pairs = [
      [canonical.regular, canonical.girly],
      [canonical.girly, canonical.iconic],
    ] as const;
    return draft.limits.flatMap((_, index) => pairs.flatMap(([expectedHigher, expectedLower]) => {
      const higherPrice = draft.prices[expectedHigher]?.[index];
      const lowerPrice = draft.prices[expectedLower]?.[index];
      if (typeof higherPrice !== "number" || typeof lowerPrice !== "number" || !(higherPrice > 0) || !(lowerPrice > 0)) return [];
      if (higherPrice >= lowerPrice) return [];
      return [{
        index,
        higherLabel: labelById.get(expectedHigher) ?? expectedHigher,
        lowerLabel: labelById.get(expectedLower) ?? expectedLower,
        higherPrice,
        lowerPrice,
      }];
    }));
  }, [draft, tiers]);

  // #289: the config Reglas will ACTUALLY resolve once this table is saved —
  // saved rules with this category's table overlaid. The impact preview and
  // the bridge count both use it, so what Estrategia simulates is exactly
  // what Reglas will offer (secondary categories and byProduct exceptions
  // included).
  const previewConfig = useMemo(() => {
    const base = activeStore?.pricingRules
      ? (JSON.parse(JSON.stringify(activeStore.pricingRules)) as NonNullable<typeof activeStore.pricingRules>)
      : { byTier: {} as Record<string, PricingRule> };
    if (!categoryId || !serialized) return base;
    base.byCategory = { ...(base.byCategory ?? {}), [categoryId]: serialized };
    return base;
  }, [activeStore?.pricingRules, categoryId, serialized]);

  // Pieces of this category (any position) whose prices would change under
  // previewConfig — the number the bridge button carries into Reglas.
  const pendingReviewCount = useMemo(() => {
    if (!categoryId) return 0;
    return products.filter((p) => {
      if (!p.categoryIds?.includes(categoryId)) return false;
      if (typeof p.cost !== "number" || p.cost <= 0) return false;
      return tiers.some((tier) => {
        const resolved = resolveRule(previewConfig, tier.id, p);
        if (!resolved) return false;
        const base = baseCostForTier(p, tier.id, activeStore?.packaging);
        const suggested = suggestedPriceFor(resolved.rule, { baseCost: base, acquisitionCost: p.cost });
        return suggested != null && suggested !== p.prices?.[tier.id];
      });
    }).length;
  }, [products, categoryId, tiers, previewConfig, activeStore?.packaging]);

  function patchDraft(mutate: (draft: TableDraft) => void) {
    setDraft((current) => {
      if (!current) return current;
      const next: TableDraft = JSON.parse(JSON.stringify(current));
      mutate(next);
      next.dirty = true;
      return next;
    });
  }

  // #219 (Estrategia audit): keep the RAW text while editing so an incomplete
  // capture ("165.") survives the round trip, and reject (never silently
  // rewrite) money that does not parse or carries a sub-cent fraction.
  const [rawCaptures, setRawCaptures] = useState<Record<string, string>>({});
  const captureInvalid = useMemo(
    () => Object.values(rawCaptures).some((raw) => moneyCaptureInvalid(raw)),
    [rawCaptures]
  );
  const captureError = (key: string) => (rawCaptures[key] !== undefined && moneyCaptureInvalid(rawCaptures[key]) ? MONEY_CAPTURE_ERROR : undefined);
  const rawValue = (key: string, derived: string) => (rawCaptures[key] !== undefined ? rawCaptures[key] : derived);

  function setLimit(index: number, field: "min" | "max", raw: string) {
    setRawCaptures((prev) => ({ ...prev, [`${field}-${index}`]: raw }));
    if (moneyCaptureInvalid(raw)) return; // rejected at capture: the draft keeps its previous value
    const value = parseAmount(sanitizeMoneyInput(raw));
    patchDraft((next) => {
      if (field === "max") {
        const max = raw.trim() === "" ? undefined : value;
        next.limits[index] = { min: next.limits[index].min, ...(max !== undefined ? { max } : {}) };
        // Contiguity: the next band's min IS this band's max.
        if (index + 1 < next.limits.length && max !== undefined) next.limits[index + 1].min = max;
      } else if (index > 0 && value !== undefined) {
        next.limits[index].min = value;
        if (next.limits[index - 1]) next.limits[index - 1].max = value;
      }
    });
  }

  function setPrice(tierId: string, index: number, raw: string) {
    setRawCaptures((prev) => ({ ...prev, [`price-${tierId}-${index}`]: raw }));
    if (moneyCaptureInvalid(raw)) return;
    const value = parseAmount(sanitizeMoneyInput(raw));
    patchDraft((next) => {
      const list = next.prices[tierId] ?? [];
      list[index] = value === undefined ? null : value;
      next.prices[tierId] = list;
    });
  }

  function addBand() {
    setRawCaptures({}); // band indexes shift: raw texts no longer map to fields
    patchDraft((next) => {
      const last = next.limits[next.limits.length - 1];
      if (!last) {
        // Empty table (every band was removed): restart from a single open
        // band instead of dead-ending the editor.
        next.limits = [{ min: 0 }];
        for (const tier of tiers) next.prices[tier.id] = [null];
        return;
      }
      const previousMax = last.max ?? Math.max(100, Math.ceil((last.min + 100) / 50) * 50);
      last.max = previousMax;
      next.limits.push({ min: previousMax });
      for (const tier of tiers) {
        const list = next.prices[tier.id] ?? [];
        list.push(list[list.length - 1] ?? null);
        next.prices[tier.id] = list;
      }
    });
  }

  function removeBand(index: number) {
    setRawCaptures({});
    patchDraft((next) => {
      next.limits = next.limits.filter((_, i) => i !== index);
      for (const tier of tiers) {
        next.prices[tier.id] = (next.prices[tier.id] ?? []).filter((_, i) => i !== index);
      }
      if (next.limits.length === 0) return;
      if (index === 0) {
        // The following band becomes the first: it must open at $0.
        next.limits[0].min = 0;
      } else if (index === next.limits.length) {
        // The removed band was last: its predecessor becomes the open band.
        delete next.limits[next.limits.length - 1].max;
      } else {
        // Middle band: its predecessor absorbs the range (contiguity).
        next.limits[index - 1].max = next.limits[index].min;
      }
    });
  }

  function splitBand(index: number) {
    setRawCaptures({});
    // Data-driven cut: the midpoint of this band's member costs (defaults to
    // +50% of min for an empty band) — Fer adjusts before saving. Members are
    // matched by COST RANGE, not by proposal index: removeBand/addBand shift
    // indices and would otherwise pick the wrong band's pieces. #531: the
    // button is disabled with its reason when bandSplitCut finds no cut, so
    // this path only runs with a valid one.
    patchDraft((next) => {
      const band = next.limits[index];
      if (!band) return;
      const cut = bandSplitCut(band, memberCosts);
      if (cut === null) return;
      const nextBand = { min: cut, ...(band.max !== undefined ? { max: band.max } : {}) };
      band.max = cut;
      next.limits.splice(index + 1, 0, nextBand);
      for (const tier of tiers) {
        const list = next.prices[tier.id] ?? [];
        list.splice(index + 1, 0, list[index] ?? null);
        next.prices[tier.id] = list;
      }
    });
  }

  async function save(baselineOverride?: string, confirmTierOrder = false) {
    if (!categoryId || !draft || !serialized || !hasUnsavedChanges) return;
    if (captureInvalid) {
      toast.error(MONEY_CAPTURE_ERROR);
      return;
    }
    if (limitError) {
      toast.error(`Límites: ${limitError}`);
      return;
    }
    if (pendingPrices.length > 0) {
      toast.error(pendingPricesReason);
      return;
    }
    if (tierOrderInversions.length > 0 && !confirmTierOrder) {
      setConfirmTierOrder(true);
      return;
    }
    const savedCategoryId = categoryId;
    const draftSent = draft;
    const savedSignatureNow = rulesSignature(serialized);
    const baseline = baselineOverride ?? draftBase;
    setBusy(true);
    try {
      await saveCategoryPricingRules(savedCategoryId, serialized, baseline, {
        summary: `Tabla de bandas guardada (${categoryName ?? "categoría"}) — sin cambios de precio.`,
      });
      // #538: retire the stored copy BEFORE the draft turns clean — its update
      // from Firestore can land in the same batch as this completion. Only the
      // category it was sent from: another may have been chosen meanwhile.
      if (user && activeStore) clearStrategyDraft(user.uid, activeStore.id, savedCategoryId);
      // ...and only the draft that was sent: a later edit (or another
      // category's draft) stays pending.
      setDraft((current) => (current === draftSent ? { ...current, dirty: false } : current));
      if (categoryIdNow.current === savedCategoryId) {
        setDraftBase(savedSignatureNow);
        setReplaceExisting(false);
        setRawCaptures({});
        setRestoredFromDraft(false);
      }
      setConflictRefusal(false);
      toast.success("Tabla guardada. Los precios de tus productos no cambiaron.");
    } catch (error) {
      // P0-2: a same-category concurrent edit REFUSES the save (nothing is
      // lost); the banner below then offers to reload the fresh table.
      if (error instanceof CategoryRulesConflictError) {
        // #538 (QA 24-nov): a transient toast read as "saved" once it faded —
        // the refusal stays on screen until the operator decides.
        setConflictRefusal(true);
        toast.error(error.message);
        return;
      }
      toast.error(error instanceof Error && error.message ? error.message : "No se pudo guardar la tabla.");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!categoryId) return;
    setBusy(true);
    try {
      await saveCategoryPricingRules(categoryId, null, draftBase, {
        summary: `Tabla de bandas eliminada (${categoryName ?? "categoría"}) — sin cambios de precio.`,
      });
      setDraft(null);
      setDraftBase("");
      forgetStoredDraft(); // #538: the deleted table takes its draft along
      setRestoredFromDraft(false);
      toast.success("Tabla eliminada.");
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "No se pudo eliminar la tabla.");
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  }

  return (
    <Screen>
      <ScreenHeader
        title="Estrategia de precios"
        // #526: the subtitle names THIS store's real tiers — labels are
        // per-store config, so a hardcoded tier list described another
        // store's vocabulary (Joyería saw «Iconic, Girly y Regular» while
        // editing Menudeo/Mayoreo/Emprendedora prices).
        subtitle={`Tablas por categoría: rangos de costo con precios ${joinSpanish(tiers.map((tier) => tier.label))}`}
        action={
          <div className="flex flex-wrap items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                // #531 (QA): the TAB is as much a round-trip as «Simular banda» —
                // leaving through it must keep the editing session, not discard
                // the unsaved draft without a word.
                if (draft) {
                  simulatorRoundTripDraft = { storeId: activeStore?.id ?? "", categoryId, draft, draftBase };
                }
                navigate("/productos/simulador-contribucion");
              }}
            >Simulador</Button>
            <Button variant="ghost" size="sm" onClick={() => navigate("/productos/diagnostico")}>Diagnóstico</Button>
          </div>
        }
      />
      <div className="space-y-4">
        <Card className="space-y-3">
          <SelectField
            label="Categoría"
            value={categoryId}
            onChange={(next) => adopt(next)}
            options={[
              { value: "", label: "Elige una categoría…" },
              ...categories.map((c) => ({ value: c.id, label: c.name })),
            ]}
          />
          <div id="pricing-review-point" ref={proposalRef} />
          {categoryId && analysis && (
            <div className="space-y-1 text-sm text-on-surface-soft">
              <p>
                <span className="font-semibold text-on-surface">{analysis.skuCount} piezas</span> en la categoría ·{" "}
                {analysis.withCost} con costo confiable · {analysis.unitsOnHand} unidades disponibles ·{" "}
                {analysis.soldOut} agotadas.
              </p>
              {analysis.costMedian !== undefined && (
                <p>
                  La mitad cuesta menos de <Money amount={analysis.costMedian} /> · entre <Money amount={analysis.costMin ?? 0} /> y{" "}
                  <Money amount={analysis.costMax ?? 0} /> · {analysis.distinctCosts} costos distintos.
                </p>
              )}
              {analysis.withoutCost > 0 && (
                <p className="text-danger">
                  {analysis.withoutCost} piezas sin costo confiable quedan fuera (nunca reciben precio inventado).
                </p>
              )}
              {(() => {
                // #402: ONE packaging summary for the whole screen — the common
                // cause is said once, with its action. Incomplete configuration
                // is informative (neutral), never red: red stays for money and
                // validation errors. Detail per material only when it adds
                // information the summary can't carry.
                const unconfigured = tiers.filter((t) => !packagingConfigured(activeStore?.packaging, t.id));
                const withGaps = tiers
                  .map((t) => ({ tier: t, gaps: packagingGaps(activeStore?.packaging, t.id) }))
                  .filter((entry) => entry.gaps.length > 0);
                const done = tiers.filter((t) => packagingConfigured(activeStore?.packaging, t.id) && !packagingGaps(activeStore?.packaging, t.id).length);
                if (unconfigured.length === 0 && withGaps.length === 0) return null; // complete: no empty container
                return (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                    {unconfigured.length === tiers.length ? (
                      <span className="text-on-surface-soft">
                        Empaques por pieza pendientes: {tiers.map((t) => t.label).join(", ")}. Por ahora el cálculo
                        usa solo costo de compra.
                      </span>
                    ) : (
                      <span className="text-on-surface-soft">
                        {/* #402 r2: tiers with GAPS are also pending subjects — the sentence
                            must never lose them (probe: «…Girly ✓ ·  pendiente.»). */}
                        {done.length > 0 && <>Empaques: {done.map((t) => t.label).join(" ✓ · ")} ✓ · </>}
                        {[...unconfigured, ...withGaps.map((entry) => entry.tier)].map((t) => t.label).join(", ")} pendiente{unconfigured.length + withGaps.length > 1 ? "s" : ""}.
                      </span>
                    )}
                    <Button size="sm" variant="secondary" onClick={() => navigate(`/productos/empaques?categoria=${encodeURIComponent(categoryId)}`)}>
                      Configurar
                    </Button>
                    {withGaps.length > 0 && (
                      <span className="text-xs text-on-surface-soft">
                        {withGaps.map(({ tier, gaps }) => `Falta costo de ${gaps.join(", ")} en ${tier.label}`).join(" · ")}
                      </span>
                    )}
                  </div>
                );
              })()}
            </div>
          )}
        </Card>

        {categoryId && existing && !existing.compatible && !replaceExisting && (
          <Card className="space-y-2">
            <h3 className="font-semibold text-ink">Esta categoría ya tiene reglas que este editor no puede mostrar</h3>
            <p className="text-sm text-on-surface-soft">
              Hay reglas por nivel que no son tablas de bandas compartidas (o sus límites difieren entre niveles). No
              se sobrescriben en silencio: puedes verlas en Reglas de venta, o reemplazarlas por la propuesta de aquí.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => navigate("/productos/reglas")}>
                Ver en Reglas de venta
              </Button>
              <Button size="sm" onClick={() => askToRestore(true)}>
                Reemplazar con la propuesta
              </Button>
            </div>
          </Card>
        )}

        {categoryId && proposal && !draft && !existing?.compatible && !replaceExisting && (
          <Card className="space-y-2">
            {proposal.bands ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-semibold text-ink">Propuesta</h3>
                  <Badge tone={proposal.support === "high" ? "success" : proposal.support === "medium" ? "info" : "warning"}>
                    {SUPPORT_LABEL[proposal.support]}
                  </Badge>
                </div>
                {/*
                  #402: the proposal leads with its CTA; methodology (support,
                  band count, comparison 1–6) lives INSIDE the disclosure —
                  never between the summary and the action. Packaging-config
                  warnings are already said once by the summary above, so they
                  are deduped here; only real money/validation risks stay red.
                */}
                <Button size="sm" onClick={() => loadFromProposal(proposal.bands)}>Editar esta propuesta</Button>
                <Disclosure label="Cómo se calculó">
                  <div className="space-y-2 text-sm text-on-surface-soft">
                    <p>{proposal.supportReason}</p>
                    <p>{proposal.chosenReason}</p>
                    <ul className="list-disc space-y-1 pl-5">
                      {proposal.kSummary.map((option) => (
                        <li key={option.k}>
                          {option.k} banda(s): {option.reason}
                          {option.status === "chosen" ? " — elegida." : "."}
                        </li>
                      ))}
                    </ul>
                    {(() => {
                      const missing = tiers.filter((t) => !packagingConfigured(activeStore?.packaging, t.id));
                      return missing.length
                        ? <p>El cálculo de {missing.map((t) => t.label).join(", ")} usa solo costo de compra hasta configurar sus empaques.</p>
                        : null;
                    })()}
                  </div>
                </Disclosure>
                {proposal.warnings
                  // #402 r2: packaging-status facts (unconfigured OR gaps) are already
                  // said once, neutrally, by the summary above — only real
                  // money/validation risks stay red.
                  .filter((warning) => !warning.includes("Empaque individual de") && !warning.includes("Costo base de"))
                  .map((warning) => (
                    <p key={warning} className="text-sm text-danger">{warning}</p>
                  ))}
              </>
            ) : (
              <p className="text-sm text-on-surface-soft">{proposal.supportReason}</p>
            )}
          </Card>
        )}

        {restoredFromDraft && draft?.dirty && (
          <Card className="space-y-1 border border-terracotta">
            <p className="text-sm text-on-surface">
              Recuperamos tus cambios sin guardar de esta categoría. La tabla guardada sigue intacta hasta que pulses
              «Guardar tabla».
            </p>
          </Card>
        )}

        {(concurrentChange || conflictRefusal) && (
          <Card className="space-y-2 border border-warning">
            <p className="text-sm text-on-surface">
              {conflictRefusal ? (
                <>
                  <strong>Tu guardado fue rechazado:</strong> la tabla guardada de esta categoría ya no coincide con
                  la que cargaste (pudo cambiar en otra ventana o sesión). Tus cambios no se guardaron; decide cuál
                  conservas.
                </>
              ) : (
                <>
                  Las reglas de esta categoría cambiaron en otra sesión mientras editabas. Tu guardado solo tocaría esta
                  categoría, pero conviene revisar antes de continuar.
                </>
              )}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  // Rebuild directly from the CURRENT saved state — the adopt
                  // effect won't re-run (its deps didn't change) and leaving
                  // draft null would dead-end the editor.
                  setDraft(existing?.compatible ? existing.draft : null);
                  setDraftBase(savedSignature);
                  // #219 (dictamen #517): the discarded draft's rejected raw
                  // captures must go with it. #538: so does its stored copy —
                  // the discard is explicit, nothing may resurrect it.
                  setRawCaptures({});
                  forgetStoredDraft();
                  setRestoredFromDraft(false);
                  setConflictRefusal(false);
                }}
              >
                Descartar mis cambios y recargar
              </Button>
              {conflictRefusal && draft?.dirty && (
                <Button size="sm" onClick={() => setConfirmOverwrite(true)}>
                  Guardar mis cambios sobre la tabla nueva
                </Button>
              )}
            </div>
          </Card>
        )}

        {draft && (
          <Card className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold text-ink">Tabla de bandas</h3>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!(proposal?.bands ?? []).length}
                  onClick={() => askToRestore(false)}
                >
                  Restaurar propuesta
                </Button>
                {!(proposal?.bands ?? []).length && (
                  // #538 (review 24-nov, M6): without a proposal there is nothing to restore — say so instead of promising it.
                  <span className="self-center text-xs text-on-surface-soft">Sin propuesta calculada para esta categoría</span>
                )}
                <Button size="sm" variant="ghost" onClick={addBand}>+ Banda</Button>
              </div>
            </div>
            {limitError && <p className="text-sm text-danger">{limitError}</p>}
            {/* #529 (QA): ONE per-category legend concentrates every weak/pending
                level with its affected bands — the long explanation appears a
                single time instead of under each price field. */}
            {tiers.some((tier) =>
              draft.limits.some((_, index) => {
                const support = bandEvidence?.[index]?.priceSupport[tier.id];
                return support != null && support !== "strong";
              })
            ) && (
              <p className="text-xs text-on-surface-soft">
                Mediana actual —{" "}
                {tiers
                  .map((tier) => {
                    const bands = draft.limits
                      .map((_, index) => ({ index, support: bandEvidence?.[index]?.priceSupport[tier.id] }))
                      .filter((band): band is { index: number; support: "weak" | "pending" } =>
                        band.support != null && band.support !== "strong");
                    if (bands.length === 0) return null;
                    return `${tier.label} (${EVIDENCE_LABEL[tierEvidence(tier.label)]}): ${joinSpanish(
                      bands.map((band) => `banda ${band.index + 1} «${SUPPORT_HINT[band.support]}»`)
                    )}`;
                  })
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
            {tierOrderInversions.length > 0 && (
              <div className="space-y-1 rounded-lg bg-warning/10 p-3 text-sm">
                <p className="font-semibold text-on-surface">
                  Revisa estas diferencias antes de guardar:
                </p>
                <ul className="list-disc space-y-1 pl-5 text-on-surface">
                  {[...new Set(tierOrderInversions.map((issue) => issue.index))].map((index) => {
                    const band = draft.limits[index];
                    if (!band) return null;
                    return (
                      <li key={index}>
                        Banda {index + 1} (desde <Money amount={band.min} />, {band.max === undefined ? "sin tope" : <>hasta menos de <Money amount={band.max} /></>}):{" "}
                        {tierOrderInversions.filter((issue) => issue.index === index).map((issue, issueIndex) => (
                          <span key={issue.higherLabel + issue.lowerLabel}>
                            {issueIndex > 0 ? "; " : ""}
                            {issue.higherLabel} <Money amount={issue.higherPrice} /> queda por debajo de {issue.lowerLabel} <Money amount={issue.lowerPrice} />
                          </span>
                        ))}
                        .
                      </li>
                    );
                  })}
                </ul>
                <p className="text-xs text-on-surface-soft">Si estas diferencias son intencionales, confírmalas al guardar. No cambiamos ni ordenamos tus precios.</p>
              </div>
            )}
            <div className="space-y-3">
              {draft.limits.map((limit, index) => (
                <div key={index} className="space-y-2 rounded-lg border border-edge bg-surface px-3 py-2">
                  {tierOrderInversions.filter((issue) => issue.index === index).map((issue) => (
                    <p key={`${issue.higherLabel}-${issue.lowerLabel}`} className="text-xs text-warning">
                      Banda {index + 1}: {issue.higherLabel} <Money amount={issue.higherPrice} /> queda por debajo de {issue.lowerLabel} <Money amount={issue.lowerPrice} />.
                    </p>
                  ))}
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="w-24">
                      {/* #526: the first band's 0 stays, disabled — the old hint
                          repeated the visible value and unbalanced the row. */}
                      <TextField
                        label="Desde $"
                        inputMode="decimal"
                        disabled={index === 0}
                        error={index === 0 ? undefined : captureError(`min-${index}`)}
                        value={index === 0 ? "0" : rawValue(`min-${index}`, String(limit.min))}
                        onChange={(e) => setLimit(index, "min", e.target.value)}
                      />
                    </div>
                    <div className="w-24">
                      <TextField
                        label="Hasta $"
                        inputMode="decimal"
                        placeholder="sin tope"
                        error={captureError(`max-${index}`)}
                        value={rawValue(`max-${index}`, limit.max !== undefined ? String(limit.max) : "")}
                        onChange={(e) => setLimit(index, "max", e.target.value)}
                      />
                    </div>
                    {/* #526: the three band actions travel as ONE group — at 390px
                        they wrap together instead of stranding Dividir on the
                        fields' line; on desktop they align to the right edge. */}
                    <div className="flex flex-wrap gap-2 sm:ml-auto">
                      {/* #531: when no data-driven cut exists (the band's pieces
                          share its own start cost), say so instead of a dead
                          button that looks broken. */}
                      {bandSplitCut(limit, memberCosts) === null ? (
                        <span className="self-center text-xs text-on-surface-soft">
                          Dividir no disponible: el corte dejaría una banda sin piezas.
                        </span>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={bandSplitCut(limit, memberCosts) === null}
                        onClick={() => splitBand(index)}
                      >
                        Dividir
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => removeBand(index)}>Quitar</Button>
                      {/* #336: simulate THIS band in the contribution simulator without retyping it. */}
                      <Button
                        size="sm"
                        variant="ghost"
                        title="Simular esta banda en el simulador de contribución"
                        onClick={() => {
                          if (draft) {
                            // #531: keep the editing session for the round-trip.
                            simulatorRoundTripDraft = { storeId: activeStore?.id ?? "", categoryId, draft, draftBase };
                          }
                          setBandSimulatorPrefill({
                            categoryId,
                            min: limit.min,
                            max: limit.max ?? null,
                          });
                          navigate("/productos/simulador-contribucion");
                        }}
                      >Simular banda</Button>
                    </div>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3">
                    {tiers.map((tier) => {
                      const value = draft.prices[tier.id]?.[index];
                      const support = bandEvidence?.[index]?.priceSupport[tier.id];
                      // #529 (QA reincidencia): the field carries ONLY the short
                      // mark; the long explanation lives ONCE in the per-category
                      // legend above the table — never repeated under each price.
                      const supportHint = support && support !== "strong" ? SUPPORT_HINT[support] : undefined;
                      return (
                        <TextField
                          key={tier.id}
                          label={`${tier.label} (pesos)`}
                          inputMode="decimal"
                          error={captureError(`price-${tier.id}-${index}`) ?? (value === null || value === undefined || !(value > 0) ? "Precio pendiente" : undefined)}
                          hint={supportHint}
                          value={rawValue(`price-${tier.id}-${index}`, value === null || value === undefined ? "" : String(value))}
                          onChange={(e) => setPrice(tier.id, index, e.target.value)}
                        />
                      );
                    })}
                  </div>
                  {bandEvidence?.[index] && (
                    <p className="text-xs text-on-surface-soft">
                      {bandEvidence[index].members.length === 0 ? (
                        "Sin piezas en este rango"
                      ) : (
                        <>
                          Contribución mínima en la banda (con la pieza más cara, empaque individual incluido):{" "}
                          {tiers
                            .map((t) => {
                              const contribution = bandEvidence![index].minContribution[t.id];
                              const value =
                                contribution === null || contribution === undefined
                                  ? "—"
                                  : contribution < 0
                                    ? `-$${Math.abs(contribution)}`
                                    : `$${contribution}`;
                              return `${t.label} ${value}`;
                            })
                            .join(" · ")}
                        </>
                      )}
                    </p>
                  )}
                  {bandEvidence?.[index] && bandEvidence[index].belowCost.length ? (
                    <div className="rounded-lg border border-danger bg-surface px-3 py-2 text-xs">
                      <p className="font-semibold text-danger">
                        {bandEvidence![index].belowCost.length} pieza(s) quedarían con precio sugerido bajo su costo base:
                      </p>
                      <ul className="list-disc pl-5 text-on-surface-soft">
                        {bandEvidence![index].belowCost.map(({ member, tiers: below }) => (
                          <li key={member.id}>
                            {member.name} — costo <Money amount={member.cost} /> · {member.inStock ? "con existencia" : "agotada"} ·{" "}
                            {below.map((b) => `${tiers.find((t) => t.id === b.tierId)?.label ?? b.tierId} $${b.price}`).join(", ")}
                          </li>
                        ))}
                      </ul>
                      <p className="mt-1 text-on-surface-soft">
                        No se subió el precio de toda la banda para taparlas: decide una excepción por producto o un ajuste puntual con Fer.
                        {tiers.some((t) => !packagingConfigured(activeStore?.packaging, t.id) || packagingGaps(activeStore?.packaging, t.id).length > 0)
                          ? " El costo base aún no incluye empaques sin configurar: esta lista puede crecer al completarlos."
                          : ""}
                      </p>
                    </div>
                  ) : null}
                  {bandEvidence?.[index] && (
                    <BandMembers band={bandEvidence[index]} tiers={tiers} serialized={serialized} packaging={activeStore?.packaging} />
                  )}
                </div>
              ))}
            </div>
            {excludedByFinalBand.length > 0 && draft.limits[draft.limits.length - 1].max !== undefined && (
              <div className="space-y-2 rounded-lg bg-warning/10 p-3 text-sm">
                <p className="text-on-surface">
                  Al poner un tope de <Money amount={draft.limits[draft.limits.length - 1].max!} />, {excludedByFinalBand.length} {excludedByFinalBand.length === 1 ? "pieza queda" : "piezas quedan"} fuera de la última banda porque su costo es igual o mayor.
                </p>
                <Disclosure label={`Ver las piezas que quedan fuera (${excludedByFinalBand.length})`}>
                  <ul className="list-disc space-y-1 pl-5 text-sm text-on-surface-soft">
                    {excludedByFinalBand.map((product) => (
                      <li key={product.id}>{product.name} — costo <Money amount={product.cost!} /></li>
                    ))}
                  </ul>
                </Disclosure>
              </div>
            )}
            <p className="text-xs text-on-surface-soft">
              Las bandas eligen por el costo de compra de la pieza, en rangos [desde, hasta): una pieza que cuesta
              exactamente el tope entra en la siguiente. Guardar la tabla NO cambia ningún precio.
            </p>
            <div className="space-y-2 pb-2">
              {pendingPrices.length > 0 && (
                <p id="pending-prices-reason" className="text-sm text-on-surface-soft">{pendingPricesReason}</p>
              )}
              <Button
                full
                aria-describedby={pendingPrices.length > 0 ? "pending-prices-reason" : undefined}
                disabled={!hasUnsavedChanges || busy || !!limitError || captureInvalid || pendingPrices.length > 0}
                onClick={() => void save()}
              >
                {busy ? "Guardando…" : hasUnsavedChanges ? "Guardar tabla" : "Sin cambios"}
              </Button>
              {existing && (
                <Button full variant="danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
                  Quitar tabla de esta categoría
                </Button>
              )}
            </div>
          </Card>
        )}

        {categoryId && draft && serialized && <ImpactPreview products={products} categoryId={categoryId} tiers={tiers} config={previewConfig} packaging={activeStore?.packaging} />}

        {categoryId && existing?.compatible && pendingReviewCount > 0 && (
          <Card className="space-y-2 border border-terracotta">
            <p className="text-sm text-on-surface">
              <span className="font-semibold">Siguiente paso:</span> {pendingReviewCount} pieza(s) de esta categoría
              tienen precios sugeridos distintos a los actuales.
            </p>
            <Button size="sm" onClick={() => navigate(`/productos/reglas?categoria=${categoryId}`)}>
              Revisar precios pendientes de esta categoría ({pendingReviewCount})
            </Button>
          </Card>
        )}
        {/* #402: the saved-table explainer card is GONE — with pending changes
            the single "Siguiente paso" card above already routes to review;
            without them there is nothing to say (no redundant instructions
            before or after saving). */}
      </div>

      <Dialog
        open={confirmRestore}
        title="¿Restaurar la propuesta y perder tus cambios?"
        onClose={() => setConfirmRestore(false)}
        footer={
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={() => setConfirmRestore(false)}>Cancelar</Button>
            <Button
              size="sm"
              onClick={() => {
                setConfirmRestore(false);
                loadFromProposal(proposal?.bands ?? null);
                if (restoreReplacesRules) setReplaceExisting(true);
                setRestoreReplacesRules(false);
              }}
            >
              Restaurar propuesta
            </Button>
          </div>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Vas a sustituir tus ediciones sin guardar por la propuesta calculada. La tabla guardada no cambia; si
          prefieres conservar tus ediciones, cancela.
        </p>
      </Dialog>

      <Dialog
        open={confirmDelete}
        tone="danger"
        title="¿Quitar la tabla de esta categoría?"
        onClose={() => setConfirmDelete(false)}
        footer={
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={() => setConfirmDelete(false)}>Cancelar</Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void remove()}>Quitar tabla</Button>
          </div>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Se elimina la tabla guardada; los precios de los productos no cambian. Las reglas de otras categorías y las
          excepciones por producto se quedan.
        </p>
      </Dialog>

      {/* #538 (QA 24-nov): finishing her work over the fresh table is a
          deliberate, confirmed replacement — never a silent overwrite. */}
      <Dialog
        open={confirmOverwrite}
        title="¿Guardar tus cambios sobre la tabla nueva?"
        onClose={() => setConfirmOverwrite(false)}
        footer={
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={() => setConfirmOverwrite(false)}>Cancelar</Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                setConfirmOverwrite(false);
                // Re-send HER draft against the signature the transaction will
                // actually compare against — read LIVE, because the closure's
                // copy can be older than the listener's latest delivery. The
                // retry only touches this category's table.
                void save(savedSignatureNow.current);
              }}
            >
              Guardar mis cambios
            </Button>
          </div>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Tus bandas y precios sustituyen la tabla guardada actual de esta categoría. Solo cambia esta tabla; los
          precios de tus productos no cambian. Si prefieres revisar primero, cancela y recarga la tabla guardada.
        </p>
      </Dialog>

      <Dialog
        open={confirmTierOrder}
        title="¿Guardar con niveles en orden invertido?"
        onClose={() => setConfirmTierOrder(false)}
        footer={
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={() => setConfirmTierOrder(false)}>Cancelar</Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                setConfirmTierOrder(false);
                void save(undefined, true);
              }}
            >
              Guardar pese a la diferencia
            </Button>
          </div>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Estas diferencias están en tu borrador. Confirma solo si quieres guardar estos precios tal como aparecen; no
          los ordenaremos ni cambiaremos.
        </p>
        <ul className="mt-3 list-disc space-y-3 pl-5 text-sm text-on-surface">
          {[...new Set(tierOrderInversions.map((issue) => issue.index))].map((index) => {
            const band = draft?.limits[index];
            if (!draft || !band) return null;
            const inversions = tierOrderInversions.filter((issue) => issue.index === index);
            return (
              <li key={index}>
                <p className="font-semibold">
                  Banda {index + 1} (desde <Money amount={band.min} />, {band.max === undefined ? "sin tope" : <>hasta menos de <Money amount={band.max} /></>}).
                </p>
                <p>Precios del borrador: {tiers.map((tier, tierIndex) => {
                  const price = draft.prices[tier.id]?.[index];
                  if (typeof price !== "number") return null;
                  return <span key={tier.id}>{tierIndex > 0 ? " · " : ""}{tier.label} <Money amount={price} /></span>;
                })}</p>
                <ul className="mt-1 list-disc space-y-1 pl-5">
                  {inversions.map((issue) => (
                    <li key={`${issue.higherLabel}-${issue.lowerLabel}`}>
                      {issue.higherLabel} <Money amount={issue.higherPrice} /> queda por debajo de {issue.lowerLabel} <Money amount={issue.lowerPrice} />.
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      </Dialog>
    </Screen>
  );
}

/** Which products fall in this band + how their price would change if the
 * DRAFT table were adopted (current → suggested per level, read-only). */
function BandMembers({
  band,
  tiers,
  serialized,
  packaging,
}: {
  band: BandProposal;
  tiers: Array<{ id: string; label: string }>;
  serialized: Record<string, PricingRule> | null;
  packaging: Parameters<typeof baseCostForTier>[2];
}) {
  if (band.members.length === 0) return null;
  return (
    <Disclosure label={`Piezas en esta banda (${band.members.length})`}>
      <div className="space-y-1">
        {band.members.map((member) => (
          <div key={member.id} className="rounded-lg border border-edge bg-surface px-3 py-2 text-xs text-on-surface-soft">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 truncate font-semibold text-on-surface">{member.name}</span>
              <span>costo <Money amount={member.cost} /></span>
            </div>
            <div className="grid gap-1 sm:grid-cols-3">
              {tiers.map((tier) => {
                const current = member.currentPrices[tier.id];
                const suggested =
                  serialized?.[tier.id] && member.cost !== undefined
                    ? suggestedPriceFor(serialized[tier.id], {
                        baseCost: baseCostForTier({ cost: member.cost }, tier.id, packaging),
                        acquisitionCost: member.cost,
                      })
                    : null;
                return (
                  <p key={tier.id}>
                    <span className="font-semibold text-on-surface">{tier.label}:</span>{" "}
                    {current !== undefined ? <Money amount={current} /> : "sin precio"} →{" "}
                    {suggested != null ? (
                      <span className={suggested !== current ? "font-semibold text-terracotta" : ""}>
                        <Money amount={suggested} />
                      </span>
                    ) : (
                      "sin sugerencia"
                    )}
                  </p>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </Disclosure>
  );
}

/** Read-only scenario: how many pieces would change (up/down) per level if the
 * draft table were adopted, SPLIT by stock (historical catalog vs sellable
 * inventory, P1) and surfacing which pieces would land under their full base
 * cost (P0-1). Not a projection of future profit. */
function emptyImpact() {
  return {
    up: 0,
    upInStock: 0,
    down: 0,
    downInStock: 0,
    same: 0,
    noSuggestion: 0,
    belowCost: 0,
    belowCostInStock: 0,
    belowCostList: [] as Array<{ id: string; name: string; cost: number; inStock: boolean; price: number; base: number }>,
  };
}

function ImpactPreview({
  products,
  categoryId,
  tiers,
  config,
  packaging,
}: {
  products: Product[];
  categoryId: string;
  tiers: Array<{ id: string; label: string }>;
  config: Parameters<typeof resolveRule>[0];
  packaging: Parameters<typeof baseCostForTier>[2];
}) {
  const impact = useMemo(() => {
    // Any category position counts (that is how resolveRule matches), and
    // suggestions resolve against the FULL config — a byProduct exception or a
    // byTier fallback shows here exactly as Reglas will apply it.
    const members = products.filter(
      (p): p is Product & { cost: number } => !!p.categoryIds?.includes(categoryId) && typeof p.cost === "number" && p.cost > 0
    );
    let exceptions = 0;
    const byTier = Object.fromEntries(
      tiers.map((tier): [string, ReturnType<typeof emptyImpact>] => {
        const impact = emptyImpact();
        for (const product of members) {
          const inStock = (product.quantityOnHand ?? 0) > 0;
          const current = product.prices?.[tier.id];
          const base = baseCostForTier(product, tier.id, packaging);
          const resolved = resolveRule(config, tier.id, product);
          if (resolved?.origin === "product") exceptions += 1;
          const suggested = resolved ? suggestedPriceFor(resolved.rule, { baseCost: base, acquisitionCost: product.cost }) : null;
          if (suggested == null) {
            impact.noSuggestion += 1;
            continue;
          }
          if (base !== undefined && suggested < base) {
            impact.belowCost += 1;
            if (inStock) impact.belowCostInStock += 1;
            impact.belowCostList.push({ id: product.id, name: product.name, cost: product.cost, inStock, price: suggested, base });
          }
          if (current === undefined || suggested > current) {
            impact.up += 1;
            if (inStock) impact.upInStock += 1;
          } else if (suggested < current) {
            impact.down += 1;
            if (inStock) impact.downInStock += 1;
          } else impact.same += 1;
        }
        impact.belowCostList.sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
        return [tier.id, impact];
      })
    );
    return { total: members.length, byTier, exceptions };
  
  }, [products, categoryId, tiers, config, packaging]);

  if (impact.total === 0) return null;
  return (
    <Card className="space-y-2">
      <h3 className="font-semibold text-ink">Si adoptaras esta tabla (escenario, no proyección)</h3>
      <p className="text-sm text-on-surface-soft">
        {impact.total} piezas con costo en la categoría (histórico completo; la cifra "en existencia" es el inventario
        vendible de hoy):
      </p>
      <div className="grid gap-1 sm:grid-cols-3">
        {tiers.map((tier) => {
          const t = impact.byTier[tier.id];
          return (
            <p key={tier.id} className="text-xs text-on-surface-soft">
              <span className="font-semibold text-on-surface">{tier.label}:</span> {t.up} subirían ({t.upInStock} en
              existencia) · {t.down} bajarían ({t.downInStock} en existencia) · {t.same} iguales · {t.noSuggestion} sin
              sugerencia
            </p>
          );
        })}
      </div>
      {tiers.some((tier) => impact.byTier[tier.id].belowCost > 0) && (
        <div className="rounded-lg border border-danger px-3 py-2 text-xs">
          <p className="font-semibold text-danger">
            Piezas cuyo precio sugerido queda BAJO su costo base ({tiers.reduce((acc, t) => acc + impact.byTier[t.id].belowCost, 0)} precio(s),{" "}
            {tiers.reduce((acc, t) => acc + impact.byTier[t.id].belowCostInStock, 0)} en piezas con existencia):
          </p>
          {tiers.some((t) => !packagingConfigured(packaging, t.id) || packagingGaps(packaging, t.id).length > 0) && (
            <p className="text-on-surface-soft">El costo base aún no incluye empaques sin configurar: esta lista puede crecer al completarlos.</p>
          )}
          <ul className="list-disc pl-5 text-on-surface-soft">
            {tiers.flatMap((tier) =>
              impact.byTier[tier.id].belowCostList.map((piece) => (
                <li key={`${tier.id}-${piece.id}`}>
                  {piece.name} — {tier.label} ${piece.price} vs costo base ${piece.base} · {piece.inStock ? "con existencia" : "agotada"}
                </li>
              ))
            )}
          </ul>
          <p className="mt-1 text-on-surface-soft">
            Vender con pérdida requiere decisión explícita: al aplicar precios en Reglas de venta estas sugerencias se
            omiten solas (salvo excepción por producto).
          </p>
        </div>
      )}
      {impact.exceptions > 0 && (
        <p className="text-xs text-on-surface-soft">
          {impact.exceptions} sugerencia(s) vienen de excepciones por producto (ganán a la tabla y requerirán tu
          confirmación expresa al aplicar).
        </p>
      )}
      <p className="text-xs text-on-surface-soft">
        Nada cambia hasta que apliques precios pieza por pieza en Reglas de venta. Las excepciones por producto ganan
        a esta tabla.
      </p>
    </Card>
  );
}
