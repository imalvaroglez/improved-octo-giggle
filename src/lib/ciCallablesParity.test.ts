// #626 — repository guard: every callable exported by
// functions/src/index.mjs must be in ci.yml's deploy-functions list, and
// that list must match the "Verify the trusted callables" probe loop one to
// one. `correctPointCut` shipped unlisted once (#623): the callable existed
// in code and CI stayed green while nothing published or probed it. This
// test reads the real files, so adding an export without touching ci.yml
// fails here, not in production.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// vitest runs from the repository root (CI and npm scripts alike).
const read = (relative: string) => readFileSync(resolve(process.cwd(), relative), "utf8");

function exportedCallables(): Set<string> {
  const source = read("functions/src/index.mjs");
  const names = new Set<string>();
  // Both shapes exist in the index: re-exports (`export { a, b } from …`)
  // and direct declarations (`export const name = onCall(…)`).
  for (const match of source.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const name of match[1].split(",")) {
      const clean = name.trim();
      if (clean) names.add(clean);
    }
  }
  for (const match of source.matchAll(/export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*onCall/g)) {
    names.add(match[1]);
  }
  return names;
}

function deployList(): string[] {
  const ci = read(".github/workflows/ci.yml");
  const deploy = ci.match(/firebase deploy --only functions:([^\\]*?)\\\s*\n\s*--token/s);
  if (!deploy) throw new Error("No se encontró la lista 'firebase deploy --only functions:' en ci.yml.");
  return deploy[1].split("functions:").map((name) => name.replace(/[,\\\s]/g, "")).filter(Boolean);
}

function probeList(): string[] {
  const ci = read(".github/workflows/ci.yml");
  const probe = ci.match(/for fn in ([^;]+); do/);
  if (!probe) throw new Error("No se encontró el bucle 'for fn in …' de verificación de callables en ci.yml.");
  return probe[1].trim().split(/\s+/);
}

describe("#626: callables exportados ↔ publicación ↔ sondeo en CI", () => {
  it("excludes the retained legacy OCR resource from export, deploy and probe", () => {
    expect([...exportedCallables(), ...deployList(), ...probeList()]).not.toContain("importPurchasePdf");
  });

  it("todo callable exportado está en la lista de publicación de deploy-functions", () => {
    const exported = exportedCallables();
    const published = new Set(deployList());
    const missing = [...exported].filter((name) => !published.has(name));
    expect(missing, `Exportados sin publicar: ${missing.join(", ")}. Agrégalos a 'firebase deploy --only functions:' en .github/workflows/ci.yml (#626).`).toEqual([]);
  });

  it("la lista de publicación no nombra callables inexistentes", () => {
    const exported = exportedCallables();
    const ghost = deployList().filter((name) => !exported.has(name));
    expect(ghost, `Publicados sin export: ${ghost.join(", ")}. Corrige la lista en ci.yml (#626).`).toEqual([]);
  });

  it("cada callable publicado está en el bucle de verificación, y el bucle no nombra nada más", () => {
    const published = new Set(deployList());
    const probed = new Set(probeList());
    const unprobed = [...published].filter((name) => !probed.has(name));
    const unknown = [...probed].filter((name) => !published.has(name));
    expect(unprobed, `Publicados sin sondeo: ${unprobed.join(", ")}. Agrégalos al 'for fn in …' de verificación (#626).`).toEqual([]);
    expect(unknown, `Sondeados sin publicar: ${unknown.join(", ")} (#626).`).toEqual([]);
  });
});
