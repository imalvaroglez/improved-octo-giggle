import { defineConfig } from "@playwright/test";
import { getFirebaseTestMatch, getFoundationTestMatch } from "./scripts/e2e-functions-routing.mjs";

const functionsOnly = process.env.STORE_OS_FUNCTIONS_E2E_ALL_SPECS === "true";

// E2E against the Firebase Emulator — the FULL suite: smoke + responsive +
// theme + firebase + public-catalog. The app is served by `vite dev` with
// VITE_FIREBASE_EMULATOR=true so Auth + Firestore + Storage route to localhost.
// Specs authenticate through the real UI and install test data explicitly via
// emulator REST endpoints; production code never seeds those fixtures.
//
// Each spec file creates ONE browser context in beforeAll and reuses it across
// its tests (Firebase Auth persists to indexedDB, which Playwright's
// storageState does NOT capture), so login + fixtures run once per file/project.
//
// Start the emulator first: `npm run emulators`. Then: `npm run e2e:firebase`
// (which wraps playwright in firebase emulators:exec to auto-start/teardown).
// mobile + desktop projects so responsive assertions run at both viewports.
export default defineConfig({
  testDir: "./e2e",
  // Anchored names so build-smoke.spec.ts (default-config-only) is NOT matched
  // by the "smoke" alternative — it must not run under the emulator config.
  testMatch: getFirebaseTestMatch({ includeAllSpecs: functionsOnly }),
  globalSetup: "./e2e/firebase-global-setup.ts",
  timeout: 40_000,
  // Emulator failures must surface; deterministic fixture setup avoids retries.
  retries: 0,
  fullyParallel: false,
  // One worker: tests mutate shared emulator state and each file's beforeAll
  // wipes + signs up, so everything must run strictly sequentially.
  workers: 1,
  use: {
    baseURL: "http://localhost:5174",
    viewport: { width: 1280, height: 800 },
    actionTimeout: 10_000,
  },
  webServer: {
    command: "VITE_FIREBASE_EMULATOR=true vite --port 5174 --strictPort",
    port: 5174,
    // Never reuse a normal dev server here: it may point at store-os-dev and
    // would make emulator tests mutate or read the shared backend.
    reuseExistingServer: false,
    timeout: 30_000,
  },
  projects: [
    // Mobile viewport-sensitive specs run first.
    {
      name: "mobile",
      testMatch: /(^|\/)(smoke|responsive|theme|purchase-ticket-flow|pricing-strategy|admin-areas|mobile-nav|point-cuts-ux)\.spec\.ts$/,
      use: { viewport: { width: 390, height: 844 } },
    },
    // Desktop: the same viewport-sensitive specs at desktop size.
    {
      name: "desktop",
      testMatch: /(^|\/)(smoke|responsive|theme|purchase-ticket-flow|pricing-strategy|admin-areas|mobile-nav|point-cuts-ux)\.spec\.ts$/,
      use: { viewport: { width: 1280, height: 800 } },
    },
    // firebase.spec + public-catalog.spec: auth/bootstrap + anonymous catalog.
    // Runs last; self-contained (firebase.spec wipes + provisions in beforeAll,
    // public-catalog REST-seeds its own projection). stock-point-dialog seeds
    // its own store in beforeAll and must stay AFTER the wiping specs
    // (alphabetical order within this project guarantees it).
    {
      name: "foundation",
      testMatch: getFoundationTestMatch({ includeAllSpecs: functionsOnly }),
    },
  ],
});
