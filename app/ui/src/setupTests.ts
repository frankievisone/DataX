import "@testing-library/jest-dom/vitest";

// jsdom has no layout: give elements a size so the virtualized results table renders rows.
Element.prototype.getBoundingClientRect = function () {
  return { x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 1000, width: 1000, height: 600, toJSON: () => ({}) } as DOMRect;
};
for (const [prop, v] of [["offsetHeight", 600], ["offsetWidth", 1000], ["clientHeight", 600], ["clientWidth", 1000]] as const) {
  Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get: () => v });
}

// The tests read the big count, so ask for reduced motion: numbers land at once, no roll.
window.matchMedia = ((q: string) => ({
  matches: q.includes("reduce"), media: q, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
})) as typeof window.matchMedia;

// Busy machines (CI, a build running beside the tests) need longer than the default second.
import { configure } from "@testing-library/react";
configure({ asyncUtilTimeout: 5000 });
