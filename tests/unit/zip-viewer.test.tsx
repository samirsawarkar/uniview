import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { strToU8, zipSync } from "fflate";
import ZipViewer, { readBoundedFromSource } from "../../src/viewers/ZipViewer";
import { TooLargeError } from "../../src/core/errors";
import { detect } from "../../src/core/detect";
import { MAX_PACKAGE_BYTES, MAX_SHOWN_NAME, MAX_TREE_DEPTH } from "../../src/core/zip";
import type { Detection, FileSource } from "../../src/core/types";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls = vi.hoisted(() => ({ multiReads: [] as Array<{ count: number; budget: number | undefined }>, checkedReads: 0 }));

vi.mock("../../src/core/zip", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/zip")>();
  return {
    ...actual,
    readZipEntriesFromSource: (
      source: Parameters<typeof actual.readZipEntriesFromSource>[0],
      entries: Parameters<typeof actual.readZipEntriesFromSource>[1],
      budget?: number,
      signal?: AbortSignal,
    ) => {
      calls.multiReads.push({ count: entries.length, budget });
      return actual.readZipEntriesFromSource(source, entries, budget, signal);
    },
  };
});

vi.mock("../../src/viewers/common", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/viewers/common")>();
  return {
    ...actual,
    readAllChecked: (source: Parameters<typeof actual.readAllChecked>[0], signal: AbortSignal, limit?: number) => {
      calls.checkedReads++;
      return actual.readAllChecked(source, signal, limit);
    },
  };
});

const DETECTION: Detection = { kind: "zip", label: "ZIP archive", ext: "zip", by: "signature" };

function sampleZip(): Uint8Array {
  return zipSync({
    "img.png": strToU8("png"),
    "root.txt": strToU8("root"),
    "docs/a.txt": strToU8("alpha"),
    "docs/b.txt": strToU8("beta beta"),
    "docs/deep/c.txt": strToU8("gamma"),
    "empty/": new Uint8Array(0),
  });
}

interface RangeSource extends FileSource {
  calls: [number, number][];
}

/** A source that can only be read by range: readAll proves laziness by failing. */
function rangeSource(bytes: Uint8Array, name = "sample.zip", path?: string): RangeSource {
  const calls: [number, number][] = [];
  return {
    id: `zip-${name}`,
    name,
    size: bytes.byteLength,
    path,
    readAll: async () => {
      throw new Error("readAll must not be used when the size is known");
    },
    readRange: async (start, end) => {
      calls.push([start, end]);
      return bytes.slice(start, end).buffer as ArrayBuffer;
    },
    url: async () => "blob:zip",
    release() {},
    calls,
  };
}

/** A source whose size the shell does not know; the viewer must fall back to one full read. */
function fullSource(bytes: Uint8Array, name = "sample.zip"): FileSource {
  return {
    id: "zip-full",
    name,
    size: -1,
    readAll: async () => bytes.slice().buffer as ArrayBuffer,
    readRange: async (start, end) => bytes.slice(start, end).buffer as ArrayBuffer,
    url: async () => "blob:zip",
    release() {},
  };
}

/** Rewrite fields of one central-directory entry. */
function patchCentral(zip: Uint8Array, name: string, patch: (v: DataView, at: number) => void): Uint8Array {
  const b = zip.slice();
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = strToU8(name);
  for (let i = 0; i + 46 <= b.length; i++) {
    if (v.getUint32(i, true) !== 0x02014b50) continue;
    if (v.getUint16(i + 28, true) !== n.length) continue;
    let same = true;
    for (let k = 0; k < n.length; k++) if (b[i + 46 + k] !== n[k]) { same = false; break; }
    if (same) patch(v, i);
  }
  return b;
}

