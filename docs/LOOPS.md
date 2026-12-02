# Store OS Engineering Loops

Background engineering guide. The normative workflow lives in root `LOOPS.md`; this document is guidance, not a gate.

## 1. Why loops

"Done" is not "I wrote the code." Done means:

- The **real user flow** works in a real browser, end to end.
- `build`, `test`, and `e2e` pass.
- **Release blockers** are known and stated — none hidden.
- **Risks** are reported honestly, including the ones you did not fix.

A loop forces you to validate, observe failure, and fix before claiming progress. Skipping validation to "move fast" is how login breaks in production. The loop is the speed.

## 2. Loop stack

Five loops nest. Know which one you're running.

- **Execution Loop** — the innermost cycle: **inspect → edit → validate → observe failure → fix → repeat.** Run this for every change, however small. Never declare a change done without one validation pass.
- **Task Loop** — one bounded task: a **goal**, **acceptance criteria**, **validation commands**, **minimal fixes only**, and a **final report**. A task is one logical change, not a batch.
- **Release QA Loop** — full verification **before Vercel**: real browser flows, bug classification (blocker / non-blocker), fix blockers, repeat until clean. See §4–§6.
- **Product Loop** — **human decides capability → spec → agent implements → QA → deploy → feedback → next step.** No feature starts without a spec the human signed off on.
- **Oversight Loop** — **human-owned.** Sets goals, limits scope, stops runaway complexity. **The human stays in this loop.**
  Reconciliation (2026-11-08): the PO granted the agent standing release
  authority under hard gates (full green CI, context-free independent review
  per PR, release guard). The loop keeps its goal/limit role; releases no
  longer require per-release human approval.

> Scope creep stops here: if a change starts pulling in a new capability, halt and return to the Product Loop for a spec.

## 3. Standard commands

```bash
npm install       # one-time, then after dependency changes
npm run build     # tsc --noEmit + vite build — typecheck AND bundle
npm run test      # vitest (unit + design-system gate)
npm run e2e       # playwright (smoke + responsive + theme)
npm run verify    # NOT A SCRIPT — see note below
npm run dev       # servidor de desarrollo en 5173; conectado a store-os-dev
```

Extra, used when relevant:

```bash
npm run typecheck        # tsc --noEmit only
npm run e2e:firebase     # Firebase emulator suite (needs `npm run emulators`)
npm run emulators        # Auth + Firestore + Storage + Functions emulators on localhost
npm run deploy:rules     # writes only to store-os-dev; production uses the approved CI release
```

> **`npm run verify` does NOT exist in this repo.** If asked to run it, **report that it is not defined** — do not pretend success and do not invent a substitute. The closest real equivalent is `npm run build && npm run test && npm run e2e`. Same rule for any other missing script: **say it's missing, don't fake it.**

## 4. Draft PR ready for human review

A draft PR is reviewable only when CI (`build-test` + `rules-and-e2e`) is green and this checklist holds:

- `npm run build` passes
- `npm run test` passes
- `npm run e2e` passes
- App runs locally (`npm run dev`)
- **No release blockers** (see §5)
- Admin flows work (stores, products, customers, orders)
- Public catalog works (`/catalogo/:slug` against the dev emulator)
- Store isolation works (no cross-store leak)
- No secrets committed (no keys, tokens, service accounts in the diff)
- Env requirements documented (which vars Vercel needs)

If any one fails, report the exact blocker. The only successful verdict is **DRAFT PR GREEN — READY FOR HUMAN REVIEW**.

### Environment synchronization (STRICT, non-negotiable)

Store OS has one development Firebase project and one production Firebase
project. Local development and Preview target dev; production is a separate
release destination:

- **Only `store-os-dev` and `store-os-f7cf8` are allowed Firebase project IDs**; any other target blocks the change.
- **Development (local) and Preview use `store-os-dev`**. Local emulator runs
  use the same project ID but connect every service to `127.0.0.1`; connected
  local development and Preview use the dev Firebase backend. Production
  (`store-os-f7cf8`) is fully isolated.
- **Structure stays compatible between dev and production.** "Structure" means
  Firestore schema (collections, fields), Security Rules, Storage rules,
  IAM/permissions, and any code that defines how data is shaped or accessed.
  CI can deploy compatible rules to both projects after the reviewed change
  reaches its approved release path.
- **The promotion order is fixed and linear:** local development → Preview
  (validated by Fer as a real user) → Production. Reconciliation (2026-11-08):
  releases go through CI only — by a person, or by the agent under the PO's
  standing release authority with its hard gates (full green CI, context-free
  independent review per PR, release guard). Data is never promoted.
- **Data is never promoted.** Test data and seeds stay in dev
  (`scripts/seed-dev.cjs`, which aborts unless `projectId === 'store-os-dev'`).
  Production is never seeded.

