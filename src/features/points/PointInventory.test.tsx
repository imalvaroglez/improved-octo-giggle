// @vitest-environment jsdom
// #597 — PointInventory: the consolidated per-variant inventory with
// contextual selection. Drives the acceptance scenes of the issue: 2+3
// consolidation, selection surviving the search, per-price split, partial
// header checkbox, active-corte-only Vendidas with its link, and the
// concurrent-availability guard. The parent (integration stage) owns the
// callables; here they are spies.
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { PointInventory } from "./PointInventory";
import type { PointEntry, PointOperation } from "../../types";

const BASE = {
  storeId: "store_olivia",
  pointId: "point_vitrina",
  productId: "p_cartera",
  productName: "Cartera de piel",
  markedPriceCents: 21500,
  createdAt: "2026-11-03T10:00:00.000Z",
  updatedAt: "2026-11-03T10:00:00.000Z",
};

function entryOf(id: string, over: Partial<PointEntry> = {}): PointEntry {
  return {
    id,
    entryDate: "2026-11-03",
    quantity: 2,
    consumedQty: 0,
    ...BASE,
    ...over,
  } as PointEntry;
}

function corteOf(
  id: string,
  lines: Array<{ productId: string; variantId?: string; markedPriceCents: number; soldQty: number }>,
  over: Partial<PointOperation> = {}
): PointOperation {
  return {
    id,
    kind: "corte",
    storeId: "store_olivia",
    pointId: "point_vitrina",
    confirmedBy: "u1",
    confirmedAt: "2026-11-20T12:00:00.000Z",
    lines,
    status: "pendiente_de_cobro",
    ...over,
  } as PointOperation;
}

type MountProps = {
  entries?: PointEntry[];
  operations?: PointOperation[];
  clearSignal?: number;
  busy?: boolean;
};

function mountInventory({ entries = [], operations = [], clearSignal, busy }: MountProps = {}) {
  const onRegisterCut = vi.fn();
  const onWithdraw = vi.fn();
  const onViewCut = vi.fn();
  const utils = render(
    <PointInventory
      entries={entries}
      operations={operations}
      onRegisterCut={onRegisterCut}
      onWithdraw={onWithdraw}
      onViewCut={onViewCut}
      {...(clearSignal !== undefined ? { clearSignal } : {})}
      {...(busy !== undefined ? { busy } : {})}
    />
  );
  return { utils, onRegisterCut, onWithdraw, onViewCut };
}

const selectRow = (label: string) => screen.getByLabelText(`Seleccionar ${label}`) as HTMLInputElement;
const rowQty = (label: string) => screen.getAllByLabelText(`Piezas de ${label}`)[0] as HTMLInputElement;
const priceQty = (label: string, money: string) =>
  screen.getAllByLabelText(`Piezas de ${label} a ${money}`)[0] as HTMLInputElement;

