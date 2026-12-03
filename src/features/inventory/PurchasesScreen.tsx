import { useEffect, useRef, useState } from "react";
import { useStore, newPurchase } from "../../app/StoreProvider";
import { Button, Screen, ScreenHeader } from "../../design-system";
import { navigate } from "../../lib/router";
import { PurchaseForm } from "./PurchaseForm";
import { useListRestore } from "../../lib/listRestore";
import { PurchaseList } from "./PurchaseList";
import { SaleExpenseSummary } from "./SaleExpenseSummary";
import { effectivePurchaseStatus, type Purchase } from "../../types";

// The editor is inline so purchases with many lines can be reviewed comfortably.
export function PurchasesScreen() {
  const { activeStore, state } = useStore();
  const [editing, setEditing] = useState<Purchase | null>(null);
  const openedFromQuery = useRef<string | null>(null);
  // #233: return from a purchase review to the same scroll position.
  const { restoreScroll } = useListRestore("purchases", {});
  useEffect(() => {
    restoreScroll();
  }, [restoreScroll]);

  useEffect(() => {
    const purchaseId = new URLSearchParams(window.location.search).get("abrir");
    if (!purchaseId || openedFromQuery.current === purchaseId || !activeStore) return;
    const purchase = state.purchases.find((item) => item.id === purchaseId && item.storeId === activeStore.id);
    if (!purchase) return;
    openedFromQuery.current = purchaseId;
    setEditing(purchase);
  }, [activeStore, state.purchases]);

  if (!activeStore) return null;

  if (editing) {
    const closePurchase = () => {
      setEditing(null);
      if (new URLSearchParams(window.location.search).has("abrir")) navigate("/productos/compras", {}, true);
    };
    return (
      <Screen>
        <ScreenHeader
          title={effectivePurchaseStatus(editing) === "received" ? "Compra recibida" : editing.status === undefined ? "Compra" : "Editar compra"}
          subtitle="Revisa, vincula la mercancía y recibe el inventario"
          action={
            <Button size="sm" variant="secondary" onClick={closePurchase}>
              ← Compras
            </Button>
          }
        />
        <PurchaseForm purchase={editing} onDone={closePurchase} />
      </Screen>
    );
  }

  return (
    <Screen>
      <ScreenHeader
        title="Compras"
        subtitle="Mercancía adquirida y entradas de inventario"
        action={
          <Button size="sm" onClick={() => setEditing(newPurchase(activeStore.id))}>
            + Nueva compra
          </Button>
        }
      />
      <div className="space-y-3">
        {/* #184 (corte ejecutable): visibilidad de gastos de venta del periodo. */}
        <SaleExpenseSummary />
        <PurchaseList onBack={() => navigate("/productos")} onOpen={setEditing} />
      </div>
    </Screen>
  );
}