Every Firebase CLI command that can choose a project must specify its target.
`.firebaserc` defaults to `store-os-dev`; no project or emulator namespace is
created for local work. Production receives CI releases only (person, or
agent under the PO's standing release authority with its gates).

A change that would cause structural drift between dev and production (e.g. a
new collection read in code but no rule for it) is a release blocker — fix it
before release.

## 5. Release blockers

Any of these blocks release — fix before deploy, no exceptions:

- Login broken
- Create store broken
- Store switcher broken ("¿Quién opera hoy?")
- Product / customer / order creation broken
- Image upload broken
- Order status update broken
- Public catalog broken
- Private data exposed publicly
- Cross-store data leak
- Firestore / Storage rules broken
- `build` / `test` / `e2e` failure

Non-blockers (UX polish, nice-to-haves) get logged, not deployed-blocking — but they must be **reported**, not silently dropped.

## 6. Required browser flows

Before claiming "done" or "ready," validate these **in a real browser**, not by reading code:

- Login / logout
- Create store
- Switch store
- Create product
- Create customer
- Create order
- Advance order status
- Publish a product
- Open `/catalogo`
- Open `/catalogo/:slug`
- Verify private data is hidden (costs, members, customer info not in public view)
- Mobile viewport smoke test (tap targets ≥ ~40px, inputs ≥ 16px, no iOS zoom)

For every new or changed interface, include the affected task in the independent
QA run and record evidence for:

- WCAG 2.2 AA contrast: at least 4.5:1 for normal text and 3:1 for applicable
  non-text controls, meaningful icons, and focus indicators. Check the actual
  theme and states changed; do not infer contrast from token names.
- Keyboard order and visible focus across the whole interactive target. Status
  must remain understandable without color, and focus must not be hidden by a
  fixed bar or notice.
- Re-activating the selected navigation tab returns its content to the top.
  Notices remain readable and dismissible without covering actions or
  navigation at mobile and desktop sizes.
- Distinct outcomes for leaving a view, discarding an unsaved capture, and
  cancelling a business operation. Verify that labels and feedback identify
  the actual outcome.

When an issue sets synthetic collection sizes, execute its listed sizes with
emulators or isolated synthetic data. Record the observed reads, loading and
navigation behavior, and any limitations. Never use production data or present
validation targets as commercial limits.

> "I see the route handler exists" is **not** validation. Click through the UI.

## 7. Failure protocol

When something fails, follow the cycle — no shortcuts:

```
TEST → FAIL → ROOT CAUSE → MINIMAL FIX → RETEST
```

Rules:

- **Do not guess.** Read the failure, read the code, find the cause.
- **Do not mark done if a real UI flow fails**, even if tests pass.
- **Do not bypass the UI** (curling an endpoint, mocking a store) and then claim user-flow success.
- **Fix the smallest thing needed.** No drive-by refactors.
- **Add or update a regression test** when practical, so it can't come back.

If root cause is unclear, stop and use systematic debugging before touching code.

## 8. Agent constraints

Agents must **not**:

- Add features without a spec (Product Loop owns this).
- Redesign casually — visual decisions go through design-system tokens.
- Refactor for taste.
- Change infra casually (Firebase rules, deployment config, env).
- **Cause structural drift between environments** — see §4 "Environment synchronization": schema/rules/permissions/structure must flow to dev, preview, AND prod in sync; data stays isolated in dev↔preview; promotion is local→preview→prod under the PO's standing authorization (2026-11-08): the agent may merge and release when every gate is green. Structural drift is a release blocker.
- Weaken or delete tests to make them pass.
- Disable TypeScript checks (`any` everywhere, `// @ts-ignore` to silence).
- Make private data public.
- Expose secrets or commit credentials.
- Claim readiness without running the validation commands.

When in doubt, do less and report it.

## 9. Reporting standard

Every **final report** includes all of:

- **Goal summary** — what was the task.
- **Files changed** — paths.
- **Commands run** — and their real output status.
- **Tests passed/failed** — counts, not "looks good."
- **Browser flows validated** — which of §6, with notes.
- **Bugs found/fixed** — one line each.
- **Remaining issues** — including non-blockers.
- **Release blocker status** — clear or list the blockers.
- **Final verdict** — `DRAFT PR GREEN — READY FOR HUMAN REVIEW` or the exact blocker.

No verdict without evidence. "Should work" is not a verdict.

## 10. Templates

### Feature Goal Template

```
Task: <one bounded change>
User flow: <who does what, in the UI, end to end>
Acceptance criteria:
  - <observable outcome 1>
  - <observable outcome 2>
Validation commands:
  - npm run build
  - npm run test
  - npm run e2e
Browser validation:
  - <flow from §6 this touches>
Constraints:
  - minimal diff, design-system tokens, Spanish UI, mobile-first
  - no features beyond the spec
Release blockers introduced/removed: <none / list>
Final report: <fill per §9>
```

### Release QA Goal Template

```
Mission: <verify release X for deploy>
Scope: <in scope / out of scope>
Commands:
  - npm run build
  - npm run test
  - npm run e2e
Required flows: <the §6 list, checked off>
Bug severity:
  - blocker: <must fix before deploy, see §5>
  - non-blocker: <log, ship, report>
Fix policy: fix blockers with minimal diffs; do not expand scope
Final verdict: DRAFT PR GREEN — READY FOR HUMAN REVIEW / <exact blocker>
```
