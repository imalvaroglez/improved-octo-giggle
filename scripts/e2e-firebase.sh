#!/usr/bin/env bash
# Run the Firebase emulator suite with its explicitly configured test-only
# Storage rules. The production rules file is never modified by tests.
set -euo pipefail

# Install the same functions dependencies in CI and local runs.
npm --prefix functions ci --silent
# Session 1: the app suite WITHOUT the Functions emulator.
firebase emulators:exec --project store-os-dev --config firebase.emulator.json --only auth,firestore,storage \
  'playwright test --config=playwright.firebase.config.ts --grep-invert @functions'
# Session 2: callable-backed suites with the Functions emulator. Some UI flows
# load durable operation intents when a point opens, even if the test itself
# never confirms a callable operation. Global setup wipes Auth+Firestore
# between sessions; each suite seeds its own state.
firebase emulators:exec --project store-os-dev --config firebase.emulator.json --only auth,firestore,storage,functions \
  'playwright test --config=playwright.firebase.config.ts --project=foundation --grep @functions e2e/functions.spec.ts e2e/smoke.spec.ts e2e/stock-point-dialog.spec.ts'
