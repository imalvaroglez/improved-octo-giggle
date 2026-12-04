# #684 Partial Release Recovery Implementation Plan

> **For agentic workers:** Execute this plan in the current isolated worktree; do not activate another session. Steps use checkbox syntax.

**Goal:** Make partial-release diagnosis and the forward-fix/rollback decision reproducible without touching production.
**Architecture:** A read-only runbook defines evidence collection and decision ownership. Synthetic fixtures exercise a pure classifier that never runs commands or mutates resources.
**Tech Stack:** Markdown, Node.js ES modules, `node:test`, JSON fixtures.
**Spec:** GitHub issue #684 and PO decision on #693 dated 2026-12-04.

## Global Constraints

- No production read or mutation is performed by the synthetic harness.
- Missing, stale, mismatched, or unknown evidence yields HOLD/STOP.
- Any production forward-fix or rollback requires explicit PO authorization and the guarded CI path.
- Every retry requires a fresh component inventory and a new run-bound recovery gate.

## Review Focus

- Mixed component SHAs are not inferred from a release tag alone.
- A pending tag after all components match is a traceability gap, not proof that deployment failed.
- Data compatibility and reversibility must be evidenced; the harness never guesses them.
- Synthetic outcomes do not certify live component state or restore readiness.

---

### Task 1: Read-only recovery procedure and synthetic decision cases

**Files:** Create `docs/partial-release-recovery.md`, `scripts/partial-release-recovery.mjs`, `scripts/partial-release-recovery.test.mjs`, and `scripts/fixtures/partial-release-recovery.json`; update `package.json`.

- [ ] Write fixture tests for partial Functions, partial Rules, tag pending, forward-fix, rollback, and missing gate evidence.
- [ ] Run tests and observe expected failure before implementation.
- [ ] Implement a pure classifier that only recommends a path and always denies execution.
- [ ] Document read-only evidence sources, decision matrix, approvals, and cleanup/stop conditions.
- [ ] Run focused tests, inspect diff, and record limitations from #685.
