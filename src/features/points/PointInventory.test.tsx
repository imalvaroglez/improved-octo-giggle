// @vitest-environment jsdom
// #597 — PointInventory: the consolidated per-variant inventory with
// contextual selection. Drives the acceptance scenes of the issue: 2+3
// consolidation, selection surviving the search, per-price split, partial
// header checkbox, active-corte-only Vendidas with its link, and the
// concurrent-availability guard. The parent (integration stage) owns the
// callables; here they are spies.
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, within, waitFor } from "@testing-library/react";
import { PendingAttemptNotice, PointInventory } from "./PointInventory";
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

  it("el precio de una fila con precios coexistentes muestra el rango completo, del más bajo al más alto", () => {
    mountInventory({
      entries: [
        entryOf("e1", { quantity: 1, markedPriceCents: 21500 }),
        entryOf("e2", { quantity: 3, markedPriceCents: 22000 }),
      ],
    });
    // Escritorio: la columna «Precio de venta» de la fila. Móvil: el renglón bajo esa etiqueta.
    const desktop = within(screen.getAllByRole("row")[1]).getAllByRole("cell")[4];
    const mobile = screen.getAllByText("Precio de venta").filter((node) => node.tagName === "P")[0].nextElementSibling!;
    for (const cell of [desktop, mobile]) {
      expect(cell.textContent?.replace(/\s+/g, " ").trim()).toBe("$215.00 – $220.00");
    }
  });

  it("una pieza sin precio bloquea el corte y se puede excluir desmarcando su fila", () => {
    mountInventory({ entries: [entryOf("e-sample", { productName: "Muestra", quantity: 1, markedPriceCents: 0 })] });
    const row = selectRow("Muestra");
    fireEvent.click(row);
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retirar al almacén" })).toBeEnabled();
    fireEvent.click(row);
    expect(screen.queryByText(/no tiene precio de venta/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Registrar corte" })).toBeNull();
  });

  it("identifica la variedad y piezas sin precio cuando se reparte solo una parte", () => {
    const label = "Muestra · Azul";
    mountInventory({ entries: [
      entryOf("e-free", { productId: "p_muestra", productName: "Muestra", variantId: "azul", variantColor: "Azul", quantity: 1, markedPriceCents: 0 }),
      entryOf("e-priced", { productId: "p_muestra", productName: "Muestra", variantId: "azul", variantColor: "Azul", quantity: 1, markedPriceCents: 10000 }),
    ] });

    fireEvent.click(selectRow(label));
    fireEvent.change(rowQty(label), { target: { value: "2" } });
    fireEvent.change(priceQty(label, "$100"), { target: { value: "1" } });

    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();
    expect(screen.getByText("Muestra · Azul: 1 pieza sin precio de venta. Reduce Piezas a 1 para incluir solo piezas con precio válido.")).toBeInTheDocument();
    expect(rowQty(label)).toHaveValue("2");
    expect(priceQty(label, "$100")).toHaveValue("1");
    const contextBar = screen.getByRole("button", { name: "Registrar corte" }).closest(".relative");
    expect(contextBar).toHaveClass("relative", "z-0");
    expect(contextBar).not.toHaveClass("sticky");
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

  it("conserva el precio único elegido y exige reasignación cuando ese lote se agota", async () => {
    const { utils, onRegisterCut, onWithdraw, onViewCut } = mountInventory({
      entries: [entryOf("e-unico", { quantity: 2, markedPriceCents: 21500 })],
    });
    const label = "Cartera de piel";
    fireEvent.click(selectRow(label));
    fireEvent.change(rowQty(label), { target: { value: "2" } });

    // Another movement consumes the $215 lot while a new $220 lot arrives.
    utils.rerender(
      <PointInventory
        entries={[
          entryOf("e-unico", { quantity: 2, consumedQty: 2, markedPriceCents: 21500 }),
          entryOf("e-nuevo", { quantity: 3, markedPriceCents: 22000 }),
        ]}
        operations={[]}
        onRegisterCut={onRegisterCut}
        onWithdraw={onWithdraw}
        onViewCut={onViewCut}
      />
    );

    const oldPrice = (await screen.findAllByLabelText("Piezas de Cartera de piel a $215"))[0] as HTMLInputElement;
    expect(oldPrice.value).toBe("2");
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();
    fireEvent.click(screen.getAllByRole("button", { name: "Quitar de la selección las piezas de Cartera de piel a $215" })[0]!);
    fireEvent.change(screen.getAllByLabelText("Piezas de Cartera de piel a $220")[0]!, { target: { value: "2" } });
    expect(screen.getByText(/Antes \$430\.00 · Ahora \$440\.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect(onRegisterCut.mock.calls[0][0].lines).toEqual([
      { productId: "p_cartera", markedPriceCents: 22000, quantity: 2 },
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
    // The link hands over the VARIETY it names (and the corte that keeps the
    // focus): the parent marks every cut that sold it (#597).
    expect(onViewCut).toHaveBeenCalledWith({ corteId: "c_activo", productId: "p_cartera", variantId: "v-cafe", label: cafe });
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

  it("si un precio capturado se agota, la captura no se re-precia: se avisa, se bloquea y la operadora decide", () => {
    const precioAgotado = entryOf("e1", { quantity: 1, markedPriceCents: 21500 });
    const resto = entryOf("e2", { quantity: 3, markedPriceCents: 22000 });
    const first = mountInventory({ entries: [precioAgotado, resto] });
    const label = "Cartera de piel";
    fireEvent.click(selectRow(label));
    fireEvent.change(rowQty(label), { target: { value: "2" } });
    fireEvent.change(priceQty(label, "$215"), { target: { value: "1" } });
    fireEvent.change(priceQty(label, "$220"), { target: { value: "1" } });
    expect(screen.getByText("$435.00")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeEnabled();
    // La operadora cierra los detalles antes de que cambie el inventario.
    while (screen.queryAllByRole("button", { name: "Ocultar detalles" }).length > 0) {
      fireEvent.click(screen.getAllByRole("button", { name: "Ocultar detalles" })[0]);
    }
    expect(screen.queryByLabelText(`Piezas de ${label} a $215`)).toBeNull();

    // Otra sesión se lleva la única pieza a $215: la fila queda sólo con $220.
    first.utils.rerender(
      <PointInventory
        entries={[entryOf("e1", { quantity: 1, consumedQty: 1, markedPriceCents: 21500 }), resto]}
        operations={[]}
        onRegisterCut={first.onRegisterCut}
        onWithdraw={first.onWithdraw}
        onViewCut={first.onViewCut}
      />
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Cartera de piel: seleccionaste 1 pieza a $215 y ya no queda ninguna a este precio."
    );
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retirar al almacén" })).toBeDisabled();
    // El importe sigue siendo el capturado: nunca $440 por decisión de nadie.
    expect(screen.getByText("$435.00")).toBeTruthy();
    expect(screen.queryByText("$440.00")).toBeNull();
    // El precio agotado vuelve a estar a la vista (solo), con su cantidad.
    expect(priceQty(label, "$215")).toHaveValue("1");
    expect(priceQty(label, "$215").closest("label")).toHaveTextContent("Ya no quedan piezas a este precio");

    // Un toque lo quita de la captura: la pieza queda sin precio, esperando su decisión.
    fireEvent.click(screen.getAllByRole("button", { name: "Quitar de la selección las piezas de Cartera de piel a $215" })[0]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText(`Piezas de ${label} a $215`)).toBeNull();
    expect(screen.getByText("Precio por asignar")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();

    // Ella decide: las dos a $220. Recién entonces se puede registrar.
    fireEvent.change(priceQty(label, "$220"), { target: { value: "2" } });
    expect(screen.getByText("$440.00")).toBeTruthy();
    expect(screen.getByText("Antes $435.00 · Ahora $440.00 · Diferencia +$5.00")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect(first.onRegisterCut).toHaveBeenCalledTimes(1);
    expect(first.onRegisterCut.mock.calls[0][0]).toMatchObject({ grossCents: 44000, comparisonGrossCents: 43500, unpricedUnits: 0, problems: [] });
    expect(first.onRegisterCut.mock.calls[0][0].lines).toEqual([{ productId: "p_cartera", markedPriceCents: 22000, quantity: 2 }]);
    // Nunca viajó una venta re-preciada a $440 sin que ella lo decidiera.
    expect(first.onWithdraw).not.toHaveBeenCalled();
  });

  it("compara el total antes y después cuando baja parcialmente una captura por precio", () => {
    const oldPrice = entryOf("partial-215", { quantity: 2, markedPriceCents: 21500 });
    const newPrice = entryOf("partial-220", { quantity: 3, markedPriceCents: 22000 });
    const first = mountInventory({ entries: [oldPrice, newPrice] });
    const label = "Cartera de piel";
    fireEvent.click(selectRow(label));
    fireEvent.change(rowQty(label), { target: { value: "3" } });
    fireEvent.change(priceQty(label, "$215"), { target: { value: "2" } });
    fireEvent.change(priceQty(label, "$220"), { target: { value: "1" } });
    expect(screen.getByText("$650.00")).toBeTruthy();

    // Otra sesión consume una de dos piezas a $215; ese precio sigue vigente,
    // por lo que el aviso debe conservar el comparativo aunque no se agote del todo.
    first.utils.rerender(
      <PointInventory
        entries={[entryOf("partial-215", { quantity: 2, consumedQty: 1, markedPriceCents: 21500 }), newPrice]}
        operations={[]}
        onRegisterCut={first.onRegisterCut}
        onWithdraw={first.onWithdraw}
        onViewCut={first.onViewCut}
      />
    );
    expect(screen.getByRole("alert")).toHaveTextContent("a $215 sólo hay 1 pieza");
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeDisabled();
    fireEvent.change(priceQty(label, "$215"), { target: { value: "1" } });
    fireEvent.change(priceQty(label, "$220"), { target: { value: "2" } });
    expect(screen.getByText("Antes $650.00 · Ahora $655.00 · Diferencia +$5.00")).toBeTruthy();
  });

  it("un precio capturado que se agotó también se corrige escribiendo 0 en su cantidad", () => {
    const precioAgotado = entryOf("e1", { quantity: 1, markedPriceCents: 21500 });
    const resto = entryOf("e2", { quantity: 3, markedPriceCents: 22000 });
    const first = mountInventory({ entries: [precioAgotado, resto] });
    const label = "Cartera de piel";
    fireEvent.click(selectRow(label));
    fireEvent.change(rowQty(label), { target: { value: "2" } });
    fireEvent.change(priceQty(label, "$215"), { target: { value: "1" } });
    fireEvent.change(priceQty(label, "$220"), { target: { value: "1" } });
    first.utils.rerender(
      <PointInventory
        entries={[entryOf("e1", { quantity: 1, consumedQty: 1, markedPriceCents: 21500 }), resto]}
        operations={[]}
        onRegisterCut={first.onRegisterCut}
        onWithdraw={first.onWithdraw}
        onViewCut={first.onViewCut}
      />
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    // Corregir en el mismo campo: la pieza a $215 sale de la captura.
    fireEvent.change(priceQty(label, "$215"), { target: { value: "0" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Precio por asignar")).toBeTruthy();
    fireEvent.change(priceQty(label, "$220"), { target: { value: "2" } });
    expect(screen.getByRole("button", { name: "Registrar corte" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Registrar corte" }));
    expect(first.onRegisterCut.mock.calls[0][0]).toMatchObject({ grossCents: 44000, problems: [] });
  });

  it("cuando la última fila seleccionada pierde sus piezas, el padre sabe que la selección se fue sola (no descartada)", async () => {
    const onSelectionLost = vi.fn();
    const onSelectionCleared = vi.fn();
    const props = { operations: [], onRegisterCut: vi.fn(), onWithdraw: vi.fn(), onViewCut: vi.fn(), onSelectionLost, onSelectionCleared };
    const aretes = entryOf("e2", { productId: "p_arete", productName: "Aretes de aro", markedPriceCents: 12000, quantity: 3 });
    const view = render(<PointInventory entries={[entryOf("e1", { quantity: 2 }), aretes]} {...props} />);
    fireEvent.click(selectRow("Cartera de piel"));

    // Se va la única fila marcada: es una pérdida, no un «Limpiar» de la operadora.
    view.rerender(<PointInventory entries={[entryOf("e1", { quantity: 2, consumedQty: 2 }), aretes]} {...props} />);
    expect(await screen.findByRole("status")).toHaveTextContent("Cartera de piel ya no tiene piezas en el punto y salió de la selección.");
    expect(onSelectionLost).toHaveBeenCalledTimes(1);
    expect(onSelectionCleared).not.toHaveBeenCalled();

    // Un descarte de la operadora sigue siendo un descarte: retira su intento, no lo deja pendiente.
    fireEvent.click(selectRow("Aretes de aro"));
    fireEvent.click(selectRow("Aretes de aro"));
    expect(onSelectionCleared).toHaveBeenCalledTimes(1);
    expect(onSelectionLost).toHaveBeenCalledTimes(1);
  });

  it("el aviso del intento sin respuesta va dentro de la barra, junto a las acciones que bloquea; sin selección, ocupa su lugar", () => {
    const onReview = vi.fn();
    const entries = [entryOf("e1", { quantity: 5 }), entryOf("e2", { productId: "p_arete", productName: "Aretes de aro", markedPriceCents: 12000, quantity: 3 })];
    const props = { operations: [], onRegisterCut: vi.fn(), onWithdraw: vi.fn(), onViewCut: vi.fn() };
    const view = render(<PointInventory entries={entries} {...props} pendingAttempt={<PendingAttemptNotice what="corte" onReview={onReview} />} />);
    const selectionBarOf = (name: string) => screen.getByRole("button", { name }).closest("div.bg-surface");

    // Sin selección no hay barra de acciones: el aviso ocupa su lugar y se queda a la vista.
    expect(screen.getByRole("status")).toHaveTextContent("No llegó la respuesta del último corte.");
    expect(selectionBarOf("Revisar ese corte")).not.toBeNull();
    // Con selección, va en la MISMA barra que las acciones (a las que puede dejar bloqueadas).
    fireEvent.click(selectRow("Cartera de piel"));
    expect(selectionBarOf("Revisar ese corte")).toBe(selectionBarOf("Registrar corte"));
    fireEvent.click(screen.getByRole("button", { name: "Revisar ese corte" }));
    expect(onReview).toHaveBeenCalledTimes(1);

    // Sin intento pendiente no se reserva ese espacio.
    view.rerender(<PointInventory entries={entries} {...props} />);
    expect(screen.queryByText("No llegó la respuesta del último corte.")).toBeNull();
    fireEvent.click(selectRow("Cartera de piel")); // desmarca: sin selección ni intento, sin barra
    expect(document.querySelector(".sticky")).toBeNull();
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
  it("el aviso de la fila que salió se lee dentro de la barra mientras haya selección; sin selección, arriba", async () => {
    const aretes = entryOf("e2", { productId: "p_arete", productName: "Aretes de aro", markedPriceCents: 12000, quantity: 3 });
    const props = { operations: [], onRegisterCut: vi.fn(), onWithdraw: vi.fn(), onViewCut: vi.fn() };
    const view = render(<PointInventory entries={[entryOf("e1", { quantity: 2 }), aretes]} {...props} />);
    fireEvent.click(selectRow("Cartera de piel"));
    fireEvent.click(selectRow("Aretes de aro"));

    // Una fila se va y la otra sigue: el aviso va en la MISMA barra que la acción que la operadora puede registrar.
    view.rerender(<PointInventory entries={[entryOf("e1", { quantity: 2, consumedQty: 2 }), aretes]} {...props} />);
    expect((await screen.findByRole("status")).closest("div.bg-surface")).toBe(screen.getByRole("button", { name: "Registrar corte" }).closest("div.bg-surface"));

    // Se van todas: sin barra, el aviso queda arriba del inventario, donde empieza la lectura.
    view.rerender(<PointInventory entries={[entryOf("e1", { quantity: 2, consumedQty: 2 })]} {...props} />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Registrar corte" })).toBeNull());
    const ultimo = screen.getByRole("status");
    expect(ultimo).toHaveTextContent("Aretes de aro ya no tiene piezas en el punto y salió de la selección.");
    expect(ultimo.closest("div.bg-surface")).toBeNull();
  });

  it("al aparecer un precio agotado, su campo se trae a la vista UNA vez si quedó tapado por la barra", async () => {
    // jsdom no tiene layout: se simula dónde cae el campo respecto de la barra pegajosa.
    const proto = HTMLElement.prototype as unknown as {
      getClientRects: () => { length: number };
      getBoundingClientRect: (this: HTMLElement) => DOMRect;
    };
    const originals = { rects: proto.getClientRects, box: proto.getBoundingClientRect };
    let field = { top: 820, bottom: 900 }; // debajo de la barra
    proto.getClientRects = () => [{}]; // algo con longitud = "está en pantalla"
    proto.getBoundingClientRect = function (this: HTMLElement) {
      const { top, bottom } = this.classList.contains("sticky") ? { top: 500, bottom: 700 } : field;
      return { top, bottom, x: 0, y: top, left: 0, right: 0, width: 0, height: bottom - top, toJSON: () => ({}) } as DOMRect;
    };
    const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    try {
      const props = { operations: [], onRegisterCut: vi.fn(), onWithdraw: vi.fn(), onViewCut: vi.fn() };
      const antes = [entryOf("e1", { quantity: 1, markedPriceCents: 21500 }), entryOf("e2", { quantity: 3, markedPriceCents: 22000 })];
      const despues = [entryOf("e1", { quantity: 1, consumedQty: 1, markedPriceCents: 21500 }), antes[1]];
      const captura = () => {
        const view = render(<PointInventory entries={antes} {...props} />);
        const label = "Cartera de piel";
        fireEvent.click(selectRow(label));
        fireEvent.change(rowQty(label), { target: { value: "2" } });
        fireEvent.change(priceQty(label, "$215"), { target: { value: "1" } });
        fireEvent.change(priceQty(label, "$220"), { target: { value: "1" } });
        return view;
      };
      const view = captura();
      // La captura se completó sin pausas: para cuando el diseño se asienta el reparto ya está hecho y no hay nada que traer.
      await waitFor(() => expect(screen.queryByText(/reparte la cantidad entre los precios/)).toBeNull());
      expect(scroll).not.toHaveBeenCalled();

      // El precio se agota y la fila se abre sola: el campo cae debajo de la barra → se trae al centro, UNA vez
      // (y con él el reparto, que vuelve a hacer falta: queda 1 pieza sin precio).
      view.rerender(<PointInventory entries={despues} {...props} />);
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(2));
      // El aviso deja la barra en flujo normal y desplaza el campo al área visible.
      expect((scroll.mock.calls[1][0] as unknown as { top: number }).top).toBeGreaterThan(400);
      expect((scroll.mock.calls[1][0] as unknown as { top: number }).top).toBeLessThan(500);
      // No se repite en cada repintado: la operadora sigue dueña de su desplazamiento.
      fireEvent.change(priceQty("Cartera de piel", "$220"), { target: { value: "2" } });
      expect(scroll).toHaveBeenCalledTimes(2);
      view.unmount();

      // Si el campo ya quedó a la vista, no se mueve nada.
      field = { top: 120, bottom: 170 };
      captura().rerender(<PointInventory entries={despues} {...props} />);
      await screen.findByRole("alert");
      await waitFor(() => expect(document.querySelector("[data-ran-out-price]")).not.toBeNull());
      // El acercamiento ocurre en el cuadro siguiente al asentado del diseño: se espera antes de afirmar.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(scroll).toHaveBeenCalledTimes(2);
    } finally {
      proto.getClientRects = originals.rects;
      proto.getBoundingClientRect = originals.box;
      scroll.mockRestore();
    }
  });

  it("al pedir el reparto entre dos precios, la fila se abre sola y el renglón entero sube al espacio libre entre el encabezado y la barra (una vez por cantidad); el aviso nombra la variedad", async () => {
    // jsdom no tiene layout: se simula dónde cae el reparto respecto de la barra pegajosa.
    const proto = HTMLElement.prototype as unknown as {
      getClientRects: () => { length: number };
      getBoundingClientRect: (this: HTMLElement) => DOMRect;
    };
    const originals = { rects: proto.getClientRects, box: proto.getBoundingClientRect };
    let split = { top: 820, bottom: 960 }; // debajo de la barra
    proto.getClientRects = () => [{}];
    proto.getBoundingClientRect = function (this: HTMLElement) {
      const { top, bottom } = this.tagName === "HEADER"
        ? { top: 0, bottom: 66 }
        : this.classList.contains("sticky") ? { top: 500, bottom: 700 }
        : this.dataset.splitFields !== undefined || this.dataset.rowCard !== undefined ? split : { top: 100, bottom: 140 };
      return { top, bottom, x: 0, y: top, left: 0, right: 0, width: 0, height: bottom - top, toJSON: () => ({}) } as DOMRect;
    };
    const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    // El encabezado fijo del teléfono: lo que sube «a la vista» empieza debajo de él.
    const header = document.createElement("header");
    header.className = "sticky";
    document.body.appendChild(header);
    try {
      const props = { operations: [], onRegisterCut: vi.fn(), onWithdraw: vi.fn(), onViewCut: vi.fn() };
      const label = "Cartera de piel";
      render(<PointInventory entries={[entryOf("e1", { quantity: 1, markedPriceCents: 21500 }), entryOf("e2", { quantity: 3, markedPriceCents: 22000 })]} {...props} />);
      fireEvent.click(selectRow(label));

      // Al marcarla propone 1 pieza sin precio: el reparto ya está abierto y sube al espacio libre encima de la barra, UNA vez.
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
      // El aviso hace que la barra vuelva al flujo, dejando el reparto operable en el viewport.
      expect((scroll.mock.calls[0][0] as unknown as { top: number }).top).toBeGreaterThan(400);
      expect((scroll.mock.calls[0][0] as unknown as { top: number }).top).toBeLessThan(500);
      expect(screen.getByText("Cartera de piel: 1 pieza por asignar entre precios válidos para registrar el corte.")).toBeInTheDocument();

      // Al poner otra cantidad el aviso puede hacer crecer la barra: el reparto vuelve a subir, una vez por cantidad.
      fireEvent.change(rowQty(label), { target: { value: "2" } });
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(2));
      expect(screen.getByText("Cartera de piel: 2 piezas por asignar entre precios válidos para registrar el corte.")).toBeInTheDocument();

      // Con el reparto completo el aviso se va; al pedir más piezas, el reparto vuelve a bajar y se trae a la vista otra vez.
      fireEvent.change(priceQty(label, "$215"), { target: { value: "1" } });
      fireEvent.change(priceQty(label, "$220"), { target: { value: "1" } });
      expect(screen.queryByText(/reparte la cantidad entre los precios/)).toBeNull();
      split = { top: 830, bottom: 980 };
      fireEvent.change(rowQty(label), { target: { value: "3" } });
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(3));
      expect((scroll.mock.calls[2][0] as unknown as { top: number }).top).toBeGreaterThan(400);
      expect((scroll.mock.calls[2][0] as unknown as { top: number }).top).toBeLessThan(500);
      expect(screen.getByText("Cartera de piel: 1 pieza por asignar entre precios válidos para registrar el corte.")).toBeInTheDocument();
    } finally {
      header.remove();
      proto.getClientRects = originals.rects;
      proto.getBoundingClientRect = originals.box;
      scroll.mockRestore();
    }
  });

  it("«Piezas» selecciona lo propuesto al enfocarlo: lo que se teclea reemplaza el 1 (nunca 12)", () => {
    const props = { operations: [], onRegisterCut: vi.fn(), onWithdraw: vi.fn(), onViewCut: vi.fn() };
    render(<PointInventory entries={[entryOf("e1", { quantity: 5 })]} {...props} />);
    fireEvent.click(selectRow("Cartera de piel"));
    const field = rowQty("Cartera de piel");
    expect(field).toHaveValue("1");
    const select = vi.spyOn(field, "select");
    fireEvent.focus(field);
    expect(select).toHaveBeenCalledTimes(1);
    // El clic o toque que enfocó no vuelve a plegar la selección (preventDefault)…
    field.setSelectionRange(0, 1);
    expect(fireEvent.mouseUp(field)).toBe(false);
    // …y sólo ése: un segundo clic coloca el cursor como siempre, aunque el valor siga seleccionado.
    field.setSelectionRange(0, 1);
    expect(fireEvent.mouseUp(field)).toBe(true);
    // Con el contenido seleccionado el navegador reemplaza al teclear: el campo recibe «2».
    fireEvent.change(field, { target: { value: "2" } });
    expect(field).toHaveValue("2");
    expect(screen.getByText("1 producto · 2 piezas")).toBeInTheDocument();
  });

  it("si la selección se va entera por otra sesión y el foco quedaba en sus campos, va a la búsqueda (no al inicio del documento)", async () => {
    const props = { operations: [], onRegisterCut: vi.fn(), onWithdraw: vi.fn(), onViewCut: vi.fn(), onSelectionLost: vi.fn() };
    const view = render(<PointInventory entries={[entryOf("e1", { quantity: 2 })]} {...props} />);
    fireEvent.click(selectRow("Cartera de piel"));
    fireEvent.change(rowQty("Cartera de piel"), { target: { value: "1" } });
    rowQty("Cartera de piel").focus();
    expect(rowQty("Cartera de piel")).toHaveFocus();

    // Otra sesión se lleva las dos piezas: la fila sale de la selección y su campo con ella.
    view.rerender(<PointInventory entries={[entryOf("e1", { quantity: 2, consumedQty: 2 })]} {...props} />);
    await waitFor(() => expect(props.onSelectionLost).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByLabelText("Buscar en el punto")).toHaveFocus());
  });

  it("si el foco lo tenía la barra que se va con la selección, también vuelve a la búsqueda", async () => {
    const props = { operations: [], onRegisterCut: vi.fn(), onWithdraw: vi.fn(), onViewCut: vi.fn(), onSelectionLost: vi.fn() };
    const view = render(<PointInventory entries={[entryOf("e1", { quantity: 2 })]} {...props} />);
    fireEvent.click(selectRow("Cartera de piel"));
    screen.getByRole("button", { name: "Limpiar" }).focus();
    expect(screen.getByRole("button", { name: "Limpiar" })).toHaveFocus();
    view.rerender(<PointInventory entries={[entryOf("e1", { quantity: 2, consumedQty: 2 })]} {...props} />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Limpiar" })).toBeNull());
    await waitFor(() => expect(screen.getByLabelText("Buscar en el punto")).toHaveFocus());
  });
});
