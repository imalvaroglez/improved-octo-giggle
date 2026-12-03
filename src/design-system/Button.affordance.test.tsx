// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Button, IconButton } from "./Button";
import { Card } from "./Card";

// #667 — affordance: Tailwind v4's preflight leaves buttons with the DEFAULT
// (arrow) cursor; a button that acts like a button must SAY so with the hand
// cursor, and an interactive card must show a keyboard focus state that
// covers its whole actionable surface.
describe("Affordances de botones y tarjetas (#667)", () => {
  it("Button e IconButton comunican el cursor de mano", () => {
    render(<Button>Preparar</Button>);
    expect(screen.getByRole("button", { name: "Preparar" }).className).toContain("cursor-pointer");
    expect(screen.getByRole("button", { name: "Preparar" }).className).toContain("focus-visible:outline");
    render(<IconButton aria-label="Cerrar">×</IconButton>);
    expect(screen.getByRole("button", { name: "Cerrar" }).className).toContain("cursor-pointer");
    expect(screen.getByRole("button", { name: "Cerrar" }).className).toContain("focus-visible:outline");
  });

  it("una tarjeta accionable muestra foco visible que abarca la superficie", () => {
    render(<Card onClick={() => {}} keyboardActionLabel="Abrir tarjeta"><button>Acción</button></Card>);
    const card = screen.getByRole("button", { name: "Abrir tarjeta" }).parentElement!;
    expect(card.className).toContain("cursor-pointer");
    expect(card.className).toContain("has-[>button.sr-only:focus-visible]:outline");
    expect(card.className).not.toContain("has-[:focus-visible]:outline");
    expect(card.className).not.toContain("focus-within:outline");
    expect(screen.getByRole("button", { name: "Abrir tarjeta" })).toBeTruthy();
  });

  it.each(["Enter", " "])("una tarjeta accionable se puede activar con %s", (key) => {
    const onClick = vi.fn();
    render(<Card onClick={onClick}>Tocable</Card>);
    const card = screen.getByRole("button", { name: /Tocable/ });
    fireEvent.keyDown(card, { key });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("una tarjeta con controles propios expone una acción de teclado independiente", () => {
    const onClick = vi.fn();
    render(<Card onClick={onClick} keyboardActionLabel="Abrir pedido A12">Pedido A12 <button>Ver cobros</button></Card>);
    expect(screen.queryByRole("button", { name: /Pedido A12/ })).toBeNull();
    const open = screen.getByRole("button", { name: "Abrir pedido A12" });
    fireEvent.click(open);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Ver cobros" })).toBeTruthy();
  });

  it("una tarjeta sin acción no finge interactividad", () => {
    render(<Card>Informativa</Card>);
    const card = screen.getByText("Informativa").closest("div")!;
    expect(card.className).not.toContain("cursor-pointer");
  });
});