describe("PointInventory · inventario consolidado (#597)", () => {
  it("consolida dos entregas del mismo producto y variante en una fila con disponibilidad absoluta", () => {
    mountInventory({
      entries: [
        entryOf("e1", { quantity: 2, entryDate: "2026-11-03" }),
        entryOf("e2", { quantity: 3, entryDate: "2026-11-24" }),
      ],
    });
    // ONE consolidated row on the desktop table (header + single data row).
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(2);
    expect(within(rows[1]).getByText("5")).toBeTruthy();
    // Compact date range of both lots, not two separate entries.
    expect(screen.getAllByText("3–24 nov").length).toBeGreaterThan(0);
  });

  it("la búsqueda esconde filas pero conserva la selección oculta (y su cantidad)", () => {
    const entries = [
      entryOf("e1", { variantId: "v-cafe", variantColor: "Café", quantity: 2 }),
      entryOf("e2", { productId: "p_bolsa", productName: "Bolsa de mano", variantId: "v-negro", variantColor: "Negro", quantity: 4, markedPriceCents: 32000 }),
    ];
    const { onRegisterCut } = mountInventory({ entries });
    const cafe = "Cartera de piel · Café";
    fireEvent.click(selectRow(cafe));
    expect(rowQty(cafe).value).toBe("1");
    fireEvent.change(screen.getByLabelText("Buscar en el punto"), { target: { value: "bolsa" } });
    // Hidden by the search: the row is gone, the selection is not.
    expect(screen.queryByLabelText(`Seleccionar ${cafe}`)).toBeNull();
    expect(screen.getByText("1 producto · 1 pieza")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Buscar en el punto"), { target: { value: "" } });
    expect(selectRow(cafe).checked).toBe(true);
    expect(rowQty(cafe).value).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect(onRegisterCut).toHaveBeenCalledTimes(1);
    expect(onRegisterCut.mock.calls[0][0]).toMatchObject({ products: 1, units: 1, unpricedUnits: 0 });
  });

  it("reparto por precio: cantidades por precio, FIFO al precio elegido y bruto exacto", () => {
    const entries = [
      entryOf("e1", { quantity: 2, markedPriceCents: 21500 }),
      entryOf("e2", { quantity: 3, markedPriceCents: 22000 }),
    ];
    const { onRegisterCut } = mountInventory({ entries });
    const label = "Cartera de piel";
    fireEvent.click(selectRow(label));
    // Before the split the gross is explicitly pending, and the corte waits.
    expect(screen.getByText("Precio por asignar")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();
    fireEvent.change(rowQty(label), { target: { value: "2" } });
    fireEvent.change(priceQty(label, "$215"), { target: { value: "1" } });
    fireEvent.change(priceQty(label, "$220"), { target: { value: "1" } });
    expect(screen.getByText("$435.00")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect(onRegisterCut).toHaveBeenCalledTimes(1);
    expect(onRegisterCut.mock.calls[0][0]).toMatchObject({
      products: 1,
      units: 2,
      grossCents: 43500,
      unpricedUnits: 0,
    });
    expect(onRegisterCut.mock.calls[0][0].lines).toEqual([
      { productId: "p_cartera", markedPriceCents: 21500, quantity: 1 },
      { productId: "p_cartera", markedPriceCents: 22000, quantity: 1 },
    ]);
  });

  it("casilla de cabecera: parcial indeterminada, completa y vacía en tres clics", () => {
    const entries = [
      entryOf("e1", { variantId: "v-cafe", variantColor: "Café", quantity: 2 }),
      entryOf("e2", { variantId: "v-negro", variantColor: "Negro", quantity: 2 }),
      entryOf("e3", { productId: "p_bolsa", productName: "Bolsa de mano", quantity: 2, markedPriceCents: 32000 }),
    ];
    mountInventory({ entries });
    const header = screen.getByLabelText("Seleccionar todas las filas visibles") as HTMLInputElement;
    const mobileHeader = screen.getByRole("checkbox", { name: "Seleccionar filas visibles" }) as HTMLInputElement;
    fireEvent.click(selectRow("Cartera de piel · Café"));
    expect(header.checked).toBe(false);
    expect(header.indeterminate).toBe(true);
    expect(mobileHeader.indeterminate).toBe(true);
    expect(screen.getByText("1 producto · 1 pieza")).toBeTruthy();
    fireEvent.click(mobileHeader);
    expect(mobileHeader.checked).toBe(true);
    expect(header.checked).toBe(true);
    expect(header.indeterminate).toBe(false);
    expect(screen.getByText("3 productos · 3 piezas")).toBeTruthy();
    expect(selectRow("Bolsa de mano").checked).toBe(true);
    fireEvent.click(header);
    expect(header.checked).toBe(false);
    expect(header.indeterminate).toBe(false);
    expect(screen.queryByRole("button", { name: "Registrar corte" })).toBeNull();
  });

  it("quitar la selección visible descarta también las bajas que se estaban capturando", () => {
    const { onRegisterCut } = mountInventory({ entries: [entryOf("e1", { quantity: 5 })] });
    fireEvent.click(selectRow("Cartera de piel"));
    fireEvent.click(screen.getAllByRole("button", { name: "Detalles" })[0]);
    fireEvent.change(screen.getAllByLabelText("Piezas de baja")[0], { target: { value: "2" } });
    fireEvent.change(screen.getAllByLabelText("Motivo de la baja")[0], { target: { value: "Daño" } });

    const header = screen.getByLabelText("Seleccionar todas las filas visibles");
    fireEvent.click(header);
    fireEvent.click(header);
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));

    expect(onRegisterCut).toHaveBeenCalledOnce();
    expect(onRegisterCut.mock.calls[0][0].writeOffs).toBeUndefined();
  });

  it("con una baja capturada el retiro al almacén no se ofrece; el corte sí", () => {
    const { onWithdraw } = mountInventory({ entries: [entryOf("e1", { quantity: 5 })] });
    fireEvent.click(selectRow("Cartera de piel"));
    expect(screen.getByRole("button", { name: "Retirar al almacén" })).toBeEnabled();
    fireEvent.click(screen.getAllByRole("button", { name: "Detalles" })[0]);
    fireEvent.change(screen.getAllByLabelText("Piezas de baja")[0], { target: { value: "1" } });
    fireEvent.change(screen.getAllByLabelText("Motivo de la baja")[0], { target: { value: "Daño en mostrador" } });

    // La baja viaja con el corte, nunca con un retiro de piezas al almacén.
    expect(screen.getByRole("button", { name: "Retirar al almacén" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect(onWithdraw).not.toHaveBeenCalled();
  });

  it("una fila seleccionada que pierde sus piezas por otra sesión sale de la selección con aviso, sin tirar a las demás", async () => {
    const aretes = entryOf("e2", { productId: "p_arete", productName: "Aretes de aro", markedPriceCents: 12000, quantity: 3 });
    const { utils } = mountInventory({ entries: [entryOf("e1", { quantity: 2 }), aretes] });
    fireEvent.click(selectRow("Cartera de piel"));
    fireEvent.click(selectRow("Aretes de aro"));
    expect(screen.getByText("2 productos · 2 piezas")).toBeInTheDocument();
    const props = { operations: [], onRegisterCut: vi.fn(), onWithdraw: vi.fn(), onViewCut: vi.fn() };

    // Otra sesión vende las dos carteras: la fila se queda sin piezas.
    utils.rerender(<PointInventory entries={[entryOf("e1", { quantity: 2, consumedQty: 2 }), aretes]} {...props} />);
    expect(await screen.findByRole("status")).toHaveTextContent("Cartera de piel ya no tiene piezas en el punto y salió de la selección.");
    expect(screen.getByText("1 producto · 1 pieza")).toBeInTheDocument();

    // Otra sesión retira los aretes del punto: la fila desaparece por completo.
    utils.rerender(<PointInventory entries={[entryOf("e1", { quantity: 2, consumedQty: 2 })]} {...props} />);
    expect(await screen.findByText("Aretes de aro ya no tiene piezas en el punto y salió de la selección.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Registrar corte" })).toBeNull();
    expect(props.onRegisterCut).not.toHaveBeenCalled();
  });

  it("Vendidas: sólo cortes activos, con vínculo al corte que la vendió; sin archivados", () => {
    const entries = [entryOf("e1", { variantId: "v-cafe", variantColor: "Café", quantity: 5, consumedQty: 5 })];
    const operations = [
      corteOf("c_anulado", [{ productId: "p_cartera", variantId: "v-cafe", markedPriceCents: 21500, soldQty: 3 }], {
        status: "anulado",
        confirmedAt: "2026-11-18T10:00:00.000Z",
      }),
      corteOf("c_activo", [{ productId: "p_cartera", variantId: "v-cafe", markedPriceCents: 21500, soldQty: 2 }], {
        confirmedAt: "2026-11-19T10:00:00.000Z",
      }),
    ];
    const { onViewCut } = mountInventory({ entries, operations });
    const cafe = "Cartera de piel · Café";
    // Default view is En existencia: the sold-out variant stays out of it.
    expect(screen.queryByLabelText(`Seleccionar ${cafe}`)).toBeNull();
    fireEvent.change(screen.getByLabelText("Ver"), { target: { value: "vendidas" } });
    // 2 vendidas (the annulled 3 never count), navigating to the active corte.
    const vendidas = screen.getAllByRole("button", { name: "2 vendidas" })[0];
    expect(vendidas).toBeTruthy();
    fireEvent.click(vendidas);
    expect(onViewCut).toHaveBeenCalledWith("c_activo");
  });

  it("disponibilidad concurrente insuficiente: problema explícito y acciones bloqueadas", () => {
    const entries = [entryOf("e1", { quantity: 5 })];
    const first = mountInventory({ entries });
    fireEvent.click(selectRow("Cartera de piel"));
    fireEvent.change(rowQty("Cartera de piel"), { target: { value: "3" } });
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeEnabled();
    // Another operator cuts 3 pieces while this capture is open.
    first.utils.rerender(
      <PointInventory
        entries={[entryOf("e1", { quantity: 5, consumedQty: 3 })]}
        operations={[]}
        onRegisterCut={first.onRegisterCut}
        onWithdraw={first.onWithdraw}
        onViewCut={first.onViewCut}
      />
    );
    expect(screen.getByText(/sólo hay 2 disponibles/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retirar al almacén" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect(first.onRegisterCut).not.toHaveBeenCalled();
  });

  it("clearSignal: el padre confirma el éxito y la selección se limpia", () => {
    const entries = [entryOf("e1", { quantity: 5 })];
    const { utils, onWithdraw } = mountInventory({ entries });
    fireEvent.click(selectRow("Cartera de piel"));
    fireEvent.click(screen.getByRole("button", { name: "Retirar al almacén" }));
    expect(onWithdraw).toHaveBeenCalledTimes(1);
    expect(onWithdraw.mock.calls[0][0].dimensions).toEqual([{ productId: "p_cartera", quantity: 1 }]);
    // Parent awaits the callable, then bumps the signal on SUCCESS only.
    utils.rerender(
      <PointInventory
        entries={entries}
        operations={[]}
        onRegisterCut={vi.fn()}
        onWithdraw={onWithdraw}
        onViewCut={vi.fn()}
        clearSignal={1}
      />
    );
    expect(screen.queryByRole("button", { name: "Registrar corte" })).toBeNull();
    expect(selectRow("Cartera de piel").checked).toBe(false);
  });

  it("los decimales quedan a la vista y bloquean la operación y arrancan en 1", () => {
    const entries = [entryOf("e1", { quantity: 5 })];
    mountInventory({ entries });
    fireEvent.click(selectRow("Cartera de piel"));
    const qty = rowQty("Cartera de piel");
    expect(qty.value).toBe("1");
    fireEvent.change(qty, { target: { value: "2.7" } });
    expect(qty.value).toBe("2.7");
    expect(qty.getAttribute("inputmode")).toBe("numeric");
    // #597 «validar enteros»: the capture is never floored in silence.
    expect(screen.getByRole("alert")).toHaveTextContent("Cartera de piel: escribe una cantidad entera (dice «2.7»).");
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retirar al almacén" })).toBeDisabled();
    fireEvent.change(qty, { target: { value: "2" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeEnabled();
  });

  it("una baja que choca con la venta de su propia fila explica el conflicto", () => {
    mountInventory({ entries: [entryOf("e1", { quantity: 1 })] });
    fireEvent.click(selectRow("Cartera de piel")); // la venta arranca en 1
    fireEvent.click(screen.getAllByRole("button", { name: "Detalles" })[0]);
    fireEvent.change(screen.getAllByLabelText("Piezas de baja")[0], { target: { value: "1" } });
    fireEvent.change(screen.getAllByLabelText("Motivo de la baja")[0], { target: { value: "Daño" } });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "La venta y la baja de Cartera de piel suman 2 piezas y sólo hay 1 disponible."
    );
    // Mientras las dos capturas chozan, el corte no se puede registrar.
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retirar al almacén" })).toBeDisabled();
    fireEvent.change(rowQty("Cartera de piel"), { target: { value: "0" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeEnabled();
  });
});
