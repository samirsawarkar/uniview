import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// jsdom cannot paint, so the frozen-pane paint order is checked in the stylesheet itself.
const css = readFileSync("src/viewers/sheet/sheet.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function zIndex(selector: string): number {
  let value: number | undefined;
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = rule[1]!.split(",").map((s) => s.trim());
    if (!selectors.includes(selector)) continue;
    const z = /(?:^|;)\s*z-index\s*:\s*(-?\d+)/.exec(rule[2]!);
    if (z) value = Number(z[1]);
  }
  if (value === undefined) throw new Error(`sheet.css has no z-index for ${selector}`);
  return value;
}

describe("sheet frozen pane paint order", () => {
  it("paints label strips above frozen cells and the corner above the labels", () => {
    const bodyCells = 0; // .grid-cells/.cell paint in document order (z-index auto)
    const frozenTop = zIndex(".grid-frozen-top");
    const frozenLeft = zIndex(".grid-frozen-left");
    const frozenCorner = zIndex(".grid-frozen-corner");
    const colLabels = zIndex(".grid-cols-frozen");
    const rowLabels = zIndex(".grid-rows-frozen");
    const corner = zIndex(".sheet-viewer .grid-corner");

    expect(Math.min(frozenTop, frozenLeft, frozenCorner)).toBeGreaterThan(bodyCells);
    expect(Math.min(colLabels, rowLabels)).toBeGreaterThan(Math.max(frozenTop, frozenLeft, frozenCorner));
    expect(corner).toBeGreaterThan(Math.max(colLabels, rowLabels));
  });
});
