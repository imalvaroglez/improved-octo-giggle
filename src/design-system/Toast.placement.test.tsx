// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ToastProvider, useToast } from "./Toast";

// #664 — an aviso informs WITHOUT covering the operator's actions: on mobile
// the stack lives in the band the shell already reserves BELOW content and
// ABOVE the fixed nav (--bottom-nav-height, safe area included by BottomNav);
// on desktop it stays at the bottom end. Text and semantics unchanged.

function FireToasts({ messages }: { messages: Array<{ kind: "success" | "error" | "info"; text: string }> }) {
  const toast = useToast();
  return (
    <button
      onClick={() => messages.forEach(({ kind, text }) => toast[kind](text))}
    >
      disparar
    </button>
  );
}

describe("Toast colocación (#664)", () => {
  it("mueve el aviso fuera de la hoja modal para dejar visibles sus campos", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.getAttribute("role") === "dialog") {
        return { x: 0, y: 420, top: 420, right: 390, bottom: 844, left: 0, width: 390, height: 424, toJSON: () => ({}) } as DOMRect;
      }
      if (this.dataset.toastHost === "true") {
        return { x: 0, y: 0, top: 0, right: 390, bottom: 96, left: 0, width: 390, height: 96, toJSON: () => ({}) } as DOMRect;
      }
      return originalRect.call(this);
    };
    try {
      render(
        <ToastProvider>
          <div role="dialog" aria-modal="true" aria-label="Cobrar pedido">
            <label> Monto <input aria-label="Monto" /> </label>
          </div>
          <FireToasts messages={[{ kind: "success", text: "Pedido guardado" }]} />
        </ToastProvider>
      );
      fireEvent.click(screen.getByRole("button", { name: "disparar" }));
      const host = document.querySelector("[data-toast-host='true']") as HTMLElement;
      await screen.findByRole("status");
      expect(Number.parseFloat(host.style.top)).toBeLessThan(420);
      expect(host.style.bottom).toBe("auto");
      expect(screen.getByLabelText("Monto")).toBeVisible();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });

  it("recalcula la posición cuando termina la animación de entrada del modal", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalMutationObserver = globalThis.MutationObserver;
    vi.stubGlobal("MutationObserver", class {
      constructor(_callback: MutationCallback) {}
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    });
    let dialogTop = 420;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.getAttribute("role") === "dialog") {
        return { x: 0, y: dialogTop, top: dialogTop, right: 1280, bottom: 800, left: 0, width: 1280, height: 800 - dialogTop, toJSON: () => ({}) } as DOMRect;
      }
      if (this.dataset.toastHost === "true") {
        return { x: 0, y: 0, top: 0, right: 1280, bottom: 96, left: 0, width: 1280, height: 96, toJSON: () => ({}) } as DOMRect;
      }
      return originalRect.call(this);
    };
    try {
      render(
        <ToastProvider>
          <div role="dialog" aria-modal="true" aria-label="Cobros del pedido">
            <label>Monto<input aria-label="Monto" /></label>
          </div>
          <FireToasts messages={[{ kind: "success", text: "Cobro registrado" }]} />
        </ToastProvider>
      );
      fireEvent.click(screen.getByRole("button", { name: "disparar" }));
      const host = document.querySelector("[data-toast-host='true']") as HTMLElement;
      await screen.findByRole("status");
      await waitFor(() => expect(host.style.top).toBe("316px"));
      // Drain the insertion observer before changing the transformed position.
      await new Promise((resolve) => setTimeout(resolve, 100));

      // The panel animates from below the viewport (top=420) to its final
      // desktop position (top=250); childList/resize observers do not see the
      // transform moving it, so animationend must refresh the toast lane.
      dialogTop = 250;
      expect(host.style.top).toBe("316px");
      fireEvent.animationEnd(screen.getByRole("dialog"));
      await waitFor(() => expect(host.style.top).toBe("146px"));
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      vi.stubGlobal("MutationObserver", originalMutationObserver);
    }
  });

  it("en una hoja que ocupa casi toda la pantalla, muestra el aviso dentro de la hoja sin ocultarlo", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.getAttribute("role") === "dialog") {
        return { x: 0, y: 40, top: 40, right: 390, bottom: 844, left: 0, width: 390, height: 804, toJSON: () => ({}) } as DOMRect;
      }
      if (this.dataset.toastHost === "true") {
        return { x: 0, y: 0, top: 0, right: 390, bottom: 96, left: 0, width: 390, height: 96, toJSON: () => ({}) } as DOMRect;
      }
      return originalRect.call(this);
    };
    try {
      render(
        <ToastProvider>
          <div role="dialog" aria-modal="true" aria-label="Captura extensa"><input aria-label="Monto" /></div>
          <FireToasts messages={[{ kind: "error", text: "No se pudo guardar el pedido." }]} />
        </ToastProvider>
      );
      fireEvent.click(screen.getByRole("button", { name: "disparar" }));
      const host = document.querySelector("[data-toast-host='true']") as HTMLElement;
      await screen.findByRole("alert");
      expect(host.style.opacity).toBe("1");
      expect(host.parentElement).toBe(screen.getByRole("dialog"));
      expect(screen.getByRole("alert").textContent).toContain("No se pudo guardar el pedido.");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });

  it("móvil: la pila vive ENCIMA de la navegación inferior (banda reservada), no pegada al borde", () => {
    render(
      <ToastProvider>
        <FireToasts messages={[{ kind: "success", text: "Guardado" }]} />
      </ToastProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "disparar" }));
    const host = document.querySelector(".pointer-events-none") as HTMLElement;
    expect(host).toBeTruthy();
    expect(host.className).toContain("bottom-[var(--bottom-nav-height,4.75rem)]");
    expect(host.className).toContain("md:bottom-0");
    expect(host.className).toContain("z-70");
  });

  it("varios avisos se apilan sin dejar de announced ni perder texto/semántica", () => {
    render(
      <ToastProvider>
        <FireToasts messages={[
          { kind: "error", text: "No se pudo guardar el pedido #A12." },
          { kind: "success", text: "Cobro registrado." },
          { kind: "info", text: "Catálogo republicado." },
        ]} />
      </ToastProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "disparar" }));
    expect(screen.getByRole("alert").textContent).toContain("#A12");
    expect(screen.getAllByRole("status").map((n) => n.textContent)).toEqual(
      expect.arrayContaining(["Cobro registrado.", "Catálogo republicado."])
    );
    // La pila sigue compacta: máximo 3 avisos.
    fireEvent.click(screen.getByRole("button", { name: "disparar" }));
    const toasts = [...screen.getByRole("alert").parentElement!.children];
    expect(toasts.length).toBeLessThanOrEqual(3);
  });

  it("el contenedor y el CUERPO del aviso dejan pasar toques: solo su botón de acción los captura", () => {
    // Contrato r2 (#664): a mitad de scroll un aviso puede quedar encima del
    // botón de una tarjeta; el toque debe atravesar la píldora hacia ese botón.
    render(
      <ToastProvider>
        <FireToasts messages={[{ kind: "info", text: "Hola" }]} />
      </ToastProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "disparar" }));
    const host = document.querySelector(".pointer-events-none") as HTMLElement;
    expect(host.className).toContain("pointer-events-none");
    expect(screen.getByRole("status").className).toContain("pointer-events-none");
  });

  it("un aviso CON acción conserva interactividad sólo en su botón", () => {
    const acted = vi.fn();
    function FireActionToast() {
      const toast = useToast();
      return (
        <button
          onClick={() =>
            toast.success("Cobro registrado.", { action: { label: "Ver pedido", onClick: acted } })
          }
        >
          disparar con acción
        </button>
      );
    }
    render(
      <ToastProvider>
        <FireActionToast />
      </ToastProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "disparar con acción" }));
    const pill = screen.getByRole("status");
    expect(pill.className).toContain("pointer-events-none");
    const action = screen.getByRole("button", { name: "Ver pedido" });
    expect(action.className).toContain("pointer-events-auto");
    fireEvent.click(action);
    expect(acted).toHaveBeenCalledTimes(1);
  });

  it("reserva el espacio de la pila sin mover el foco ni desplazar la página", () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList.contains("pointer-events-none")) {
        if ((this as HTMLElement).style.display === "none") {
          return { x: 0, y: 0, top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect;
        }
        return { x: 0, y: 748, top: 748, right: 390, bottom: 844, left: 0, width: 390, height: 96, toJSON: () => ({}) } as DOMRect;
      }
      if (this.textContent === "disparar") {
        return { x: 20, y: 738, top: 738, right: 370, bottom: 778, left: 20, width: 350, height: 40, toJSON: () => ({}) } as DOMRect;
      }
      return originalRect.call(this);
    };
    try {
      render(
        <ToastProvider>
          <FireToasts messages={[{ kind: "success", text: "Guardado" }]} />
        </ToastProvider>
      );
      const trigger = screen.getByRole("button", { name: "disparar" });
      trigger.focus();
      fireEvent.pointerDown(trigger);
      fireEvent.click(trigger);
      expect(document.querySelector(".contents")).toHaveStyle({ "--toast-reserved-height": "96px" });
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(trigger).toHaveFocus();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });
});
