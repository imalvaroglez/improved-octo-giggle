// #253 — Empaques por nivel: Fer configures ONCE which materials each price
// level carries (per piece and once per order). The estimated costs are
// planning inputs only — real charges always come from consuming the linked
// supplies (#184) when preparing an order.
import { useEffect, useMemo, useState } from "react";
import { useStore } from "../../app/StoreProvider";
import {
  Badge,
  Button,
  Card,
  CheckboxField,
  Dialog,
  Screen,
  ScreenHeader,
  SelectField,
  TextField,
  useToast,
} from "../../design-system";
import { tiersForStore } from "../../lib/pricing";
import { formatMoneyExact, parseAmount, sanitizeMoneyInput } from "../../lib/money";
import { uid } from "../../lib/ids";
import { supplyAvailableQuantity } from "../../lib/expenses";
import { supplyEstimateCents } from "../../lib/packaging";
import { navigate } from "../../lib/router";
import type { PackagingMaterial, StorePackaging, TierPackaging } from "../../types";

function emptyPackaging(): StorePackaging {
  return { materials: [], byTier: {} };
}

function clonePackaging(packaging: StorePackaging | undefined): StorePackaging {
  return packaging ? JSON.parse(JSON.stringify(packaging)) : emptyPackaging();
}

const PACKAGING_DRAFT_VERSION = 1;

function isStorePackaging(value: unknown): value is StorePackaging {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<StorePackaging>;
  if (!Array.isArray(candidate.materials) || !candidate.byTier || typeof candidate.byTier !== "object") return false;
  if (!candidate.materials.every((material) =>
    !!material && typeof material.id === "string" && typeof material.name === "string"
    && (material.estimatedCost === undefined || typeof material.estimatedCost === "number")
    && (material.supplyExpenseId === undefined || typeof material.supplyExpenseId === "string")
  )) return false;
  return Object.values(candidate.byTier).every((profile) =>
    !!profile && Array.isArray(profile.perPiece) && Array.isArray(profile.perOrder)
    && [...profile.perPiece, ...profile.perOrder].every((line) =>
      !!line && typeof line.materialId === "string" && typeof line.units === "number"
    )
  );
}

function readPackagingDraft(key: string | null): StorePackaging | null {
  if (!key) return null;
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "null") as { v?: unknown; draft?: unknown } | null;
    return stored?.v === PACKAGING_DRAFT_VERSION && isStorePackaging(stored.draft)
      ? clonePackaging(stored.draft)
      : null;
  } catch {
    return null;
  }
}

function writePackagingDraft(key: string, draft: StorePackaging): boolean {
  try {
    localStorage.setItem(key, JSON.stringify({ v: PACKAGING_DRAFT_VERSION, draft }));
    return true;
  } catch {
    return false;
  }
}

