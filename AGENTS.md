# Store OS agent instructions

Read this file before work. It is the concise, shared policy for Codex and other agents. Detailed procedures remain mandatory where referenced below; this file does not waive them.

## Work classification and Lean SDLC

Classify work as **governance**, **operations/incidents**, or **product development**. Explicit PO governance decisions take effect immediately. Incidents separate containment/recovery, diagnosis, permanent correction, and prevention. Product changes follow Development → independent Testing → Release. A governance label never bypasses product controls when behavior changes. Preserve security, privacy, permissions, money/inventory integrity, and zero-cost limits in every category.

- **Development:** inspect the issue, dependencies, existing branches/worktrees/PRs and active owners first; implement eligible work with TDD and keep one writer per change. Deliver a draft PR, focused evidence, and handoff. Continue other executable work when one item is blocked.
- Before opening a product PR, `npm run typecheck`, `npm run test`, and `npm run build` must pass. Add rules, E2E, Preview, and other focused checks required by the changed surfaces; risk-based selection does not waive this baseline.
- **Testing:** a session distinct from Development tests the exact SHA and coordinates separate, read-only Code and UX reviewers. The Code reviewer and UX reviewer are distinct from Development and each other; each receives the issue and only the context needed for that review, never the author's conclusions or the other reviewer's findings. Testing also performs functional/regression checks and gathers complete CI evidence as required by [LOOPS.md](LOOPS.md). If either reviewer cannot be independent, the candidate remains blocked. Testing does not implement it.
- **Release:** a separate session checks current-SHA approvals, CI, applicable gates, release guard, and verifies the published version/SHA. No self-approval. Merge and production release follow standing PO authority and all Release gates; task-specific restrictions can prohibit them. Never push directly to `main`.

The preferred role assignment is Codex for Development and ZCode for independent Testing and separate Release. Roles do not prescribe model/version. Follow the detailed role and handoff contract in [docs/agent-operating-model.md](docs/agent-operating-model.md) and delivery gates in [LOOPS.md](LOOPS.md).

## Model, reasoning, speed, and delegation governance (PO mandate)

