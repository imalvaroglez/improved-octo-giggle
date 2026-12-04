# #683 Synthetic Preflight Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Provide deterministic, fail-closed classification for callable and IAM preflight evidence using synthetic inputs only.
**Architecture:** A pure core classifies an evidence envelope and reports failures without network access. Node tests cover required fixtures and verify the CI mutation dependency chain remains fail-closed; live probes remain explicitly out of scope pending authorization.
**Tech Stack:** Node.js ES modules, `node:test`.
**Spec:** GitHub issue #683 and PO comment dated 2026-12-04.

## Global Constraints

- Do not query or mutate production.
- Do not add a live probe or billable service.
- Unknown, missing, mismatched, or inaccessible evidence fails closed.
- Do not claim this synthetic verifier is a deployed runtime gate.

## Review Focus

- HTTP 403 HTML must fail rather than masquerade as a Firebase callable response.
- A recognized Firebase callable error can establish endpoint reachability, not authorization correctness.
- Missing URL, API permission failure, wrong project, wrong SHA, and incomplete inventory fail closed.
- The synthetic contract test cannot substitute for the pending authorized live evidence producer.

---

### Task 1: Synthetic evidence classifier

**Files:** Create `scripts/preflight-cloud-functions-core.mjs`; create `scripts/preflight-cloud-functions-core.test.mjs`.
**Interfaces:** `classifyPreflight(evidence, expected)` returns `{ ok, failures }`.

- [x] Write failing tests for required response/context scenarios.
- [x] Run the focused test and confirm failure from the missing interface.
- [x] Implement the pure classifier.
- [x] Run focused tests and confirm they pass.
- [x] Inspect the diff; live evidence production and CI mutation wiring remain pending separate authorization/dependencies.
