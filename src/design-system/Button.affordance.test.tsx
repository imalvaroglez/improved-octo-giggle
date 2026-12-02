// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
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
    render(<IconButton aria-label="Cerrar">×</IconButton>);
    expect(screen.getByRole("button", { name: "Cerrar" }).className).toContain("cursor-pointer");
  });

  it("una tarjeta accionable muestra foco visible que abarca la superficie", () => {
    render(<Card onClick={() => {}}>Tocable</Card>);
    const card = screen.getByText("Tocable").closest("div")!;
    expect(card.className).toContain("cursor-pointer");
    expect(card.className).toContain("focus-visible:outline");
  });

  it("una tarjeta sin acción no finge interactividad", () => {
    render(<Card>Informativa</Card>);
    const card = screen.getByText("Informativa").closest("div")!;
    expect(card.className).not.toContain("cursor-pointer");
  });
});
