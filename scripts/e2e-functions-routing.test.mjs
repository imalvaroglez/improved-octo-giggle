import test from "node:test";
import assert from "node:assert/strict";
const routing = await import("./e2e-functions-routing.mjs").catch(() => null);

test("functions mode includes future spec files in Foundation without widening normal E2E selection", () => {
  const newCallableSpec = "e2e/new-callable-flow.spec.ts";
  assert.ok(routing, "shared E2E routing rules must exist");
  assert.equal(routing.getFirebaseTestMatch().test(newCallableSpec), false);
  assert.equal(routing.getFoundationTestMatch().test(newCallableSpec), false);
  assert.equal(routing.getFirebaseTestMatch({ includeAllSpecs: true }).test(newCallableSpec), true);
  assert.equal(routing.getFoundationTestMatch({ includeAllSpecs: true }).test(newCallableSpec), true);
});

test("functions selection remains limited to TypeScript Playwright spec files", () => {
  assert.ok(routing, "shared E2E routing rules must exist");
  const allSpecs = routing.getFoundationTestMatch({ includeAllSpecs: true });
  assert.equal(allSpecs.test("e2e/new-callable-flow.spec.ts"), true);
  assert.equal(allSpecs.test("e2e/fixture.json"), false);
});
