import "@testing-library/jest-dom/vitest";
import { configure } from "@testing-library/dom";

// Node 25+ exposes a configurable global `localStorage` getter that returns
// undefined unless its CLI flag is enabled. Vitest consequently skips
// replacing the jsdom window property; bind the browser storage explicitly in
// jsdom tests instead of depending on a Node runtime flag.
const jsdomWindow = (globalThis as typeof globalThis & { jsdom?: { window?: Window } }).jsdom?.window;
if (jsdomWindow && typeof globalThis.localStorage === "undefined") {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: jsdomWindow.localStorage,
    writable: true,
  });
}

// #252: CI runners settle async re-renders slower than a laptop; the 1s
// default timed out a legitimate wait (measured 1073 ms). A generous global
// async timeout removes the whole flaky family without weakening a single
// assertion — failing tests just take longer to fail.
configure({ asyncUtilTimeout: 5000 });
