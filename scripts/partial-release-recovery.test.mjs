import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { classifyRecovery } from "./partial-release-recovery.mjs";

const scenarios = JSON.parse(await readFile(new URL("./fixtures/partial-release-recovery.json", import.meta.url), "utf8"));

for (const scenario of scenarios) {
  test(`${scenario.id}: ${scenario.title}`, () => {
    const result = classifyRecovery(scenario.evidence);
    assert.equal(result.path, scenario.expectedPath);
    assert.equal(result.mutationAllowed, false);
    assert.ok(result.reasons.length > 0);
  });
}

test("does not select a rollback from reversibility alone when compatibility or gate evidence is unknown", () => {
  const scenario = structuredClone(scenarios.find(({ id }) => id === "rollback-eligible"));
  scenario.evidence.compatibility.status = "unknown";
  assert.equal(classifyRecovery(scenario.evidence).path, "hold-compatibility-unknown");
});

test("rejects a recovery gate bound to another candidate or window", () => {
  const scenario = structuredClone(scenarios.find(({ id }) => id === "after-functions"));
  scenario.evidence.recoveryGate.candidateSha = "c".repeat(40);
  assert.equal(classifyRecovery(scenario.evidence).path, "stop-recovery-gate");
  scenario.evidence.recoveryGate.candidateSha = scenario.evidence.candidateSha;
  scenario.evidence.recoveryGate.releaseWindow = "other-window";
  assert.equal(classifyRecovery(scenario.evidence).path, "stop-recovery-gate");
});
