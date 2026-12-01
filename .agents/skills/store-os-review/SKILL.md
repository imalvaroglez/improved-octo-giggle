---
name: store-os-review
description: Review Store OS standards in independent Testing, including design-system adherence, Spanish-only UI, mobile-first behavior and multistore isolation. Use as additional review when the change's risk warrants it.
---

# Store OS Review

Use this lens within independent Testing. Start from the issue, candidate SHA, diff and relevant repository guidance. If Testing assigns this review to a specialist, return findings for the consolidated Testing verdict. The reviewer leaves the implementation read-only.

- **Design system.** Feature and app files use the design-system barrel, tokens and existing primitives. Check for raw button/select/input elements, layout bypasses, and duplication the automated design-system gate misses.
- **Language and accessibility.** Use Mexican Spanish for visible UI and English for code. Check mobile-first layout, comfortable touch targets, keyboard operation, and clear feedback. For affected flows, use the operator's objective from the issue, representative synthetic data and the [design guide](../../../docs/DESIGN.md).
- **Data and behavior.** Check for authenticated Firestore administration, explicit Firebase errors, store-scoped reads and writes, public projection boundaries, privacy and zero costs. Review money, inventory, concurrency and idempotency when touched.
- **Evidence.** Check affected regressions and existing CI results. Run focused checks as needed for the assigned risk. Record findings with severity, location and reproducible evidence. Distinguish checks executed, checks pending and justified non-applicability.

Testing owns the consolidated verdict and returns blockers to Development under [LOOPS.md](../../../LOOPS.md).
