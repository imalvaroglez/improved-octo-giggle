import test from "node:test";
import assert from "node:assert/strict";
import { classifyPreflight } from "./preflight-cloud-functions-core.mjs";

const expected = { project: "store-os-f7cf8", sha: "a".repeat(40), callables: ["savePointIdentity"] };
const valid = () => ({
  project: expected.project,
  sha: expected.sha,
  inventory: { status: "verified", project: expected.project, names: ["savePointIdentity"] },
  iam: {
    savePointIdentity: { status: "verified", project: expected.project, callable: "savePointIdentity", invoker: "verified" },
  },
  callables: {
    savePointIdentity: {
      url: "https://us-east1-store-os-f7cf8.cloudfunctions.net/savePointIdentity",
      httpStatus: 401,
      contentType: "application/json",
      body: { error: { status: "UNAUTHENTICATED", message: "Authentication required" } },
    },
  },
});

test("accepts a recognized Firebase callable response with matching inventory, IAM, project, and SHA", () => {
  assert.deepEqual(classifyPreflight(valid(), expected), { ok: true, failures: [] });
});

test("rejects HTTP 403 HTML instead of treating it as a callable response", () => {
  const evidence = valid();
  evidence.callables.savePointIdentity.httpStatus = 403;
  evidence.callables.savePointIdentity.contentType = "text/html";
  evidence.callables.savePointIdentity.body = "<html>permission denied</html>";
  assert.equal(classifyPreflight(evidence, expected).ok, false);
});

test("rejects a missing URL, inaccessible API, and insufficient IAM evidence", () => {
  for (const mutate of [
    (e) => { e.callables.savePointIdentity.url = ""; },
    (e) => { e.inventory.status = "inaccessible"; },
    (e) => { e.iam.savePointIdentity.invoker = "inaccessible"; },
  ]) {
    const evidence = valid();
    mutate(evidence);
    assert.equal(classifyPreflight(evidence, expected).ok, false);
  }
});

test("rejects wrong project, SHA, missing inventory entries, and unrecognized callable bodies", () => {
  for (const mutate of [
    (e) => { e.project = "store-os-dev"; },
    (e) => { e.sha = "b".repeat(40); },
    (e) => { e.inventory.names = []; },
    (e) => { e.callables.savePointIdentity.body = { html: "not callable" }; },
  ]) {
    const evidence = valid();
    mutate(evidence);
    assert.equal(classifyPreflight(evidence, expected).ok, false);
  }
});

test("fails closed for absent, malformed, or stale context", () => {
  assert.equal(classifyPreflight(null, expected).ok, false);
  assert.equal(classifyPreflight(valid(), { ...expected, sha: "bad" }).ok, false);
  const noContext = valid(); delete noContext.project;
  assert.equal(classifyPreflight(noContext, expected).ok, false);
});
