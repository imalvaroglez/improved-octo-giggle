// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button } from "./Button";
import { Dialog } from "./Dialog";

// #539: a confirm that only answers once the dialog settles starts DISABLED.
// The browser skips a disabled control, so the trap must not count it as the
// last stop — with it counted, Tab from «Cancelar» was not intercepted and the
// focus escaped behind the overlay.
describe("Dialog · trampa de foco con controles deshabilitados (#539)", () => {
  function mountWithDisabledConfirm() {
    render(
      <>
        <button>Detrás del diálogo</button>
        <Dialog
          open
          title="¿Preparar este pedido?"
          onClose={() => {}}
          footer={
            <>
              <Button size="sm" variant="secondary">Cancelar</Button>
              <Button size="sm" disabled>Preparar pedido</Button>
            </>
          }
        >
          <p>Contenido</p>
        </Dialog>
      </>
    );
    return screen.getByRole("button", { name: "Cancelar" });
  }

  it("el foco inicial cae en el primer control utilizable (Cancelar)", () => {
    const cancelar = mountWithDisabledConfirm();
    expect(document.activeElement).toBe(cancelar);
  });

  it("Tab desde el último control utilizable se intercepta: el deshabilitado no cuenta como parada", () => {
    const cancelar = mountWithDisabledConfirm();
    const tab = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    window.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true); // da la vuelta: no hay a dónde ir
    expect(document.activeElement).toBe(cancelar);
  });
});

// #569: the warehouse stocking dialog works with two parallel columns on
// desktop (results + capture), so it needs a WIDER panel — every other
// dialog keeps its compact size.
describe("Dialog · variante de ancho (#569)", () => {
  it("wide ensancha el panel; sin wide el diálogo conserva su tamaño", () => {
    const { container, rerender } = render(
      <Dialog open onClose={() => {}} title="Normal">
        <p>Contenido</p>
      </Dialog>
    );
    const panel = () => container.querySelector('[role="dialog"]') as HTMLElement;
    expect(panel().className).toContain("max-w-sm");
    rerender(
      <Dialog open wide onClose={() => {}} title="Surtir del almacén">
        <p>Contenido</p>
      </Dialog>
    );
    expect(panel().className).toContain("max-w-3xl");
    expect(panel().className).not.toContain("max-w-sm");
  });
});