function clearPackagingDraft(key: string): boolean {
  try {
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

type UsageSelection = { tierId: string; group: "perPiece" | "perOrder"; units: number };

export function PackagingScreen() {
  const { state, activeStore, savePackaging, draftOwnerId } = useStore();
  const toast = useToast();
  const draftKey = activeStore && draftOwnerId
    ? `store-os:packaging-draft:${draftOwnerId}:${activeStore.id}`
    : null;
  const [draft, setDraft] = useState<StorePackaging>(() => readPackagingDraft(draftKey) ?? clonePackaging(activeStore?.packaging));
  const [savedPackaging, setSavedPackaging] = useState<StorePackaging>(() => clonePackaging(activeStore?.packaging));
  const [draftIdentity, setDraftIdentity] = useState(draftKey);
  const [draftStorageFailed, setDraftStorageFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [materialDialog, setMaterialDialog] = useState<PackagingMaterial | "new" | null>(null);
  const [supplySetup, setSupplySetup] = useState<{ material?: PackagingMaterial } | null>(null);

  const tiers = useMemo(() => tiersForStore(activeStore), [activeStore]);
  const supplies = useMemo(
    () =>
      state.expenses.filter(
        (expense) =>
          expense.storeId === activeStore?.id &&
          expense.category === "supplies" &&
          !!expense.supply &&
          !expense.simplifiedOperation
      ),
    [state.expenses, activeStore?.id]
  );
  const materialName = (id: string) => draft.materials.find((m) => m.id === id)?.name ?? "—";
  const dirty = JSON.stringify(draft) !== JSON.stringify(savedPackaging);
  const returnCategoryId = new URLSearchParams(window.location.search).get("categoria");
  const hasAvailableSupplies = supplies.some((expense) => supplyAvailableQuantity(expense) > 0);

  // A draft belongs to one signed-in person and store. Restore it after route
  // changes/reloads, but never carry it across a store or account switch.
  useEffect(() => {
    const latest = clonePackaging(activeStore?.packaging);
    if (draftIdentity !== draftKey) {
      setDraftIdentity(draftKey);
      setSavedPackaging(latest);
      setDraft(readPackagingDraft(draftKey) ?? latest);
      return;
    }
    if (!dirty) {
      setDraft(latest);
      setSavedPackaging(latest);
    }
  }, [draftIdentity, draftKey, JSON.stringify(activeStore?.packaging ?? null), dirty]);

  useEffect(() => {
    if (!draftKey || draftIdentity !== draftKey) return;
    const persisted = dirty ? writePackagingDraft(draftKey, draft) : clearPackagingDraft(draftKey);
    setDraftStorageFailed(!persisted);
  }, [draft, dirty, draftIdentity, draftKey]);

  function patchDraft(mutate: (packaging: StorePackaging) => void) {
    setDraft((current) => {
      const next = clonePackaging(current);
      mutate(next);
      return next;
    });
  }

  async function save() {
    // Validation first: referenced materials must exist and units must be
    // positive integers — a broken profile must never reach the store doc.
    for (const material of draft.materials) {
      if (!material.name.trim()) {
        toast.error("Todos los materiales necesitan nombre.");
        return;
      }
      if (material.estimatedCost !== undefined && !(material.estimatedCost >= 0)) {
        toast.error(`El costo estimado de "${material.name}" no es válido.`);
        return;
      }
    }
    for (const [tierId, profile] of Object.entries(draft.byTier)) {
      for (const [group, lines] of [["porPieza", profile.perPiece], ["porPedido", profile.perOrder]] as const) {
        for (const line of lines) {
          if (!draft.materials.some((m) => m.id === line.materialId)) {
            toast.error(`El perfil de ${tiers.find((t) => t.id === tierId)?.label ?? tierId} usa un material que ya no existe (${group}).`);
            return;
          }
          if (!Number.isSafeInteger(line.units) || line.units < 1) {
            toast.error(`Las unidades de ${materialName(line.materialId)} deben ser enteras y al menos 1.`);
            return;
          }
        }
      }
    }
    // Adversarial 1d: a seeded null cost normalizes to absent — nulls never
    // reach the store doc.
    const clean: StorePackaging = {
      ...draft,
      materials: draft.materials.map((m) => ({
        ...m,
        ...(m.estimatedCost == null ? { estimatedCost: undefined } : {}),
      })),
    };
    clean.materials = clean.materials.map(({ estimatedCost, ...rest }) =>
      estimatedCost === undefined ? rest : { ...rest, estimatedCost }
    );
    setBusy(true);
    try {
      await savePackaging(clean);
      setDraft(clean);
      setSavedPackaging(clonePackaging(clean));
      toast.success("Empaques guardados.");
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "No se pudieron guardar los empaques.");
    } finally {
      setBusy(false);
    }
  }

  function applySupplySetup(material: PackagingMaterial, usages: UsageSelection[]) {
    patchDraft((packaging) => {
      const existingIndex = packaging.materials.findIndex((item) => item.id === material.id);
      if (existingIndex >= 0) packaging.materials[existingIndex] = material;
      else packaging.materials.push(material);

      for (const usage of usages) {
        const profile: TierPackaging = packaging.byTier[usage.tierId] ?? { perPiece: [], perOrder: [] };
        const current = profile[usage.group].find((line) => line.materialId === material.id);
        if (current) current.units = usage.units;
        else profile[usage.group].push({ materialId: material.id, units: usage.units });
        packaging.byTier[usage.tierId] = profile;
      }
    });
  }

  function removeMaterial(id: string) {
    const referenced = Object.entries(draft.byTier).some(([, profile]) =>
      [...profile.perPiece, ...profile.perOrder].some((line) => line.materialId === id)
    );
    if (referenced) {
      toast.error("Ese material está usado en perfiles de nivel; quítalo de los perfiles primero.");
      return;
    }
    patchDraft((packaging) => {
      packaging.materials = packaging.materials.filter((m) => m.id !== id);
    });
  }

  return (
    <Screen>
      <ScreenHeader
        title="Empaques"
        subtitle="Materiales por nivel de clienta — se sugieren al preparar un pedido"
      />
      <div className="space-y-4">
        {dirty && (
          <p role="status" className={draftStorageFailed ? "text-sm text-warning" : "text-sm text-on-surface-soft"}>
            {draftStorageFailed
              ? "No se pudo conservar el borrador en este dispositivo. Guarda los cambios antes de salir."
              : "Borrador guardado en este dispositivo para tu sesión y esta tienda. Aún falta guardar los cambios en la tienda."}
          </p>
        )}
        <Card className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold text-ink">Materiales</h2>
            <div className="flex flex-wrap gap-2">
              {hasAvailableSupplies && (
                <Button size="sm" onClick={() => setSupplySetup({})}>Usar suministro</Button>
              )}
              <Button size="sm" variant="secondary" onClick={() => setMaterialDialog("new")}>
                {hasAvailableSupplies ? "+ Material sin suministro" : "+ Agregar"}
              </Button>
            </div>
          </div>
          {draft.materials.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-on-surface-soft">
                {supplies.some((expense) => supplyAvailableQuantity(expense) > 0)
                  ? "Elige un suministro ya registrado para no volver a capturar su nombre ni su costo."
                  : "Bolsa transparente, cartoncito, moño… puedes crear un material de planeación y vincular un suministro cuando lo registres en Gastos."}
              </p>
              {hasAvailableSupplies
                ? <Button size="sm" onClick={() => setSupplySetup({})}>Usar suministro</Button>
                : <Button size="sm" variant="secondary" onClick={() => navigate("/productos/gastos")}>Registrar compra en Gastos</Button>}
            </div>
          ) : (
            <ul className="space-y-2">
              {draft.materials.map((material) => {
                const supply = supplies.find((s) => s.id === material.supplyExpenseId);
                const estimateCents = supply ? supplyEstimateCents(supply) : null;
                const estimatedFromSupply = estimateCents !== null
                  && material.estimatedCost !== undefined
                  && Math.round(material.estimatedCost * 100) === estimateCents;
                return (
                  <li key={material.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-edge bg-surface px-3 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-ink">{material.name}</p>
                      <p className="text-xs text-on-surface-soft">
                        {material.estimatedCost !== undefined
                          ? `Estimado para precios: ${formatMoneyExact(material.estimatedCost)}/u · ${supply && estimatedFromSupply ? "estimado desde suministro" : supply ? "ajustado manualmente" : "solo planeación"} · `
                          : "Costo estimado pendiente · "}
                        {supply
                          ? `${supply.description ?? "Suministro"} · ${supplyAvailableQuantity(supply)} disponibles · compra ${formatMoneyExact(supply.amount)}${estimateCents !== null ? ` · aprox. ${formatMoneyExact(estimateCents / 100)}/u` : ""}`
                          : material.supplyExpenseId
                            ? "suministro no disponible para esta tienda"
                            : "sin suministro para descontar"}
                      </p>
                    </div>
                    <div className="flex gap-1">
              {(hasAvailableSupplies || !!material.supplyExpenseId) && (
                        <Button size="sm" variant="ghost" onClick={() => setSupplySetup({ material })}>
                          {material.supplyExpenseId ? "Cambiar lote" : "Vincular suministro"}
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" onClick={() => setMaterialDialog(material)}>Editar</Button>
                      <Button size="sm" variant="ghost" onClick={() => removeMaterial(material.id)}>Eliminar</Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        {tiers.map((tier) => {
          const profile = draft.byTier[tier.id];
          return (
            <Card key={tier.id} className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold text-ink">{tier.label}</h3>
                <Badge tone={profile ? "success" : "neutral"}>{profile ? "configurado" : "sin perfil"}</Badge>
              </div>
              {(["perPiece", "perOrder"] as const).map((group) => (
                <div key={group} className="space-y-2">
                  <p className="text-xs font-semibold uppercase tracking-wide text-on-surface-soft">
                    {group === "perPiece" ? "Por pieza vendida" : "Una vez por pedido"}
                  </p>
                  {(profile?.[group] ?? []).map((line, index) => (
                    <div key={`${line.materialId}-${index}`} className="flex flex-wrap items-end gap-2">
                      <div className="min-w-40 flex-1">
                        <SelectField
                          label="Material"
                          value={line.materialId}
                          onChange={(next) =>
                            patchDraft((packaging) => {
                              packaging.byTier[tier.id]![group][index].materialId = next;
                            })
                          }
                          options={draft.materials.map((m) => ({ value: m.id, label: m.name }))}
                        />
                      </div>
                      <div className="w-24">
                        <TextField
                          label="Unidades"
                          inputMode="numeric"
                          value={String(line.units)}
                          onChange={(e) =>
                            patchDraft((packaging) => {
                              packaging.byTier[tier.id]![group][index].units = Math.max(0, Math.round(Number(e.target.value.replace(/[^\d]/g, "")) || 0));
                            })
                          }
                        />
                      </div>
                      <Button
                        variant="ghost"
                        onClick={() =>
                          patchDraft((packaging) => {
                            const profile = packaging.byTier[tier.id]!;
                            profile[group] = profile[group].filter((_, i) => i !== index);
                          })
                        }
                      >
                        Quitar
                      </Button>
                    </div>
                  ))}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={draft.materials.length === 0}
                    onClick={() =>
                      patchDraft((packaging) => {
                        const profile: TierPackaging = packaging.byTier[tier.id] ?? { perPiece: [], perOrder: [] };
                        profile[group] = [...profile[group], { materialId: draft.materials[0].id, units: 1 }];
                        packaging.byTier[tier.id] = profile;
                      })
                    }
                  >
                    + {group === "perPiece" ? "Material por pieza" : "Material por pedido"}
                  </Button>
                </div>
              ))}
            </Card>
          );
        })}

        <div className="space-y-2 pb-6">
          <Button full disabled={!dirty || busy} onClick={() => void save()}>
            {busy ? "Guardando…" : dirty ? "Guardar empaques" : "Sin cambios"}
          </Button>
          {returnCategoryId && (
            <Button
              full
              variant="secondary"
              onClick={() =>
                navigate(`/productos/estrategia?categoria=${encodeURIComponent(returnCategoryId)}&revisar=empaques`)
              }
            >
              Volver a Estrategia de precios
            </Button>
          )}
          <p className="text-xs text-on-surface-soft">
            Los costos estimados son solo planeación: el cargo real sale de consumir los suministros
            vinculados al preparar cada pedido, y jamás entra al costo de inventario.
          </p>
        </div>
      </div>

      {materialDialog !== null && (
        <MaterialDialog
          material={materialDialog === "new" ? null : materialDialog}
          onClose={() => setMaterialDialog(null)}
          onSave={(material) => {
            patchDraft((packaging) => {
              const existing = packaging.materials.findIndex((m) => m.id === material.id);
              if (existing >= 0) packaging.materials[existing] = material;
              else packaging.materials.push(material);
            });
            setMaterialDialog(null);
          }}
        />
      )}
      {supplySetup && (
        <SupplySetupDialog
          initialMaterial={supplySetup.material}
          materials={draft.materials}
          packaging={draft}
          supplies={supplies}
          tiers={tiers}
          onClose={() => setSupplySetup(null)}
          onApply={(material, usages) => {
            applySupplySetup(material, usages);
            setSupplySetup(null);
          }}
        />
      )}
    </Screen>
  );
}

function SupplySetupDialog({
  initialMaterial,
  materials,
  packaging,
  supplies,
  tiers,
  onClose,
  onApply,
}: {
  initialMaterial?: PackagingMaterial;
  materials: PackagingMaterial[];
  packaging: StorePackaging;
  supplies: ReturnType<typeof useStore>["state"]["expenses"];
  tiers: Array<{ id: string; label: string }>;
  onClose: () => void;
  onApply: (material: PackagingMaterial, usages: UsageSelection[]) => void;
}) {
  const [supplyId, setSupplyId] = useState(initialMaterial?.supplyExpenseId ?? "");
  const [search, setSearch] = useState("");
  const [sameNameChoice, setSameNameChoice] = useState<"link" | "new" | null>(null);
  const [newName, setNewName] = useState("");
  const [selectedUsage, setSelectedUsage] = useState<Record<string, boolean>>({});
  const [unitText, setUnitText] = useState<Record<string, string>>({});
  const toast = useToast();

  const selectedSupply = supplies.find((supply) => supply.id === supplyId);
  const listedSupplies = supplies.filter((supply) =>
    supplyAvailableQuantity(supply) > 0 || supply.id === initialMaterial?.supplyExpenseId
  );
  const matchesSearch = listedSupplies.filter((supply) =>
    `${supply.description ?? ""} ${supply.date}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())
  );
  const selectOptions = matchesSearch.map((supply) => {
    const estimateCents = supplyEstimateCents(supply);
    return {
      value: supply.id,
      label: `${supply.description ?? "Suministro"} · ${supplyAvailableQuantity(supply)} disponibles · compra ${formatMoneyExact(supply.amount)}${estimateCents === null ? "" : ` · aprox. ${formatMoneyExact(estimateCents / 100)}/u`}`,
    };
  });
  if (selectedSupply && !selectOptions.some((option) => option.value === selectedSupply.id)) {
    const estimateCents = supplyEstimateCents(selectedSupply);
    selectOptions.unshift({
      value: selectedSupply.id,
      label: `${selectedSupply.description ?? "Suministro"} · ${supplyAvailableQuantity(selectedSupply)} disponibles · compra ${formatMoneyExact(selectedSupply.amount)}${estimateCents === null ? "" : ` · aprox. ${formatMoneyExact(estimateCents / 100)}/u`}`,
    });
  }

  const linkedMaterial = selectedSupply
    ? materials.find((material) => material.supplyExpenseId === selectedSupply.id)
    : undefined;
  const matchingUnlinked = selectedSupply?.description?.trim()
    ? materials.find((material) =>
        !material.supplyExpenseId
        && material.name.trim().toLocaleLowerCase() === selectedSupply.description!.trim().toLocaleLowerCase()
      )
    : undefined;
  const duplicateMaterial = initialMaterial && linkedMaterial && linkedMaterial.id !== initialMaterial.id
    ? linkedMaterial
    : undefined;
  const targetMaterial = initialMaterial ?? linkedMaterial ?? (sameNameChoice === "link" ? matchingUnlinked : undefined);
  const estimateCents = selectedSupply ? supplyEstimateCents(selectedSupply) : null;

  let proposedEstimatedCost = estimateCents === null ? undefined : estimateCents / 100;
  if (targetMaterial?.estimatedCost !== undefined && selectedSupply) {
    const previousSupply = supplies.find((supply) => supply.id === targetMaterial.supplyExpenseId);
    const previousEstimate = previousSupply ? supplyEstimateCents(previousSupply) : null;
    const wasDerived = previousEstimate !== null
      && Math.round(targetMaterial.estimatedCost * 100) === previousEstimate;
    if (!wasDerived) proposedEstimatedCost = targetMaterial.estimatedCost;
  }
  const estimatedFromSelectedSupply = estimateCents !== null
    && proposedEstimatedCost !== undefined
    && Math.round(proposedEstimatedCost * 100) === estimateCents;

  const hasSelectedUsage = Object.values(selectedUsage).some(Boolean);
  const changesSupplyLink = !!targetMaterial && !!selectedSupply && targetMaterial.supplyExpenseId !== selectedSupply.id;
  const hasUsableSupply = !!selectedSupply && supplyAvailableQuantity(selectedSupply) > 0;
  const needsSameNameChoice = !!matchingUnlinked && !targetMaterial && sameNameChoice === null;
  const nameForNewMaterial = sameNameChoice === "new"
    ? newName.trim()
    : newName.trim() || selectedSupply?.description?.trim() || "";
  const canSubmit = hasUsableSupply
    && !duplicateMaterial
    && !needsSameNameChoice
    && (!!targetMaterial || nameForNewMaterial.length > 0)
    && (hasSelectedUsage || changesSupplyLink);

  useEffect(() => {
    if (selectedSupply && !initialMaterial && !linkedMaterial && sameNameChoice !== "link") {
      setNewName(selectedSupply.description ?? "");
    }
  }, [selectedSupply?.id]);

  function usageKey(tierId: string, group: UsageSelection["group"]) {
    return `${tierId}:${group}`;
  }

  function existingUsage(tierId: string, group: UsageSelection["group"]) {
    if (!targetMaterial) return undefined;
    return packaging.byTier[tierId]?.[group].find((line) => line.materialId === targetMaterial.id);
  }

  function save() {
    if (!selectedSupply || !hasUsableSupply) {
      toast.error("Elige un suministro con existencias disponibles.");
      return;
    }
    if (duplicateMaterial) {
      toast.error(`Este suministro ya está vinculado a «${duplicateMaterial.name}». Usa ese material para evitar un cargo duplicado.`);
      return;
    }
    if (needsSameNameChoice) {
      toast.error("Confirma si vinculas el material existente o creas otro con nombre distinto.");
      return;
    }
    const usages: UsageSelection[] = [];
    for (const tier of tiers) {
      for (const group of ["perPiece", "perOrder"] as const) {
        const key = usageKey(tier.id, group);
        if (existingUsage(tier.id, group) || !selectedUsage[key]) continue;
        const rawUnits = unitText[key] ?? "1";
        const units = Number(rawUnits);
        if (!Number.isSafeInteger(units) || units < 1) {
          toast.error(`Captura cuántas unidades se usan en ${tier.label}.`);
          return;
        }
        usages.push({ tierId: tier.id, group, units });
      }
    }
    if (!targetMaterial && !nameForNewMaterial) {
      toast.error("Escribe el nombre del material.");
      return;
    }
    const material: PackagingMaterial = targetMaterial
      ? {
          ...targetMaterial,
          ...(proposedEstimatedCost !== undefined ? { estimatedCost: proposedEstimatedCost } : {}),
          supplyExpenseId: selectedSupply.id,
        }
      : {
          id: uid("mat"),
          name: nameForNewMaterial,
          ...(proposedEstimatedCost !== undefined ? { estimatedCost: proposedEstimatedCost } : {}),
          supplyExpenseId: selectedSupply.id,
        };
    onApply(material, usages);
  }

  return (
    <Dialog
      open
      title={initialMaterial ? "Vincular suministro" : "Usar suministro"}
      wide
      onClose={onClose}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button disabled={!canSubmit} onClick={save}>
            {changesSupplyLink ? "Vincular lote" : "Agregar a empaques"}
          </Button>
        </>
      )}
    >
      <div className="space-y-4">
        {listedSupplies.length === 0 ? (
          <div className="space-y-2">
            <p className="text-sm text-on-surface-soft">No hay suministros con existencias en esta tienda.</p>
            <p className="text-xs text-on-surface-soft">Registra la compra en Gastos; después podrás vincularla sin recapturar su nombre ni su costo.</p>
            <Button variant="secondary" onClick={() => navigate("/productos/gastos")}>Ir a Gastos</Button>
          </div>
        ) : (
          <>
            <TextField label="Buscar suministro" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Nombre o fecha" />
            <SelectField
              label="Suministro"
              value={supplyId}
              onChange={(next) => {
                setSupplyId(next);
                setSameNameChoice(null);
              }}
              options={[{ value: "", label: "Elige un suministro…" }, ...selectOptions]}
            />
            {selectedSupply && (
              <div className="space-y-1 rounded-lg bg-surface-muted px-3 py-2 text-sm">
                <p className="font-semibold text-on-surface">
                  {supplyAvailableQuantity(selectedSupply)} disponibles · compra {formatMoneyExact(selectedSupply.amount)}
                  {estimateCents === null ? "" : ` · aprox. ${formatMoneyExact(estimateCents / 100)}/u`}
                </p>
                {proposedEstimatedCost !== undefined && (
                  <p className="text-xs text-on-surface-soft">
                    Estimado para precios: {formatMoneyExact(proposedEstimatedCost)}/u · {estimatedFromSelectedSupply ? "estimado desde suministro" : "ajustado manualmente"}
                  </p>
                )}
                {supplyAvailableQuantity(selectedSupply) === 0 && (
                  <p className="text-xs text-warning">Este lote está agotado. Elige otra compra para conservar el mismo material.</p>
                )}
              </div>
            )}
            {duplicateMaterial && (
              <p className="text-sm text-danger">
                Este lote ya está vinculado a «{duplicateMaterial.name}». Usa ese material para evitar descontar el mismo suministro dos veces.
              </p>
            )}
            {linkedMaterial && !initialMaterial && (
              <p className="text-sm text-on-surface-soft">
                Este lote ya usa el material «{linkedMaterial.name}». Lo reutilizaremos y conservaremos sus perfiles.
              </p>
            )}
            {matchingUnlinked && !linkedMaterial && !initialMaterial && sameNameChoice === null && (
              <div className="space-y-2 rounded-lg border border-warning bg-surface px-3 py-2">
                <p className="text-sm text-on-surface">Ya existe un material llamado «{matchingUnlinked.name}». Elige si quieres vincularlo o crear otro.</p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" onClick={() => setSameNameChoice("link")}>Vincular a material existente</Button>
                  <Button size="sm" variant="secondary" onClick={() => { setSameNameChoice("new"); setNewName(""); }}>Crear otro material</Button>
                </div>
              </div>
            )}
            {sameNameChoice === "new" && (
              <TextField label="Nombre del nuevo material" value={newName} onChange={(event) => setNewName(event.target.value)} />
            )}
            {selectedSupply && !targetMaterial && sameNameChoice !== "new" && !selectedSupply.description?.trim() && (
              <TextField label="Nombre del material" value={newName} onChange={(event) => setNewName(event.target.value)} />
            )}
            {selectedSupply && !duplicateMaterial && !needsSameNameChoice && (
              <div className="space-y-2">
                <p className="text-sm font-semibold text-on-surface">
                  {targetMaterial ? `Material: ${targetMaterial.name}` : `Material: ${nameForNewMaterial || "Escribe su nombre"}`}
                </p>
                <p className="text-xs text-on-surface-soft">Selecciona los usos que apliquen. Los niveles no elegidos quedan sin configurar.</p>
                <div>
                  <div>
                    <div className="grid grid-cols-[minmax(5.5rem,0.9fr)_repeat(2,minmax(0,1fr))] gap-x-1 sm:gap-x-3 border-b border-edge px-2 pb-2 text-xs font-semibold text-on-surface-soft">
                      <span>Nivel</span><span>Por pieza</span><span>Por pedido</span>
                    </div>
                    {tiers.map((tier) => (
                      <div key={tier.id} className="grid grid-cols-[minmax(5.5rem,0.9fr)_repeat(2,minmax(0,1fr))] items-start gap-x-1 sm:gap-x-3 border-b border-edge px-2 py-1.5 last:border-b-0">
                        <h3 className="min-w-0 break-words py-2 text-sm font-semibold leading-tight text-ink">{tier.label}</h3>
                      {(["perPiece", "perOrder"] as const).map((group) => {
                        const key = usageKey(tier.id, group);
                        const current = existingUsage(tier.id, group);
                        const checked = !!current || !!selectedUsage[key];
                        const label = `${group === "perPiece" ? "Por pieza" : "Por pedido"} · ${tier.label}`;
                        return (
                          <div key={group} className="min-w-0">
                            <CheckboxField
                              label={label}
                              checked={checked}
                              disabled={!!current}
                              onChange={(value) => setSelectedUsage((prev) => ({ ...prev, [key]: value }))}
                              caption={current ? `Configurado: ${current.units}` : undefined}
                            />
                            {checked && !current && (
                              <div className="w-24 pl-6">
                                <TextField
                                  label={`Unidades · ${tier.label} · ${group === "perPiece" ? "pieza" : "pedido"}`}
                                  inputMode="numeric"
                                  value={unitText[key] ?? "1"}
                                  onChange={(event) => setUnitText((prev) => ({ ...prev, [key]: event.target.value.replace(/[^\d]/g, "") }))}
                                />
                              </div>
                            )}
                          </div>
                        );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

function MaterialDialog({
  material,
  onClose,
  onSave,
}: {
  material: PackagingMaterial | null;
  onClose: () => void;
  onSave: (material: PackagingMaterial) => void;
}) {
  const toast = useToast();
  const [name, setName] = useState(material?.name ?? "");
  const [costText, setCostText] = useState(material?.estimatedCost !== undefined ? String(material.estimatedCost) : "");
  const cost = parseAmount(costText);

  function save() {
    if (!name.trim()) {
      toast.error("Escribe el nombre del material.");
      return;
    }
    if (costText.trim() !== "" && (cost === undefined || cost < 0)) {
      toast.error("El costo estimado no es válido.");
      return;
    }
    onSave({
      id: material?.id ?? uid("mat"),
      name: name.trim(),
      ...(cost !== undefined ? { estimatedCost: cost } : {}),
      ...(material?.supplyExpenseId ? { supplyExpenseId: material.supplyExpenseId } : {}),
    });
  }

  return (
    <Dialog
      open
      title={material ? "Editar material" : "Nuevo material"}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button onClick={save}>Guardar</Button>
        </>
      }
    >
      <div className="space-y-4">
        <TextField label="Nombre" placeholder="p. ej. Bolsa transparente" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
        <TextField
          label="Costo estimado por unidad (opcional)"
          inputMode="decimal"
          placeholder="p. ej. 0.50"
          value={costText}
          onChange={(e) => setCostText(sanitizeMoneyInput(e.target.value))}
          hint="Solo para planear precios; el cargo real siempre sale del suministro."
        />
        <p className="text-xs text-on-surface-soft">
          {material?.supplyExpenseId
            ? "Para cambiar el lote, usa «Cambiar lote» junto al material."
            : "Este material no descuenta suministros hasta que lo vincules desde la lista."}
        </p>
      </div>
    </Dialog>
  );
}
