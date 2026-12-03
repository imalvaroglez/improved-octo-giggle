import { useState } from "react";
import { Button, EmptyState, Screen, ScreenHeader } from "../../design-system";
import { useStore } from "../../app/StoreProvider";
import { navigate } from "../../lib/router";
import { setReturnOrigin, takeReturnOrigin } from "../../lib/returnOrigin";
import { OrderCard } from "./OrderCard";
import { orderReference } from "../../lib/orders";

// #668 — the consultation view: touching an Inicio card OPENS the exact
// order without editing anything. Reading never writes: this screen renders
// the same card Pedidos uses and offers an EXPLICIT «Editar pedido» that
// reuses the existing editor, with the consultation recorded as the way back
// (so the round trip Inicio → consulta → editor returns whence it came).
export function OrderViewScreen({ orderId }: { orderId: string }) {
  const { state, activeStore } = useStore();
  const [returnPath] = useState(() => takeReturnOrigin(orderId));
  if (!activeStore) return null;
  const order = state.orders.find((item) => item.id === orderId && item.storeId === activeStore.id);

  if (!order) {
    return (
      <Screen>
        <EmptyState title="Pedido no encontrado" subtitle="Puede que ya no exista o pertenezca a otra tienda." />
        <Button full onClick={() => navigate("/")}>Volver a Inicio</Button>
      </Screen>
    );
  }

  function editOrder() {
    // The editor's back returns to THIS consultation, not the orders list.
    setReturnOrigin(orderId, returnPath ?? `/pedidos/${orderId}/ver`);
    navigate(`/pedidos/${orderId}`);
  }

  return (
    <Screen>
      <ScreenHeader
        title={`Pedido ${orderReference(order.id)}`}
        subtitle="Consulta — tocar para revisar, sin editar"
        action={(
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" onClick={() => navigate(returnPath ?? "/")}>
              {returnPath === "/productos/cierre" ? "← Cierre mensual" : "← Inicio"}
            </Button>
            <Button onClick={editOrder}>Editar pedido</Button>
          </div>
        )}
      />
      {/* Same card, same rules, same sheets as Pedidos: no duplicated form
          logic (the issue forbids re-implementing the editor). */}
      <div className="mx-auto max-w-5xl">
        <OrderCard order={order} onEdit={editOrder} />
      </div>
    </Screen>
  );
}
