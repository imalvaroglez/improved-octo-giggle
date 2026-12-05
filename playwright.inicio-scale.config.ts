import { defineConfig } from "@playwright/test";

// Optional manual benchmark. It is deliberately outside the mandatory e2e
// config: these timings are investigative, not a regression gate for every PR.
export default defineConfig({
  testDir: "./e2e",
  testMatch: /(^|\/)inicio-scale\.spec\.ts$/,
  globalSetup: "./e2e/firebase-global-setup.ts",
  timeout: 180_000,
  retries: 0,
  fullyParallel: false,
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:5182",
    viewport: { width: 1280, height: 800 },
  },
  webServer: {
    command: "npm run build && npm run preview -- --host 127.0.0.1 --port 5182 --strictPort",
    port: 5182,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      VITE_FIREBASE_API_KEY: "emulator-only-placeholder",
      VITE_FIREBASE_AUTH_DOMAIN: "store-os-dev.firebaseapp.com",
      VITE_FIREBASE_PROJECT_ID: "store-os-dev",
      VITE_FIREBASE_STORAGE_BUCKET: "store-os-dev.firebasestorage.app",
      VITE_FIREBASE_SENDER_ID: "000000000000",
      VITE_FIREBASE_APP_ID: "1:000000000000:web:0000000000000000000000",
      VITE_FIREBASE_EMULATOR: "true",
      VITE_FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:28400",
      VITE_FIREBASE_FIRESTORE_EMULATOR_HOST: "127.0.0.1:28401",
    },
  },
});
