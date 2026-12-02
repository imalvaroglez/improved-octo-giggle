// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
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
  it("móvil: la pila vive ENCIMA de la navegación inferior (banda reservada), no pegada al borde", () => {
    render(
      <ToastProvider>
        <FireToasts messages={[{ kind: "success", text: "Guardado" }]} />
      </ToastProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "disparar" }));
    const host = document.querySelector(".pointer-events-none.flex") as HTMLElement;
    expect(host).toBeTruthy();
    expect(host.className).toContain("bottom-[var(--bottom-nav-height,4.75rem)]");
    expect(host.className).toContain("md:bottom-0");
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

  it("el contenedor nunca intercepta toques fuera de los avisos mismos", () => {
    render(
      <ToastProvider>
        <FireToasts messages={[{ kind: "info", text: "Hola" }]} />
      </ToastProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "disparar" }));
    const host = document.querySelector(".pointer-events-none.flex") as HTMLElement;
    expect(host.className).toContain("pointer-events-none");
    expect(screen.getByRole("status").className).toContain("pointer-events-auto");
  });
});
