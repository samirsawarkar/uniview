import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import JsonViewer from "../../src/viewers/JsonViewer";
import { MAX_ROWS, flattenJson, parseJsonText } from "../../src/viewers/json-tree";
import type { FileSource } from "../../src/core/types";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeSource(text: string, name = "test.json"): FileSource {
  const bytes = new TextEncoder().encode(text);
  return {
    id: name,
    name,
    size: bytes.byteLength,
    readAll: async () => bytes.slice().buffer as ArrayBuffer,
    readRange: async (start: number, end: number) => bytes.slice(start, end).buffer as ArrayBuffer,
    url: async () => "",
    release: () => {},
  };
}

function setInputValue(el: HTMLInputElement, value: string) {
  const win = el.ownerDocument.defaultView ?? window;
  const set = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  if (set) set.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/** A stand-in for the parse worker: answers, errors, or never answers, and records termination. */
function stubWorker(behaviour: "answer" | "error" | "silent") {
  class FakeWorker {
    static instances: FakeWorker[] = [];
    onmessage: ((e: MessageEvent) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    terminated = false;
    constructor(_url: string | URL, _opts?: WorkerOptions) {
      FakeWorker.instances.push(this);
    }
    postMessage(msg: { id: number; text: string }) {
      if (behaviour === "silent") return;
      queueMicrotask(() => {
        if (this.terminated) return;
        if (behaviour === "error") {
          this.onerror?.(new Error("worker blew up"));
          return;
        }
        const parse = parseJsonText(msg.text);
        if (parse.ok) {
          const flat = flattenJson(parse.value);
          this.onmessage?.({
            data: { id: msg.id, ok: true, rows: flat.rows, truncated: flat.truncated, note: parse.note },
          } as MessageEvent);
        } else {
          this.onmessage?.({ data: { id: msg.id, ok: false, error: parse.error } } as MessageEvent);
        }
      });
    }
    terminate() {
      this.terminated = true;
    }
  }
  vi.stubGlobal("Worker", FakeWorker);
  return FakeWorker;
}

const BIG = () => `{"pad":"${"x".repeat(1024 * 1024 + 50)}"}`;

describe("JsonViewer", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function mount(text: string, name = "test.json") {
    await act(async () => {
      root.render(
        <JsonViewer
          source={makeSource(text, name)}
          detection={{ kind: "json", ext: "json", by: "extension", label: "JSON" }}
          onOpen={() => {}}
          onReady={() => {}}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
  }

  const rows = () => Array.from(container.querySelectorAll<HTMLElement>(".json-row"));
  const byPath = (path: string) => container.querySelector<HTMLElement>(`.json-row[data-path="${path}"]`);
  const paths = () => rows().map((el) => el.dataset.path);
  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label) as HTMLButtonElement | undefined;
  const tree = () => container.querySelector('[role="tree"]')!;
  const toolbarText = () => container.querySelector('[role="toolbar"]')!.textContent ?? "";
  const footerText = () => container.querySelector(".json-footer")?.textContent ?? "";
  const matchLabel = () => container.querySelector('[data-testid="json-match-count"]')?.textContent ?? "";
  const rawText = () => container.querySelector('[data-testid="text-content"]')?.textContent ?? "";
  const press = async (key: string, on: Element = tree(), shiftKey = false) => {
    await act(async () => {
      on.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true }));
    });
  };
  const click = async (el: Element) => {
    await act(async () => {
      (el as HTMLElement).click();
    });
  };

  it("renders a tree with one row per node and collapsed summaries", async () => {
    await mount('{"a":1,"b":[true,null],"c":{"d":2}}');
    expect(paths()).toEqual(["$", "$.a", "$.b", "$.b[0]", "$.b[1]", "$.c", "$.c.d"]);
    expect(byPath("$.b[0]")!.textContent).toContain("true");
    expect(container.querySelector('[role="tree"]')).not.toBeNull();

    await click(container.querySelector('[data-path="$.b"] .json-caret')!);
    expect(paths()).toEqual(["$", "$.a", "$.b", "$.c", "$.c.d"]);
    expect(byPath("$.b")!.textContent).toContain("2 items");
  });

  it("shows the current match of the total matches and clears on Esc", async () => {
    await mount('{"name":"alpha","list":[1,22],"nested":{"alpha":true}}');
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter JSON"]')!;
    await act(async () => setInputValue(input, "alpha"));
    expect(paths()).toEqual(["$", "$.name", "$.nested", "$.nested.alpha"]);
    // 2 matches in the document, and the current one is the first — not "2 of 7 rows".
    expect(matchLabel()).toBe("1 of 2");
    expect(byPath("$.name")!.className).toContain("current");
    await press("Escape", input);
    expect(rows()).toHaveLength(7);
    expect(container.querySelector('[data-testid="json-match-count"]')).toBeNull();
  });

  it("steps matches with Enter / Shift+Enter and F3 / Shift+F3, opening the path to each", async () => {
    // Depth 3 is below the default expansion, so the matches are only visible via the filter.
    await mount('{"a":{"b":{"c":"hit-1"}},"z":{"c":"hit-2"}}');
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter JSON"]')!;
    await act(async () => setInputValue(input, "hit-"));
    expect(paths()).toEqual(["$", "$.a", "$.a.b", "$.a.b.c", "$.z", "$.z.c"]);
    expect(matchLabel()).toBe("1 of 2");

    await press("Enter", input);
    expect(matchLabel()).toBe("1 of 2");
    expect(footerText()).toContain("Path: $.a.b.c");

    await press("F3");
    expect(matchLabel()).toBe("2 of 2");
    expect(footerText()).toContain("Path: $.z.c");
    expect(byPath("$.z.c")!.className).toContain("current");

    await press("F3");
    expect(matchLabel()).toBe("1 of 2");

    await press("F3", tree(), true);
    expect(matchLabel()).toBe("2 of 2");
    await press("Enter", tree(), true);
    expect(matchLabel()).toBe("1 of 2");

    // Jumping expanded the ancestors: they survive clearing the filter.
    await press("Escape", input);
    expect(rows()).toHaveLength(6);
    expect(byPath("$.a.b.c")).not.toBeNull();
    expect(byPath("$.z.c")).not.toBeNull();
  });

  it("scrolls the current match into view in a virtualised tree", async () => {
    const items = Array.from({ length: 3_000 }, (_, i) => ({ id: i, name: `item-${i}` }));
    await mount(JSON.stringify(items), "many.json");
    expect(byPath("$[2999].name")).toBeNull();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter JSON"]')!;
    await act(async () => setInputValue(input, "item-2999"));
    await press("Enter", input);
    expect(matchLabel()).toBe("1 of 1");
    expect(byPath("$[2999].name")).not.toBeNull();
  });

  it("expands all, collapses all and collapses to a level", async () => {
    await mount('{"a":{"b":1},"c":2}');
    await click(button("Collapse all")!);
    expect(paths()).toEqual(["$"]);
    await click(button("Expand all")!);
    expect(paths()).toEqual(["$", "$.a", "$.a.b", "$.c"]);

    const level = container.querySelector<HTMLSelectElement>('select[aria-label="Collapse to level"]')!;
    await act(async () => {
      level.value = "1";
      level.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(paths()).toEqual(["$", "$.a", "$.c"]);
  });

  it("navigates the tree with the keyboard and follows focus in the footer", async () => {
    await mount('{"a":{"b":{"c":1}}}');
    expect(paths()).toEqual(["$", "$.a", "$.a.b"]);
    await press("ArrowDown");
    await press("ArrowDown");
    expect(footerText()).toContain("Path: $.a.b");
    await press("ArrowRight");
    expect(paths()).toEqual(["$", "$.a", "$.a.b", "$.a.b.c"]);
    await press("ArrowLeft");
    expect(paths()).toEqual(["$", "$.a", "$.a.b"]);
    await press("ArrowLeft");
    expect(footerText()).toContain("Path: $.a");
    await press("End");
    expect(footerText()).toContain("Path: $.a.b");
    await press("Home");
    expect(footerText()).toContain("Path: $");
    await press("PageDown");
    expect(footerText()).toContain("Path: $.a.b");
  });

  it("copies a node path from the row context menu", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await mount('{"a":[10]}');
    const row = byPath("$.a[0]")!;
    await act(async () => {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 12, clientY: 12 }));
    });
    const item = Array.from(container.querySelectorAll(".json-menu button")).find((b) => b.textContent === "Copy path")!;
    await click(item);
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("$.a[0]");
  });

  it("copies the focused value as raw text for a leaf", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await mount('{"s":"hi there"}');
    await click(byPath("$.s")!);
    await click(Array.from(container.querySelectorAll(".json-footer button")).find((b) => b.textContent === "Copy value")!);
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("hi there");
  });

  it("disables Copy value for a subtree the row cap cut short", async () => {
    // One row over the cap (root + MAX_ROWS children), so the root's subtree is incomplete.
    await mount(`[${Array.from({ length: MAX_ROWS }, () => "0").join(",")}]`, "huge.json");
    expect(toolbarText()).toContain("Showing the first");

    const copyValue = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>(".json-footer button")).find(
        (b) => b.textContent === "Copy value",
      )!;

    await click(byPath("$")!);
    expect(copyValue().disabled).toBe(true);
    expect(copyValue().title).toMatch(/truncated/i);

    // A subtree that was indexed completely still copies.
    await click(byPath("$[0]")!);
    expect(copyValue().disabled).toBe(false);
  });

  it("opens JSONC files tolerantly and says so", async () => {
    await mount('{\n  // note\n  "a": 1,\n}');
    expect(toolbarText()).toContain("JSONC");
    expect(paths()).toEqual(["$", "$.a"]);
  });

  it("shows invalid JSON with a line and column and keeps the raw text", async () => {
    const text = '{\n  "a" 1\n}';
    await mount(text);
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("Invalid JSON");
    expect(alert.textContent).toMatch(/line 2/i);
    expect(rawText()).toBe(text);
  });

  it("keeps the exact source text in Raw and pretty-prints in Raw (pretty)", async () => {
    const text = '{"a":1,   "b": 2}';
    await mount(text);
    await click(button("Raw")!);
    expect(rawText()).toBe(text);
    await click(button("Raw (pretty)")!);
    expect(rawText()).toContain('"a": 1');
  });

  it("pretty-prints a 10,000-level document instead of throwing RangeError", async () => {
    const depth = 10_000;
    await mount("[".repeat(depth) + "]".repeat(depth), "deep.json");
    await click(button("Raw (pretty)")!);
    const text = rawText();
    expect((text.match(/\[/g) ?? []).length).toBe(depth);
    expect((text.match(/\]/g) ?? []).length).toBe(depth);
  });

  it("parses files over 1 MB in a worker and stops it once it has answered", async () => {
    const FakeWorker = stubWorker("answer");
    await mount(BIG());
    expect(FakeWorker.instances).toHaveLength(1);
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    expect(toolbarText()).toContain("off-thread");
    expect(paths()).toEqual(["$", "$.pad"]);
  });

  it("terminates the worker when the viewer unmounts before an answer", async () => {
    const FakeWorker = stubWorker("silent");
    await mount(BIG());
    const worker = FakeWorker.instances[0]!;
    expect(worker.terminated).toBe(false);
    await act(async () => root.unmount());
    expect(worker.terminated).toBe(true);
    root = createRoot(container);
  });

  it("parses a small file inline when workers are unavailable", async () => {
    vi.stubGlobal("Worker", undefined);
    await mount(`{"pad":"${"x".repeat(512 * 1024)}"}`);
    expect(paths()).toEqual(["$", "$.pad"]);
    expect(toolbarText()).not.toContain("off-thread");
  });

  it("shows Raw with a note instead of parsing a >1 MB file on the main thread", async () => {
    vi.stubGlobal("Worker", undefined);
    const text = BIG();
    await mount(text, "big.json");
    expect(container.querySelector('[role="tree"]')).toBeNull();
    expect(container.querySelector('[data-testid="json-unparsed-note"]')!.textContent).toMatch(/main thread/i);
    expect(rawText()).toBe(text);
  });

  it("shows Raw with a note when the worker errors on a >1 MB file", async () => {
    const FakeWorker = stubWorker("error");
    const text = BIG();
    await mount(text, "big.json");
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    expect(container.querySelector('[role="tree"]')).toBeNull();
    expect(container.querySelector('[data-testid="json-unparsed-note"]')!.textContent).toMatch(/main thread/i);
    expect(rawText()).toBe(text);
  });

  it("copies a leaf value on double-click and toggles a container", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await mount('{"s":"x","o":{"k":1}}');
    await act(async () => {
      byPath("$.s")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("x");
    await act(async () => {
      byPath("$.o")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(byPath("$.o.k")).toBeNull();
  });

  it("renders only a window of rows above 5,000 visible nodes", async () => {
    await mount(JSON.stringify(Array.from({ length: 6_000 }, (_, i) => i)), "big.json");
    const rendered = rows().length;
    expect(rendered).toBeGreaterThan(10);
    expect(rendered).toBeLessThan(200);
    expect(paths()[0]).toBe("$");
    expect(byPath("$[5999]")).toBeNull();
    await press("End");
    expect(footerText()).toContain("Path: $[5999]");
    expect(byPath("$[5999]")).not.toBeNull();
  });

  it("remembers the tree or raw mode for the next open of the same file", async () => {
    await mount('{"a":1}');
    await click(button("Raw")!);
    expect(button("Raw")!.className).toContain("active");
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount('{"a":1}');
    expect(button("Raw")!.className).toContain("active");
    expect(rawText()).toBe('{"a":1}');
  });

  it("ignores tree keys while the tab is not active", async () => {
    await act(async () => {
      root.render(
        <JsonViewer
          source={makeSource('{"a":{"b":1}}')}
          detection={{ kind: "json", ext: "json", by: "extension", label: "JSON" }}
          onOpen={() => {}}
          onReady={() => {}}
          active={false}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    await press("ArrowDown");
    expect(footerText()).toContain("Path: $");
  });
});
