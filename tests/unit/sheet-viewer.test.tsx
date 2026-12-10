// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as XLSX from "xlsx";
import SheetViewer, { VirtualGrid, fitFreeze, type Grid } from "../../src/viewers/SheetViewer";
import { memorySource } from "../../src/shells/sources";
import type { Detection } from "../../src/core/types";
import {
  edgeOfData,
  offsetIndex,
  parseRangeRef,
  selectionRef,
  selectionStats,
  selectionToHtml,
  selectionToTsv,
  type Selection,
} from "../../src/viewers/sheet/model";

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // @ts-expect-error React act environment flag
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  if (typeof Element.prototype.scrollIntoView !== "function") {
    Element.prototype.scrollIntoView = () => {};
  }
});

const detection: Detection = { kind: "sheet", ext: "xlsx", by: "extension", label: "Excel" };

function selection(r: number, c: number, r2 = r, c2 = c): Selection {
  return { anchor: { r, c }, focus: { r: r2, c: c2 } };
}

function workbookBytes(build: (wb: XLSX.WorkBook) => void): Uint8Array {
  const wb = XLSX.utils.book_new();
  build(wb);
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root;
  act(() => {
    root = createRoot(container);
    root.render(element);
  });
  return {
    container,
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

async function renderSheet(bytes: Uint8Array, name = "book.xlsx", active = true) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <SheetViewer
        source={memorySource(bytes, name)}
        detection={detection}
        onReady={() => {}}
        onOpen={() => {}}
        active={active}
      />,
    );
  });
  for (let i = 0; i < 100 && !container.querySelector(".grid-scroll"); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  return {
    container,
    cleanup() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function cellEl(container: HTMLElement, r: number, c: number): HTMLElement {
  const el = container.querySelector<HTMLElement>(`.cell[data-r="${r}"][data-c="${c}"]`);
  if (!el) throw new Error(`cell ${r}:${c} not rendered`);
  return el;
}

function clickCell(container: HTMLElement, r: number, c: number, shiftKey = false) {
  const target = cellEl(container, r, c);
  act(() => {
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, shiftKey }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
}

function pressKey(container: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  const wrap = container.querySelector(".sheet-grid-wrap") ?? container;
  act(() => {
    wrap.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
  });
}

describe("sheet model helpers", () => {
  it("names cells and ranges like Excel", () => {
    expect(selectionRef(selection(6, 1))).toBe("B7");
    expect(selectionRef(selection(0, 0, 8, 2))).toBe("A1:C9");
    expect(parseRangeRef("B7")).toEqual(selection(6, 1));
    expect(parseRangeRef("$A$1:c9")).toEqual(selection(0, 0, 8, 2));
    expect(parseRangeRef("nope")).toBeUndefined();
  });

  it("binary-searches cumulative offsets", () => {
    const offsets = new Float64Array([0, 24, 48, 72]);
    expect(offsetIndex(offsets, 0)).toBe(0);
    expect(offsetIndex(offsets, 47)).toBe(1);
    expect(offsetIndex(offsets, 48)).toBe(2);
    expect(offsetIndex(offsets, 999)).toBe(3);
  });

  it("jumps to the edge of data like Ctrl+Arrow", () => {
    const values = ["a", "", "", "d"];
    const isEmpty = (_r: number, c: number) => values[c] === "";
    expect(edgeOfData(isEmpty, 1, 4, { r: 0, c: 0 }, 0, 1)).toEqual({ r: 0, c: 3 });
    expect(edgeOfData(isEmpty, 1, 4, { r: 0, c: 3 }, 0, -1)).toEqual({ r: 0, c: 0 });
    const run = ["a", "b", "c", ""];
    expect(edgeOfData((_r, c) => run[c] === "", 1, 4, { r: 0, c: 0 }, 0, 1)).toEqual({ r: 0, c: 2 });
  });

  it("copies a selection as TSV and an HTML table with quoting and escaping", () => {
    const cells: Record<string, string> = { "0:0": "a", "0:1": 'tab\there', "1:0": "<b>", "1:1": 'say "hi"' };
    const get = (r: number, c: number) => cells[`${r}:${c}`] ?? "";
    const bounds = { r0: 0, c0: 0, r1: 1, c1: 1 };
    expect(selectionToTsv(get, bounds)).toBe('a\t"tab\there"\n<b>\t"say ""hi"""');
    expect(selectionToHtml(get, bounds)).toBe(
      '<table><tr><td>a</td><td>tab\there</td></tr><tr><td>&lt;b&gt;</td><td>say "hi"</td></tr></table>',
    );
  });

  it("aggregates only finite numbers", () => {
    const numbers = new Float64Array([1, 2, NaN, 5]);
    expect(selectionStats(numbers, 2, { r0: 0, c0: 0, r1: 1, c1: 1 })).toEqual({
      count: 3,
      sum: 8,
      average: 8 / 3,
    });
  });
});

describe("fitFreeze", () => {
  const offsets = Float64Array.from([0, 24, 48, 72]); // three 24px rows

  it("caps the declared freeze by the grid and the visible viewport", () => {
    expect(fitFreeze(offsets, offsets, { rows: 999, cols: 999 }, 10_000, 10_000, 1)).toEqual({ rows: 3, cols: 3 });
    expect(fitFreeze(offsets, offsets, { rows: 999, cols: 999 }, 48, 48, 1)).toEqual({ rows: 2, cols: 2 });
    expect(fitFreeze(offsets, offsets, { rows: 1, cols: 2 }, 10_000, 10_000, 2)).toEqual({ rows: 1, cols: 2 });
    expect(fitFreeze(offsets, offsets, undefined, 10_000, 10_000, 1)).toEqual({ rows: 0, cols: 0 });
  });
});

describe("VirtualGrid selection, rows, freeze and alignment", () => {
  function grid(overrides: Partial<Grid> = {}): Grid {
    return {
      name: "Sheet1",
      rows: 20,
      cols: 5,
      cell: (r, c) => `${r},${c}`,
      colWidth: () => 100,
      ...overrides,
    };
  }

  it("selects by click, Shift+click and keeps the active cell box", () => {
    const view = mount(<VirtualGrid grid={grid()} />);
    try {
      clickCell(view.container, 1, 1);
      expect(view.container.querySelector('.cell.active[data-r="1"][data-c="1"]')).not.toBeNull();
      expect(view.container.querySelectorAll(".col-head.hl")).toHaveLength(1);
      expect(view.container.querySelectorAll(".row-head.hl")).toHaveLength(1);

      clickCell(view.container, 2, 3, true);
      expect(view.container.querySelectorAll(".cell.selected")).toHaveLength(6);
      expect(view.container.querySelectorAll(".col-head.hl")).toHaveLength(3);
      expect(view.container.querySelectorAll(".row-head.hl")).toHaveLength(2);
    } finally {
      view.unmount();
    }
  });

  it("moves the active cell with arrows, Shift+arrows, Ctrl+Home and Ctrl+End", () => {
    const view = mount(<VirtualGrid grid={grid()} />);
    try {
      clickCell(view.container, 1, 1);
      pressKey(view.container, "ArrowDown");
      expect(view.container.querySelector('.cell.active[data-r="2"][data-c="1"]')).not.toBeNull();
      pressKey(view.container, "ArrowRight", { shiftKey: true });
      expect(view.container.querySelector('.cell.active[data-r="2"][data-c="2"]')).not.toBeNull();
      expect(view.container.querySelectorAll(".cell.selected")).toHaveLength(2);
      pressKey(view.container, "Home", { ctrlKey: true });
      expect(view.container.querySelector('.cell.active[data-r="0"][data-c="0"]')).not.toBeNull();
      pressKey(view.container, "End", { ctrlKey: true });
      expect(view.container.querySelector('.cell.active[data-r="19"][data-c="4"]')).not.toBeNull();
    } finally {
      view.unmount();
    }
  });

  it("renders file row heights and uses the type-based alignment", () => {
    const view = mount(
      <VirtualGrid
        grid={grid({
          rows: 2,
          rowHeight: (r) => (r === 0 ? 48 : 24),
          align: (r, c) => (r === 0 && c === 1 ? "right" : undefined),
        })}
      />,
    );
    try {
      expect(cellEl(view.container, 1, 0).style.top).toBe("48px");
      expect(cellEl(view.container, 0, 1).className).toContain("num");
    } finally {
      view.unmount();
    }
  });

  it("renders frozen rows and columns from the file", () => {
    const view = mount(<VirtualGrid grid={grid({ freeze: { rows: 1, cols: 1 } })} />);
    try {
      expect(view.container.querySelector(".grid-frozen-top")).not.toBeNull();
      expect(view.container.querySelector(".grid-frozen-left")).not.toBeNull();
      expect(view.container.querySelector(".grid-frozen-corner")).not.toBeNull();
      expect(view.container.querySelector(".grid-cols-frozen")).not.toBeNull();
      expect(view.container.querySelector(".grid-rows-frozen")).not.toBeNull();
    } finally {
      view.unmount();
    }
  });

  it("sizes the frozen row labels so they survive scrolling down and right", () => {
    const view = mount(<VirtualGrid grid={grid({ freeze: { rows: 2, cols: 1 } })} />);
    try {
      const scrollEl = view.container.querySelector(".grid-scroll") as HTMLDivElement;
      act(() => {
        Object.defineProperty(scrollEl, "scrollTop", { value: 240, configurable: true });
        Object.defineProperty(scrollEl, "scrollLeft", { value: 130, configurable: true });
        scrollEl.dispatchEvent(new Event("scroll"));
      });

      const frozenRows = view.container.querySelector<HTMLElement>(".grid-rows-frozen")!;
      expect(frozenRows).not.toBeNull();
      expect(frozenRows.style.height).toBe("48px"); // 2 rows × 24px
      expect(frozenRows.style.width).toBe("56px");
      expect(frozenRows.style.top).toBe("264px"); // pin below the header, compensated for scrollTop
      expect(frozenRows.style.left).toBe("130px"); // compensated for scrollLeft
      const labels = frozenRows.querySelectorAll<HTMLElement>(".row-head");
      expect(labels).toHaveLength(2);
      expect(labels[0]!.style.top).toBe("0px");
      expect(labels[1]!.style.top).toBe("24px");

      const frozenCols = view.container.querySelector<HTMLElement>(".grid-cols-frozen")!;
      expect(frozenCols.style.width).toBe("100px");
      expect(frozenCols.style.height).toBe("24px");
    } finally {
      view.unmount();
    }
  });

  it("keeps huge frozen panes to a bounded number of rendered cells", () => {
    let opened = 0;
    const view = mount(
      <VirtualGrid
        grid={grid({
          rows: 100_000,
          cols: 16_384,
          freeze: { rows: 100_000, cols: 16_384 },
          cell: () => {
            if (++opened > 5_000) throw new Error("frozen panes are not clamped");
            return "";
          },
        })}
      />,
    );
    try {
      expect(opened).toBeLessThan(5_000);
      expect(view.container.querySelectorAll(".cell").length).toBeLessThan(5_000);
      expect(
        view.container.querySelectorAll(".grid-rows-frozen .row-head").length,
      ).toBeLessThanOrEqual(100);
      expect(
        view.container.querySelectorAll(".grid-cols-frozen .col-head").length,
      ).toBeLessThanOrEqual(30);
    } finally {
      view.unmount();
    }
  });
});

describe("SheetViewer formula bar, copy, status and find", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("shows the name box, the formula and the selection aggregates, and copies TSV", async () => {
    const bytes = workbookBytes((wb) => {
      const ws = XLSX.utils.aoa_to_sheet([
        [1, 2],
        [3, 4],
      ]);
      ws["!ref"] = "A1:B3";
      ws.A3 = { t: "n", f: "SUM(A1:B2)", v: 10 };
      XLSX.utils.book_append_sheet(wb, ws, "Numbers");
    });
    const view = await renderSheet(bytes);
    try {
      clickCell(view.container, 0, 0);
      const nameBox = view.container.querySelector<HTMLInputElement>('input[aria-label="Name box"]')!;
      expect(nameBox.value).toBe("A1");
      expect(view.container.querySelector<HTMLInputElement>('input[aria-label="Formula bar"]')!.value).toBe("1");

      clickCell(view.container, 0, 1, true);
      expect(nameBox.value).toBe("A1:B1");
      expect(view.container.querySelector(".sheet-status")!.textContent).toContain("Count 2");
      expect(view.container.querySelector(".sheet-status")!.textContent).toContain("Sum 3");
      expect(view.container.querySelector(".sheet-status")!.textContent).toContain("Average 1.5");

      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      pressKey(view.container, "c", { ctrlKey: true });
      await act(async () => {
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith("1\t2");

      clickCell(view.container, 2, 0);
      expect(nameBox.value).toBe("A3");
      expect(view.container.querySelector<HTMLInputElement>('input[aria-label="Formula bar"]')!.value).toBe(
        "=SUM(A1:B2)",
      );
      expect(view.container.querySelector(".sheet-status")!.textContent).toContain("Sum 10");
    } finally {
      view.cleanup();
    }
  });

  it("selects a dragged range and updates the status bar aggregates", async () => {
    const bytes = workbookBytes((wb) => {
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
        [1, 2],
        [3, 4],
      ]), "Numbers");
    });
    const view = await renderSheet(bytes);
    try {
      const start = cellEl(view.container, 0, 0);
      const end = cellEl(view.container, 1, 1);
      act(() => {
        start.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
        end.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
        window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });

      expect(view.container.querySelector<HTMLInputElement>('input[aria-label="Name box"]')!.value).toBe("A1:B2");
      expect(view.container.querySelectorAll(".cell.selected")).toHaveLength(4);
      const status = view.container.querySelector(".sheet-status")!.textContent!;
      expect(status).toContain("Count 4");
      expect(status).toContain("Sum 10");
      expect(status).toContain("Average 2.5");
    } finally {
      view.cleanup();
    }
  });

  it("ignores grid and find shortcuts while the viewer is inactive", async () => {
    const bytes = workbookBytes((wb) => {
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
        [1, 2],
        [3, 4],
      ]), "Numbers");
    });
    const view = await renderSheet(bytes, "book.xlsx", false);
    try {
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
      });
      expect(view.container.querySelector('input[aria-label="Find"]')).toBeNull();

      const wrap = view.container.querySelector(".sheet-grid-wrap") as HTMLElement;
      act(() => {
        wrap.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });
      expect(view.container.querySelector('.cell.active[data-r="0"][data-c="0"]')).not.toBeNull();

      act(() => {
        cellEl(view.container, 1, 1).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
        window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });
      expect(view.container.querySelector<HTMLInputElement>('input[aria-label="Name box"]')!.value).toBe("A1");
    } finally {
      view.cleanup();
    }
  });

  it("finds a value, scrolls to it and switches sheets when All sheets is on", async () => {
    const bytes = workbookBytes((wb) => {
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["alpha", 1]]), "First");
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["beta", "needle"]]), "Second");
    });
    const view = await renderSheet(bytes);
    try {
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
      });
      const input = view.container.querySelector<HTMLInputElement>('input[aria-label="Find"]')!;
      expect(input).not.toBeNull();

      act(() => {
        input.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "alpha");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 250));
      });
      expect(view.container.querySelector(".uv-find-count")!.textContent).toBe("1 of 1");
      expect(view.container.querySelector('.cell.find-current[data-r="0"][data-c="0"]')).not.toBeNull();

      const all = view.container.querySelector<HTMLInputElement>(".sheet-find-all input")!;
      act(() => all.click());
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "needle");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 250));
      });
      expect(view.container.querySelector(".uv-find-count")!.textContent).toBe("1 of 1");
      expect(view.container.querySelector('.sheet-tabs button[aria-selected="true"]')!.textContent).toBe("Second");
      expect(view.container.querySelector('.cell.find-current[data-r="0"][data-c="1"]')).not.toBeNull();

      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "missing-value");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 250));
      });
      expect(view.container.querySelector(".uv-find-count")!.textContent).toBe("0 of 0");
      expect(view.container.querySelector(".sheet-status")!.textContent).toContain("No matches");
    } finally {
      view.cleanup();
    }
  }, 15_000);
});