// #598: a capture longer than a phone screen must never hide its confirm. With
// `pinnedFooter` the panel is a column: the title and the actions stay, only
// the content scrolls. jsdom cannot measure layout, so this asserts the
// structure and the classes the pattern rests on.
describe("Dialog · acciones fijas al pie (#598)", () => {
  function mountPinned() {
    const { container } = render(
      <Dialog
        open
        onClose={() => {}}
        title="Registrar corte"
        pinnedFooter
        footer={
          <>
            <Button size="sm" variant="ghost">Volver a selección</Button>
            <Button size="sm">Confirmar corte</Button>
          </>
        }
      >
        <p>Una captura larga</p>
      </Dialog>
    );
    const panel = container.querySelector('[role="dialog"]') as HTMLElement;
    return { panel, confirm: screen.getByRole("button", { name: "Confirmar corte" }) };
  }

  it("pinnedFooter: el panel es una columna que no desplaza; sólo el contenido desplaza y el pie queda fuera de él", () => {
    const { panel, confirm } = mountPinned();
    expect(panel).toHaveClass("flex", "flex-col", "overflow-hidden", "max-h-[92vh]");
    expect(panel).not.toHaveClass("overflow-y-auto");
    const scrollers = [...panel.querySelectorAll(":scope > .overflow-y-auto")];
    expect(scrollers).toHaveLength(1);
    const body = scrollers[0];
    expect(body).toHaveTextContent("Una captura larga");
    expect(body).toHaveClass("min-h-0", "flex-1");
    expect(body).not.toContainElement(confirm);
    const footer = confirm.closest("[data-dialog-footer]") as HTMLElement | null;
    expect(footer).not.toBeNull();
    expect(footer!.parentElement).toBe(panel);
    expect(footer).toBe(panel.lastElementChild);
    expect(footer).toHaveClass("shrink-0", "border-t");
    expect(footer).not.toHaveClass("overflow-y-auto");
  });

  it("pinnedFooter: el título también queda fuera del desplazamiento", () => {
    const { panel } = mountPinned();
    const title = screen.getByRole("heading", { level: 2 });
    expect(title.parentElement).toBe(panel);
    expect(title).toHaveClass("shrink-0");
  });

  it("pinnedFooter: el foco inicial cae en el primer control y la trampa lo conserva dentro del panel", () => {
    const { panel } = mountPinned();
    const volver = screen.getByRole("button", { name: "Volver a selección" });
    const confirm = screen.getByRole("button", { name: "Confirmar corte" });
    // The first control lives in the pinned footer: it still receives the focus.
    expect(document.activeElement).toBe(volver);
    // From the last control, Tab is intercepted and goes back to the first:
    // the focus never escapes the panel. (jsdom does not move the focus on Tab
    // by itself, so the last control is focused directly.)
    confirm.focus();
    const wrap = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    window.dispatchEvent(wrap);
    expect(wrap.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(volver);
    expect(panel.contains(document.activeElement)).toBe(true);
  });

  it("pinnedNotice: el motivo se lee dentro de la zona fija, antes que las acciones", () => {
    const { container } = render(
      <Dialog
        open
        onClose={() => {}}
        title="Registrar corte"
        pinnedFooter
        pinnedNotice={<p role="alert">No se pudo registrar el corte. Intenta de nuevo.</p>}
        footer={<Button size="sm">Confirmar corte</Button>}
      >
        <p>Una captura larga</p>
      </Dialog>
    );
    const zone = container.querySelector("[data-dialog-footer]") as HTMLElement;
    const notice = screen.getByRole("alert");
    const confirm = screen.getByRole("button", { name: "Confirmar corte" });
    expect(zone).toHaveClass("shrink-0");
    expect(zone).toContainElement(notice);
    expect(zone).toContainElement(confirm);
    // Primero el motivo, después la acción: así se lee.
    expect(notice.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector('[role="dialog"] > .overflow-y-auto')).not.toContainElement(notice);
  });

  it("pinnedNotice pide la zona fija por sí solo: el motivo nunca se pierde por no poner la bandera", () => {
    const { container } = render(
      <Dialog
        open
        onClose={() => {}}
        title="Registrar corte"
        pinnedNotice={<p role="alert">No se pudo registrar el corte. Intenta de nuevo.</p>}
        footer={<Button size="sm">Confirmar corte</Button>}
      >
        <p>Una captura larga</p>
      </Dialog>
    );
    const zone = container.querySelector("[data-dialog-footer]") as HTMLElement;
    expect(zone).toHaveClass("shrink-0");
    expect(zone).toContainElement(screen.getByRole("alert"));
  });

  it("sin pinnedFooter el diálogo se comporta como siempre: el panel entero desplaza", () => {
    const { container } = render(
      <Dialog open onClose={() => {}} title="Normal" footer={<Button size="sm">Aceptar</Button>}>
        <p>Contenido</p>
      </Dialog>
    );
    const panel = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(panel).toHaveClass("overflow-y-auto", "p-5");
    expect(panel).not.toHaveClass("flex-col");
    expect(panel.querySelectorAll(":scope > .overflow-y-auto")).toHaveLength(0);
    const footer = screen.getByRole("button", { name: "Aceptar" }).closest("[data-dialog-footer]") as HTMLElement | null;
    expect(footer).not.toBeNull();
    expect(footer).not.toHaveClass("shrink-0");
  });
});

// #599: a correction opens on the stored commission, which the operator means to
// keep — the screen chooses where the dialog opens instead of the first control.
describe("Dialog · foco inicial opt-in (#599)", () => {
  function mount(markSecond: boolean) {
    render(
      <Dialog open title="Corregir corte" onClose={() => {}} footer={<Button size="sm">Corregir corte</Button>}>
        <input aria-label="Comisión" />
        <input aria-label="Piezas" data-autofocus={markSecond ? true : undefined} />
      </Dialog>
    );
  }

  it("un campo marcado con data-autofocus recibe el foco inicial aunque no sea el primero", () => {
    mount(true);
    expect(document.activeElement).toBe(screen.getByLabelText("Piezas"));
  });

  it("sin la marca, el foco inicial no cae en el campo: sigue la regla del diálogo (su primer control utilizable)", () => {
    mount(false);
    // jsdom no cuenta los <input> con `:not(:disabled)`; el primer control
    // utilizable aquí es el botón del pie. Lo que se fija es que el campo marcado
    // no recibe el foco por sí solo.
    expect(document.activeElement).not.toBe(screen.getByLabelText("Piezas"));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Corregir corte" }));
  });
});
