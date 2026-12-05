#!/usr/bin/env bash
# Run the Firebase emulator suite with its explicitly configured test-only
# Storage rules. The production rules file is never modified by tests.
set -euo pipefail

# Install the same functions dependencies in CI and local runs.
npm --prefix functions ci --silent
# Session 1: browser flows can invoke trusted callables (for example,
# refunding a cancelled order), so keep Functions local during the app suite.
# Session 2 still isolates the callable-specific API tests.
firebase emulators:exec --project store-os-dev --config firebase.emulator.json --only auth,firestore,storage,functions \
  'playwright test --config=playwright.firebase.config.ts --grep-invert @functions'
# Session 2: the callable suite with the Functions emulator. Global setup wipes
# Auth+Firestore between sessions, so this suite seeds its own state.
firebase emulators:exec --project store-os-dev --config firebase.emulator.json --only auth,firestore,storage,functions \
  'playwright test --config=playwright.firebase.config.ts --project=foundation --grep @functions e2e/functions.spec.ts e2e/smoke.spec.ts'