describe("ZipViewer", () => {
  let container: HTMLDivElement;
  let root: Root;
  let opened: FileSource[];
  let ready: boolean;

  const grid = () => container.querySelector<HTMLElement>('[data-testid="zip-table"]');
  const rows = () => Array.from(container.querySelectorAll<HTMLElement>('[role="row"][aria-rowindex]'));
  const names = () =>
    rows().map((row) => row.querySelector<HTMLElement>(".uv-zip-label")?.textContent ?? "");
  const rowNamed = (name: string) => rows().find((row) => row.querySelector<HTMLElement>(".uv-zip-label")?.textContent === name);
  const crumbs = () =>
    Array.from(container.querySelectorAll<HTMLElement>('nav[aria-label="Folder path"] button')).map((b) => b.textContent);
  const byText = (text: string) =>
    Array.from(container.querySelectorAll<HTMLElement>("button")).find((b) => b.textContent?.trim() === text);

  function key(k: string, init: KeyboardEventInit = {}, target: Element | null = grid()) {
    act(() => {
      (target ?? container).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
    });
  }

  function click(el: Element, init: MouseEventInit = {}) {
    act(() => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
    });
  }

  function dblclick(el: Element) {
    act(() => {
      el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
  }

  function typeFilter(value: string) {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter files"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function tick(ms = 10) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  }

  async function render(source: FileSource, extra: Partial<ComponentProps<typeof ZipViewer>> = {}) {
    await act(async () => {
      root.render(
        <ZipViewer
          source={source}
          detection={DETECTION}
          onReady={() => {
            ready = true;
          }}
          onOpen={(files) => opened.push(...files)}
          {...extra}
        />,
      );
    });
    for (let i = 0; i < 100 && (!grid() || !ready); i++) await tick(5);
    if (!grid()) throw new Error("ZipViewer did not finish loading");
    return grid()!;
  }

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    opened = [];
    ready = false;
    calls.multiReads.length = 0;
    calls.checkedReads = 0;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("lists the current folder with folders first and builds the folder tree", async () => {
    await render(rangeSource(sampleZip()));
    expect(names()).toEqual(["docs", "empty", "img.png", "root.txt"]);
    const tree = container.querySelector('[role="tree"]')!;
    expect(tree.textContent).toContain("docs");
    expect(tree.textContent).not.toContain("deep");
    click(tree.querySelector('button[aria-label="Expand folder"]')!);
    expect(tree.textContent).toContain("deep");
    expect(container.textContent).toContain("5 files");
    expect(ready).toBe(true);
  });

  it("navigates into a folder by double-click and back up with Backspace", async () => {
    await render(rangeSource(sampleZip()));
    dblclick(rowNamed("docs")!);
    expect(names()).toEqual(["deep", "a.txt", "b.txt"]);
    expect(crumbs()).toEqual(["sample.zip", "docs"]);
    key("Backspace");
    expect(names()).toEqual(["docs", "empty", "img.png", "root.txt"]);
    expect(crumbs()).toEqual(["sample.zip"]);
  });

  it("sorts by column, keeps folders first, and remembers the sort per archive path", async () => {
    const bytes = sampleZip();
    await render(rangeSource(bytes, "sample.zip", "C:\\work\\sample.zip"));
    const size = container.querySelector<HTMLElement>('[data-sort="size"]')!;
    click(size);
    expect(names()).toEqual(["docs", "empty", "img.png", "root.txt"]);
    expect(size.closest('[role="columnheader"]')!.getAttribute("aria-sort")).toBe("ascending");
    click(size);
    expect(names()).toEqual(["empty", "docs", "root.txt", "img.png"]);
    expect(size.closest('[role="columnheader"]')!.getAttribute("aria-sort")).toBe("descending");

    act(() => root.unmount());
    root = createRoot(container);
    opened = [];
    await render(rangeSource(bytes, "sample.zip", "C:\\work\\sample.zip"));
    const sizeAgain = container.querySelector<HTMLElement>('[data-sort="size"]')!;
    expect(sizeAgain.closest('[role="columnheader"]')!.getAttribute("aria-sort")).toBe("descending");
    expect(names()).toEqual(["empty", "docs", "root.txt", "img.png"]);
  });

  it("lets Enter activate a sort header instead of opening the focused file", async () => {
    const g = await render(rangeSource(sampleZip()));
    act(() => g.focus());
    key("End");
    const size = container.querySelector<HTMLElement>('[data-sort="size"]')!;
    act(() => size.focus());
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => {
      size.dispatchEvent(enter);
    });
    // The button keeps its native activation; the grid must not swallow Enter.
    expect(enter.defaultPrevented).toBe(false);
    await tick();
    expect(opened).toEqual([]);
    // Browsers turn Enter on a button into a click, which sorts.
    click(size);
    expect(size.closest('[role="columnheader"]')!.getAttribute("aria-sort")).toBe("ascending");
  });

  it("moves the selection with the keyboard and selects all with Ctrl+A", async () => {
    const g = await render(rangeSource(sampleZip()));
    act(() => g.focus());
    key("ArrowDown");
    expect(rows()[0]!.getAttribute("aria-selected")).toBe("true");
    key("ArrowDown");
    expect(rows()[1]!.getAttribute("aria-selected")).toBe("true");
    expect(rows()[0]!.getAttribute("aria-selected")).toBe("false");
    key("End");
    expect(rows().at(-1)!.getAttribute("aria-selected")).toBe("true");
    key("Home");
    expect(rows()[0]!.getAttribute("aria-selected")).toBe("true");
    key("a", { ctrlKey: true });
    expect(rows().every((row) => row.getAttribute("aria-selected") === "true")).toBe(true);
  });

  it("opens folders with Enter, opens files in a new tab, and walks up with Backspace", async () => {
    const g = await render(rangeSource(sampleZip()));
    act(() => g.focus());
    key("Enter");
    expect(names()).toEqual(["deep", "a.txt", "b.txt"]);
    key("ArrowDown");
    key("ArrowDown");
    key("Enter");
    await tick();
    expect(opened.map((file) => file.name)).toEqual(["a.txt"]);
    const bytes = await opened[0]!.readAll();
    expect(new TextDecoder().decode(bytes)).toBe("alpha");
    key("Backspace");
    expect(names()).toEqual(["docs", "empty", "img.png", "root.txt"]);
  });

  it("reads several selected entries under one shared package budget", async () => {
    const g = await render(rangeSource(sampleZip()));
    act(() => g.focus());
    key("a", { ctrlKey: true });
    key("Enter");
    await tick();
    expect(opened.map((file) => file.name).sort()).toEqual(["img.png", "root.txt"]);
    expect(calls.multiReads).toEqual([{ count: 2, budget: MAX_PACKAGE_BYTES }]);
  });

  it("multi-selects with Click, Ctrl+Click and Shift+Click", async () => {
    await render(rangeSource(sampleZip()));
    click(rows()[2]!);
    expect(rows()[2]!.getAttribute("aria-selected")).toBe("true");
    click(rows()[3]!, { ctrlKey: true });
    expect(rows()[2]!.getAttribute("aria-selected")).toBe("true");
    expect(rows()[3]!.getAttribute("aria-selected")).toBe("true");
    click(rows()[0]!, { shiftKey: true });
    expect(rows().every((row) => row.getAttribute("aria-selected") === "true")).toBe(true);
    click(rows()[1]!);
    expect(rows()[1]!.getAttribute("aria-selected")).toBe("true");
    expect(rows()[0]!.getAttribute("aria-selected")).toBe("false");
  });

  it("filters on the full internal path, shows match counts, and clears with Escape", async () => {
    await render(rangeSource(sampleZip()));
    typeFilter("a.txt");
    expect(names()).toEqual(["docs/a.txt"]);
    expect(container.querySelector(".uv-zip-matches")!.textContent).toBe("1 of 5 matches");
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter files"]')!;
    key("Escape", {}, input);
    expect(names()).toEqual(["docs", "empty", "img.png", "root.txt"]);
  });

  it("focuses the filter with Ctrl+F", async () => {
    const g = await render(rangeSource(sampleZip()));
    act(() => g.focus());
    key("f", { ctrlKey: true });
    expect(document.activeElement).toBe(container.querySelector('input[aria-label="Filter files"]'));
  });

  it("shows name, size, packed, modified and CRC columns and a details summary", async () => {
    let bytes = sampleZip();
    bytes = patchCentral(bytes, "root.txt", (v, at) => {
      v.setUint16(at + 12, (14 << 11) | (5 << 5), true);
      v.setUint16(at + 14, ((2024 - 1980) << 9) | (5 << 5) | 17, true);
      v.setUint32(at + 16, 0x11223344, true);
    });
    await render(rangeSource(bytes));
    const row = rowNamed("root.txt")!;
    expect(row.textContent).toContain("11223344");
    expect(row.textContent).toContain("2024-05-17 14:05");
    click(byText("Details")!);
    const info = container.querySelector<HTMLElement>('[data-testid="zip-info"]')!;
    expect(info.textContent).toContain("Deflate");
    expect(info.textContent).toMatch(/ratio/i);
    expect(info.textContent).toContain("Entries");
    expect(info.textContent).toContain("6");
  });

  it("shows the valid zero CRC of an empty file instead of hiding it", async () => {
    await render(rangeSource(zipSync({ "zero.txt": new Uint8Array(0) })));
    expect(rowNamed("zero.txt")!.textContent).toContain("00000000");
  });

  it("lists a large archive lazily and virtualises the rows", async () => {
    const files: Record<string, [Uint8Array, { level: 0 }]> = {};
    for (let i = 0; i < 1000; i++) files[`f${String(i).padStart(4, "0")}.txt`] = [strToU8("x"), { level: 0 }];
    files["padding.bin"] = [new Uint8Array(300_000), { level: 0 }];
    const big = zipSync(files);
    const source = rangeSource(big, "big.zip");
    const g = await render(source);
    // readAll would have thrown; the listing came from ranges only.
    const read = source.calls.reduce((n, [start, end]) => n + (end - start), 0);
    expect(read).toBeLessThan(big.byteLength / 2);
    expect(names()[0]).toBe("f0000.txt");
    expect(rows().length).toBeLessThan(1000);
    expect(rows().some((row) => row.textContent?.includes("padding.bin"))).toBe(false);
    act(() => g.focus());
    key("End");
    expect(rows().some((row) => row.textContent?.includes("padding.bin"))).toBe(true);
  });

  it("opens an archive with a 60 KB name in a bounded tree instead of hanging", async () => {
    const bytes = zipSync({ [`${"a/".repeat(30_000)}x`]: strToU8("deep") });
    // Warm the renderer once so the measurement is the archive, not jsdom's first mount.
    await render(rangeSource(sampleZip()));
    act(() => root.unmount());
    root = createRoot(container);
    const started = performance.now();
    await render(rangeSource(bytes, "hostile.zip"));
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(300);
    const tree = container.querySelector<HTMLElement>('[role="tree"]')!;
    // Expanding all the way down stops at the depth cap: one node per level, never thousands.
    for (let i = 0; i < 200; i++) {
      const chevron = tree.querySelector('button[aria-label="Expand folder"]');
      if (!chevron) break;
      click(chevron);
    }
    const nodes = tree.querySelectorAll('[role="treeitem"]');
    expect(nodes.length).toBeLessThanOrEqual(MAX_TREE_DEPTH + 1);
    expect(nodes[nodes.length - 1]!.querySelector(".uv-zip-tree-count")!.textContent).toBe("1");
    // The deepest shown folder holds the file, shown flattened under its capped full name.
    const deepest = nodes[nodes.length - 1]!.querySelector<HTMLElement>(".uv-zip-tree-label")!;
    click(deepest);
    expect(names()).toHaveLength(1);
    expect(names()[0]!.length).toBeLessThanOrEqual(MAX_SHOWN_NAME + 1);
    expect(names()[0]!.endsWith("…")).toBe(true);
    // Extraction still uses the raw name, so the file opens with its real leaf.
    dblclick(rows()[0]!);
    await tick();
    expect(opened.map((file) => file.name)).toEqual(["x"]);
    expect(new TextDecoder().decode(await opened[0]!.readAll())).toBe("deep");
  }, 60_000);

  it("opens 50,000 entries at depth 20 within the time bound", async () => {
    const prefix = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("/");
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 50_000; i++) files[`${prefix}/f${i}.txt`] = strToU8("x");
    const bytes = zipSync(files, { level: 0 });
    const started = performance.now();
    await render(rangeSource(bytes, "wide.zip"));
    expect(performance.now() - started).toBeLessThan(2000);
    const tree = container.querySelector<HTMLElement>('[role="tree"]')!;
    expect(tree.textContent).toContain("l1");
    expect(tree.textContent).toContain("50000");
    expect(container.textContent).toContain("50000 files");
    expect(names()).toEqual(["l1"]);
  }, 60_000);

  it("falls back to a checked full read when the shell does not know the size", async () => {
    await render(fullSource(sampleZip()));
    expect(names()).toEqual(["docs", "empty", "img.png", "root.txt"]);
  });

  it("opens a nested archive as another archive", async () => {
    const inner = zipSync({ "note.txt": strToU8("inside") });
    await render(rangeSource(zipSync({ "inner.zip": inner, "readme.txt": strToU8("outer") })));
    dblclick(rowNamed("inner.zip")!);
    await tick();
    expect(opened).toHaveLength(1);
    const bytes = new Uint8Array(await opened[0]!.readAll());
    expect(detect("inner.zip", bytes)).toMatchObject({ kind: "zip" });
  });

  it("saves the selected file as a download", async () => {
    const created: string[] = [];
    const clicked: string[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = ((blob: Blob) => {
      created.push(blob.size.toString());
      return "blob:test";
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
    HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) {
      clicked.push(this.download);
    };
    try {
      await render(rangeSource(sampleZip()));
      click(rows()[3]!);
      click(byText("Save")!);
      await tick();
      expect(clicked).toEqual(["root.txt"]);
      expect(created).toEqual(["4"]);
    } finally {
      HTMLAnchorElement.prototype.click = originalClick;
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

  it("aborts reading an unknown-size source once it exceeds the limit", async () => {
    let reads = 0;
    const unknownSize: FileSource = {
      id: "unknown-oversized",
      name: "huge.zip",
      size: -1,
      readAll: async () => {
        throw new Error("readAll must not be called for unknown-size sources");
      },
      readRange: async (start, end) => {
        reads++;
        return new ArrayBuffer(end - start);
      },
      url: async () => "blob:huge",
      release() {},
    };
    await expect(readBoundedFromSource(unknownSize, new AbortController().signal, 1024)).rejects.toThrow(TooLargeError);
    expect(reads).toBe(1);
  });
});