Current delegating session: **GPT-6 Luna, Medium reasoning, normal speed**. Never create a chat, session, agent, or child agent at any level with a higher model, reasoning effort, or execution speed; never enable acceleration (including 1.5x) or spend extra credits without express PO approval. Prefer existing sessions. Delegate only when the same or lower configuration can be guaranteed; if it cannot be guaranteed, do not create the delegation. Do not increase reasoning effort. This rule applies to all tools, future delegations, and secondary agents. Preserve existing work/evidence and stop unnecessary execution if a past delegation is found to violate it. Any exception requires express PO approval. See [the operating model's detailed governance](docs/agent-operating-model.md#gobierno-de-modelos-y-recursos).

## Issues and project states

Every new story starts with **type, priority, verifiable contract, and a concrete next action**. Verify it is actually in the Store OS project, add it if absent, set its native fields, and reread to ensure automation did not overwrite them. The project is authoritative for the queue. Its statuses are **Por iniciar, En progreso, Testing, Por liberar, Bloqueado, Done**. Use Bloqueado only for a real dependency; document cause, owner, verifiable unblock condition, and return status (`Por iniciar` or `En progreso`). Move it back when the condition is met. Development moves an item to Testing only after its DoD and handoff; linking a PR alone does not change status. Testing returns blockers to En progreso and promotes approved current-SHA work to Por liberar. Release marks Done only after verified publication.

Use GitHub CLI/API first for repositories, issues, Projects, PRs, workflows, reviews, and releases. Confirm account, authentication, and permission before mutations. Discover IDs/options live; paginate complete result sets; read before and verify after each change. Respect rate-limit reset/Retry-After; do not retry authentication or permission failures. Treat incomplete results accurately and continue independent work. Do not use a browser/GUI for an operation available by CLI/API; browser use is reserved for authorized functional/visual QA.

Project migration has a manual gate: do not delete **Pendientes** or its workflow references until the PO's requested workflow edits are independently verified. If GraphQL cannot inspect internal rules, request only the exact UI check required and continue unrelated work.

## Security, data, and costs

- Administrative operations require Firebase Auth and Firestore. Never restore administrative persistence in `localStorage` or pretend success after Firebase failure. `localStorage` is limited to approved preferences, public cart, and authenticated-user drafts.
- Only Firebase projects `store-os-dev` and `store-os-f7cf8` are allowed. Development, tests, emulators and Preview use `store-os-dev`; emulators bind all services to `127.0.0.1`; `.firebaserc` defaults to dev and Firebase commands must name the project explicitly. Production is isolated and receives ordinary releases through GitHub Actions. No role or session may read or write production data; only release metadata (published version, deployment identity and SHA) may be checked for verification. Never seed production or copy synthetic data there. Storage's free tier applies only in `us-central1`, `us-west1`, or `us-east1`; the existing bucket is `us-east1`, do not move it.
- No billable operation/service without explicit authorization; stay within the approved free tier (Firestore 1 GiB, 50K reads/day, 20K writes/deletes/day, 10 GiB egress/month; Storage 5 GB, 100 GB downloads/month, 5K uploads and 50K downloads/month only in approved US regions; Hosting 10 GB and 360 MB/day; Functions 2M calls/month). Estimate incremental use before implementation. Avoid Functions unless strictly necessary. Never use phone Auth, paid Google Cloud services, SQL Connect, or App Hosting. Protect credentials, personal/customer data, private commercial information, and security details. Do not invent rules for money, inventory, access, or privacy.
- For backups/recovery consult [docs/BACKUPS.md](docs/BACKUPS.md); for release and Sev-1 consult [docs/runbook-release-window.md](docs/runbook-release-window.md) and [docs/runbook-sev1-hotfix.md](docs/runbook-sev1-hotfix.md). Their procedures are mandatory when applicable. No production write, destructive action, or charge is authorized by this file.

## Product quality and required references

Store OS is cloud-first, mobile-first, and Spanish (Mexico) in its UI; code, identifiers, and comments are in English. Prefer the least complex solution that preserves accessibility, reversibility, auditability, permissions, data integrity, and operator context. Avoid unrequested abstractions; mark deliberate shortcuts with `ponytail:`. Never use raw UI controls or bypass design-system tokens/gates.

When applicable, consult these existing sources before acting; their procedures are mandatory:

- Product lifecycle, TDD, DoD, handoffs, Testing, Release and evidence: [LOOPS.md](LOOPS.md).
- Agent roles, issue contract, independence and memory protocol: [docs/agent-operating-model.md](docs/agent-operating-model.md).
- UI composition, responsive behavior and accessibility: [docs/DESIGN.md](docs/DESIGN.md); use the [store-os-review skill](.agents/skills/store-os-review/SKILL.md) when its risk-based review applies.
- Product architecture and data boundaries: [README.md](README.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- Security guarantees and non-waivable security test gates: [docs/superpowers/specs/2026-08-06-security-compliance-harness-design.md](docs/superpowers/specs/2026-08-06-security-compliance-harness-design.md) whenever changing security, privacy, rules, or data egress.
- Backups/recovery and release/Sev-1: [docs/BACKUPS.md](docs/BACKUPS.md), [docs/runbook-release-window.md](docs/runbook-release-window.md), and [docs/runbook-sev1-hotfix.md](docs/runbook-sev1-hotfix.md).
- Detailed system specs: `docs/superpowers/specs/` when the issue or affected behavior calls for them.

UX is part of DoD: evaluate the operator's complete task, meaningful avoidable repetition/friction, representative data, mobile and desktop as relevant; technical checks alone do not establish usability. The UX review is independent from both Development and the Code reviewer, with a separate handoff. Scale additional checks to risk, record exact SHA and distinguish performed evidence from pending work. Do not claim unrun validation.

## Coordination, memory, and continuity

Before work, inspect accessible issue/spec/backlog/session/worktree/PR context and preserve others' modifications. Do not create/reactivate sessions or send work instructions without express PO authorization; respect closed, paused, completed and handoff-refusing sessions. The PO controls session assignment/activation. If Testing is unavailable, leave the item in Testing with exact-SHA issue/PR handoffs and continue executable work. Follow [the operating model](docs/agent-operating-model.md#continuidad-y-handoffs). Resolve routine technical uncertainty autonomously; ask only for genuine PO decisions on business rules, money, data, access, privacy, or production. Keep concrete owner/next action for blockers. A task request authorizes ordinary commits, task-branch pushes, PR creation/updates, and CI through existing workflows; no per-action approval is needed. Avoid redundant pushes and runs. This does not authorize session creation/reactivation, model/reasoning/speed escalation, new paid services, expanded billable capacity, extraordinary resources, or bypassing Testing/Release gates. Follow [LOOPS.md](LOOPS.md) for branch/worktree and atomic Conventional Commit practice. Keep temporary evidence outside source; verify status and preserve/document uncommitted handoff.

For a meaningful engineering decision, experiment, error, incident, or transferable finding, consult and record a concise learning in `store-os-memory` when available. Separate observed evidence from hypotheses; mark public-writing material as an unapproved editorial candidate. Never store secrets or sensitive identifiable information. Memory is non-blocking, does not replace issues/PRs, and implementer reflections are not passed to independent Testing. Use the memory reflection protocol in [docs/agent-operating-model.md](docs/agent-operating-model.md).

Use brief self-reflection when it yields a transferable lesson; it must not delay handoff. Continue all executable fronts and report only concrete blockers, required approvals, evidence, and next actions. Do not self-approve, merge, deploy, perform productive/destructive/billable operations, or exceed the authorizations stated for the active task.
