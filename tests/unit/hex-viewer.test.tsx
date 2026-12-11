import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Detection, FileSource } from "../../src/core/types";
import { MAX_CONTENT_PX, HEX_ROW_HEIGHT } from "../../src/core/hex";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const HexViewer = (await import("../../src/viewers/HexViewer")).default;

const detection: Detection = { kind: "binary", label: "Binary", ext: "bin", by: "extension" };

function makeBytes(size: number, fill?: string): Uint8Array {
  if (fill) return new Uint8Array([...fill].map((c) => c.charCodeAt(0)));
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = i & 0xff;
  return bytes;
}

function makeSource(bytes: Uint8Array, opts: { path?: string; failFrom?: number } = {}): FileSource {
  return {
    id: "hex-1",
    name: "sample.bin",
    size: bytes.byteLength,
    path: opts.path,
    readAll: async () => bytes.buffer.slice(0) as ArrayBuffer,
    readRange: async (start: number, end: number) => {
      if (opts.failFrom !== undefined && start >= opts.failFrom) throw new Error("EIO");
      return bytes.buffer.slice(start, Math.min(end, bytes.byteLength)) as ArrayBuffer;
    },
    url: async () => "blob:hex-1",
    release: () => {},
  };
}

const FOUR_GB = 4 * 1024 * 1024 * 1024;

/** A 4 GB file that synthesises its reads instead of allocating them; every byte is zero. */
function makeHugeSource(): { source: FileSource; calls: Array<{ start: number; end: number }> } {
  const calls: Array<{ start: number; end: number }> = [];
  return {
    calls,
    source: {
      id: "hex-huge",
      name: "huge.bin",
      size: FOUR_GB,
      readAll: async () => new ArrayBuffer(0),
      readRange: async (start, end) => {
        calls.push({ start, end });
        return new ArrayBuffer(end - start);
      },
      url: async () => "blob:hex-huge",
      release: () => {},
    },
  };
}

describe("HexViewer", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const writeText = vi.fn(async () => {});

  beforeEach(() => {
    localStorage.clear();
    writeText.mockClear();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  async function flush(rounds = 6) {
    for (let i = 0; i < rounds; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function render(source: FileSource = makeSource(makeBytes(32))) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<HexViewer source={source} detection={detection} onReady={() => {}} onOpen={() => {}} />);
    });
    await flush();
  }

  const q = <T extends Element>(selector: string) => container!.querySelector(selector) as T | null;
  const qa = (selector: string) => [...container!.querySelectorAll(selector)] as HTMLElement[];
  const text = (selector: string) => q(selector)?.textContent ?? "";

  async function click(element: Element | null) {
    expect(element).toBeTruthy();
    await act(async () => {
      element!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush(1);
  }

  async function key(target: EventTarget, init: KeyboardEventInit) {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    });
    await flush(2);
  }

  async function setValue(element: HTMLInputElement | HTMLSelectElement | null, value: string) {
    expect(element).toBeTruthy();
    const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
      element!.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
    await flush(1);
  }

  async function goTo(offset: string) {
    await key(window, { key: "g", ctrlKey: true });
    const input = q<HTMLInputElement>('input[aria-label="Go to offset"]');
    expect(input).toBeTruthy();
    await setValue(input, offset);
    await key(input!, { key: "Enter" });
  }

  it("renders one DOM row per 16 bytes with offset, hex and ASCII spans", async () => {
    await render();
    const rows = qa(".hex-row");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0]!.getAttribute("data-offset")).toBe("0");
    expect(rows[0]!.querySelectorAll(".hex-byte")).toHaveLength(16);
    expect(rows[0]!.querySelector(".hex-off")!.textContent).toBe("00000000");
    expect(rows[1]!.querySelector(".hex-off")!.textContent).toBe("00000010");
    expect(rows[0]!.querySelectorAll(".hex-char")).toHaveLength(16);
    expect(text('[data-testid="hex-status"]')).toContain("32 bytes");
  });

  it("keeps a huge file bounded: only a window of rows is in the DOM", async () => {
    await render(makeSource(makeBytes(4096)));
    const rows = qa(".hex-row");
    expect(rows.length).toBeGreaterThan(10);
    expect(rows.length).toBeLessThan(80);
  });

  it("switches between 8, 16 and 32 bytes per row", async () => {
    await render();
    const perRow = q<HTMLSelectElement>('select[aria-label="Bytes per row"]');
    expect(perRow!.value).toBe("16");

    await setValue(perRow, "8");
    expect(qa(".hex-row")[0]!.querySelectorAll(".hex-byte")).toHaveLength(8);
    expect(qa(".hex-row")[1]!.getAttribute("data-offset")).toBe("8");

    await setValue(perRow, "32");
    expect(qa(".hex-row")[0]!.querySelectorAll(".hex-byte")).toHaveLength(32);
  });

  it("goes to an offset given in hex or decimal and shows the caret in both bases", async () => {
    await render(makeSource(makeBytes(4096)));
    await goTo("0x1f0");
    expect(qa(".hex-row").some((row) => row.getAttribute("data-offset") === "496")).toBe(true);
    expect(text('[data-testid="hex-status"]')).toContain("0x1f0");

    await goTo("512");
    expect(qa(".hex-row").some((row) => row.getAttribute("data-offset") === "512")).toBe(true);
    expect(text('[data-testid="hex-status"]')).toContain("0x200");
  });

  it("says so plainly when the file is empty", async () => {
    await render(makeSource(new Uint8Array(0)));
    expect(text('[data-testid="hex-empty"]')).toContain("This file is empty");
    expect(qa(".hex-row")).toHaveLength(0);
  });

  it("searches text across the file, counts hits and steps with F3", async () => {
    await render(makeSource(makeBytes(0, "Hello hex world. HELLO again.")));
    await key(window, { key: "f", ctrlKey: true });
    const input = q<HTMLInputElement>('input[aria-label="Find bytes or text"]');
    expect(input).toBeTruthy();
    await setValue(input, "hello");
    await key(input!, { key: "Enter" });

    expect(text('[data-testid="hex-search-count"]')).toBe("1 of 2");
    await key(window, { key: "F3" });
    expect(text('[data-testid="hex-search-count"]')).toBe("2 of 2");
    await key(window, { key: "F3" });
    expect(text('[data-testid="hex-search-count"]')).toBe("1 of 2");
    await key(window, { key: "F3", shiftKey: true });
    expect(text('[data-testid="hex-search-count"]')).toBe("2 of 2");
  });

  it("steps through hits with Enter and Shift+Enter, wrapping at both ends", async () => {
    await render(makeSource(makeBytes(0, "Hello hex world. HELLO again.")));
    await key(window, { key: "f", ctrlKey: true });
    const input = q<HTMLInputElement>('input[aria-label="Find bytes or text"]');
    expect(input).toBeTruthy();
    await setValue(input, "hello");
    await key(input!, { key: "Enter" });
    expect(text('[data-testid="hex-search-count"]')).toBe("1 of 2");
    expect(text('[data-testid="hex-status"]')).toContain("Offset 0x0 (0)");

    // The same query is already scanned: Enter moves on instead of starting over.
    await key(input!, { key: "Enter" });
    expect(text('[data-testid="hex-search-count"]')).toBe("2 of 2");
    expect(text('[data-testid="hex-status"]')).toContain("Offset 0x11 (17)");

    // Next past the last hit wraps to the first.
    await key(input!, { key: "Enter" });
    expect(text('[data-testid="hex-search-count"]')).toBe("1 of 2");
    expect(text('[data-testid="hex-status"]')).toContain("Offset 0x0 (0)");

    // Previous from the first hit wraps to the last.
    await key(input!, { key: "Enter", shiftKey: true });
    expect(text('[data-testid="hex-search-count"]')).toBe("2 of 2");
    expect(text('[data-testid="hex-status"]')).toContain("Offset 0x11 (17)");
    await key(input!, { key: "Enter", shiftKey: true });
    expect(text('[data-testid="hex-search-count"]')).toBe("1 of 2");
    expect(text('[data-testid="hex-status"]')).toContain("Offset 0x0 (0)");

    // A changed query restarts the search at its first hit.
    await setValue(input, "again");
    await key(input!, { key: "Enter" });
    expect(text('[data-testid="hex-search-count"]')).toBe("1 of 1");
    expect(text('[data-testid="hex-status"]')).toContain("Offset 0x17 (23)");
  });

  it("steps to the next hit with Enter after the Find button starts the search", async () => {
    await render(makeSource(makeBytes(0, "Hello hex world. HELLO again.")));
    await key(window, { key: "f", ctrlKey: true });
    const input = q<HTMLInputElement>('input[aria-label="Find bytes or text"]');
    await setValue(input, "hello");
    await click(qa(".hex-search button").find((button) => button.textContent === "Find") ?? null);
    expect(text('[data-testid="hex-search-count"]')).toBe("1 of 2");

    await key(input!, { key: "Enter" });
    expect(text('[data-testid="hex-search-count"]')).toBe("2 of 2");
    expect(text('[data-testid="hex-status"]')).toContain("Offset 0x11 (17)");

    await key(input!, { key: "Enter", shiftKey: true });
    expect(text('[data-testid="hex-search-count"]')).toBe("1 of 2");
  });

  it("does not restart a running scan when Enter is pressed again", async () => {
    const calls: Array<[number, number]> = [];
    let releaseChunk: () => void = () => {};
    let stalled = false;
    const source: FileSource = {
      id: "hex-slow",
      name: "slow.bin",
      size: 8 * 1024 * 1024,
      readAll: async () => new ArrayBuffer(0),
      readRange: async (start, end) => {
        calls.push([start, end]);
        // Page reads answer at once; the first search chunk waits for the test.
        if (end - start > 64 * 1024 && !stalled) {
          stalled = true;
          await new Promise<void>((resolve) => (releaseChunk = resolve));
        }
        return new ArrayBuffer(end - start);
      },
      url: async () => "blob:hex-slow",
      release: () => {},
    };
    await render(source);

    await key(window, { key: "f", ctrlKey: true });
    const input = q<HTMLInputElement>('input[aria-label="Find bytes or text"]');
    await setValue(input, "zzz");
    await key(input!, { key: "Enter" });
    const scanReads = () => calls.filter(([start, end]) => end - start > 64 * 1024).length;
    expect(scanReads()).toBe(1);

    // Enter while the same scan is running must wait for it, not start a second one.
    await key(input!, { key: "Enter" });
    expect(scanReads()).toBe(1);

    releaseChunk();
    await flush(10);
  });

  it("searches raw bytes when the query is a hex string", async () => {
    const bytes = new Uint8Array(64);
    bytes[32] = 0xde;
    bytes[33] = 0xad;
    await render(makeSource(bytes));
    await key(window, { key: "f", ctrlKey: true });
    await setValue(q<HTMLSelectElement>('select[aria-label="Search type"]'), "hex");
    const input = q<HTMLInputElement>('input[aria-label="Find bytes or text"]');
    await setValue(input, "DE AD");
    await key(input!, { key: "Enter" });
    expect(text('[data-testid="hex-search-count"]')).toBe("1 of 1");
    expect(text('[data-testid="hex-status"]')).toContain("0x20");
  });

  it("keeps the readable rows and names the range it cannot read", async () => {
    await render(makeSource(makeBytes(200_000), { failFrom: 64 * 1024 }));
    await goTo("0x10000");
    expect(text(".hex-unreadable")).toContain("Cannot read bytes");
    expect(text(".hex-unreadable")).toContain("0x10000");
  });

  it("selects a byte range, shows its length and copies it in the chosen format", async () => {
    await render(makeSource(makeBytes(32)));
    await click(q('.hex-byte[data-offset="0"]'));
    await act(async () => {
      q('.hex-byte[data-offset="3"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    await flush(1);
    expect(text('[data-testid="hex-status"]')).toContain("4 bytes (32 bits)");

    await setValue(q<HTMLSelectElement>('select[aria-label="Copy format"]'), "spaced");
    await click(q('[aria-label="Copy selection"]'));
    expect(writeText).toHaveBeenCalledWith("00 01 02 03");
  });

  it("drags a selection without collapsing it on the click that ends the drag", async () => {
    await render(makeSource(makeBytes(32)));
    const byte = (offset: number) => q(`.hex-byte[data-offset="${offset}"]`)!;
    await act(async () => {
      byte(0).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, buttons: 1 }));
    });
    for (const offset of [4, 7]) {
      await act(async () => {
        byte(offset).dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
      });
    }
    await act(async () => {
      byte(7).dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      byte(7).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush(1);
    expect(text('[data-testid="hex-status"]')).toContain("8 bytes (64 bits)");
  });

  it("links the hex byte and its ASCII twin on hover", async () => {
    await render();
    await act(async () => {
      q('.hex-byte[data-offset="5"]')!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const hovered = qa(".is-hover");
    expect(hovered.map((el) => el.getAttribute("data-offset"))).toEqual(["5", "5"]);
    expect(hovered.map((el) => el.className).join(" ")).toContain("hex-char");
  });

  it("decodes the caret byte in the data inspector", async () => {
    await render();
    await click(q('.hex-byte[data-offset="1"]'));
    await click(q('[aria-label="Data inspector"]'));
    const panel = text('[data-testid="hex-inspector"]');
    expect(panel).toContain("uint8");
    expect(panel).toContain("1");
    expect(panel).toContain("int16 LE");
    expect(panel).toContain("513"); // bytes 01 02
  });

  it("reads only the pages of the current window, not the span between zoom levels", async () => {
    const { source, calls } = makeHugeSource();
    await render(source);
    const scroller = q<HTMLDivElement>('[data-testid="hex-scroll"]')!;

    calls.length = 0;
    await act(async () => {
      scroller.scrollTop = (MAX_CONTENT_PX - 600) * 0.75;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await flush();
    expect(calls.length).toBeLessThan(10);
    expect(qa(".hex-byte").filter((cell) => cell.textContent === "??")).toHaveLength(0);

    calls.length = 0;
    await goTo("0xF0000000");
    await flush();
    expect(calls.length).toBeLessThan(10);
    expect(qa(".hex-byte").filter((cell) => cell.textContent === "??")).toHaveLength(0);
  });

  it("does not read a 4.5 MB file end to end for a deep scroll", async () => {
    const size = 4.5 * 1024 * 1024;
    const calls: Array<{ start: number; end: number }> = [];
    const source: FileSource = {
      id: "hex-4mb",
      name: "small.bin",
      size,
      readAll: async () => new ArrayBuffer(0),
      readRange: async (start, end) => {
        calls.push({ start, end });
        return new ArrayBuffer(end - start);
      },
      url: async () => "blob:hex-4mb",
      release: () => {},
    };
    await render(source);
    const scroller = q<HTMLDivElement>('[data-testid="hex-scroll"]')!;

    calls.length = 0;
    await act(async () => {
      const maxScroll = Math.ceil(size / 16) * 20 - 600;
      scroller.scrollTop = maxScroll * 0.9;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await flush();
    expect(calls.length).toBeLessThan(10);
    expect(calls.reduce((sum, { start, end }) => sum + end - start, 0)).toBeLessThan(size / 2);
  });

  it("keeps the view put when the caret moves deep inside a 4 GB file", async () => {
    const { source } = makeHugeSource();
    await render(source);
    const scroller = q<HTMLDivElement>('[data-testid="hex-scroll"]')!;
    await goTo("0xF0000000");
    await flush();
    // The jump lands on the requested row, not a proportional approximation of it.
    expect(qa(".hex-byte.is-caret")).toHaveLength(1);

    await click(qa(".hex-row")[0]!.querySelector(".hex-byte"));
    expect(qa(".hex-byte.is-caret")).toHaveLength(1);

    // scrollToRow is the only writer of scrollTop; the deep scroll above is already done.
    let writes = 0;
    let current = scroller.scrollTop;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => current,
      set: (next: number) => {
        writes += 1;
        current = next;
      },
    });

    await key(window, { key: "ArrowDown" });
    await key(window, { key: "ArrowDown" });
    expect(writes).toBe(0);
    expect(qa(".hex-byte.is-caret")).toHaveLength(1);

    await key(window, { key: "PageDown" });
    expect(writes).toBe(0);
    expect(qa(".hex-byte.is-caret")).toHaveLength(1);
  });

  /** Where a row sits in the scroll viewport, from the window's placed top and the scroll position. */
  function rowTopInViewport(rowOffset: number): number {
    const scroller = q<HTMLDivElement>('[data-testid="hex-scroll"]')!;
    const first = Number(qa(".hex-row")[0]!.getAttribute("data-offset"));
    const windowTop = parseFloat((q(".hex-window") as HTMLElement).style.top);
    return windowTop + ((rowOffset - first) / 16) * HEX_ROW_HEIGHT - scroller.scrollTop;
  }

  it("has no blank gap before the rows at 75% of a 4 GB file", async () => {
    const { source } = makeHugeSource();
    await render(source);
    const scroller = q<HTMLDivElement>('[data-testid="hex-scroll"]')!;
    await act(async () => {
      scroller.scrollTop = (MAX_CONTENT_PX - 600) * 0.75;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await flush();
    // padPx and scrollTop must use one mapping, so the rows start at the viewport top.
    const windowTop = parseFloat((q(".hex-window") as HTMLElement).style.top);
    expect(windowTop).toBeLessThanOrEqual(scroller.scrollTop + 1);
    expect(windowTop).toBeGreaterThanOrEqual(scroller.scrollTop - 2 * HEX_ROW_HEIGHT);
    expect(qa(".hex-row").length).toBeGreaterThan(0);
  });

  it("shows the go-to caret row inside the viewport deep in a 4 GB file", async () => {
    const { source } = makeHugeSource();
    await render(source);
    await goTo("0xF0000000");
    await flush();
    const caret = q(".hex-byte.is-caret");
    expect(caret).toBeTruthy();
    const row = caret!.closest(".hex-row") as HTMLElement;
    const top = rowTopInViewport(Number(row.getAttribute("data-offset")));
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThan(600);
  });

  it("moves the caret to the start and end of the file with Ctrl+Home and Ctrl+End", async () => {
    await render(makeSource(makeBytes(4096)));
    await key(window, { key: "End", ctrlKey: true });
    expect(text('[data-testid="hex-status"]')).toContain("Offset 0xfff (4095)");
    expect(qa(".hex-row").some((row) => row.getAttribute("data-offset") === "4080")).toBe(true);

    await key(window, { key: "Home", ctrlKey: true });
    expect(text('[data-testid="hex-status"]')).toContain("Offset 0x0 (0)");
    expect(qa(".hex-row").some((row) => row.getAttribute("data-offset") === "0")).toBe(true);
  });

  it("reads the pages around the displayed rows of a 4 GB file, by scroll and by go-to", async () => {
    const { source, calls } = makeHugeSource();
    await render(source);
    const scroller = q<HTMLDivElement>('[data-testid="hex-scroll"]')!;

    // The 6 M px scroll cap makes the scrollbar proportional: 75% down is 75% of the file.
    await act(async () => {
      scroller.scrollTop = (MAX_CONTENT_PX - 600) * 0.75;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await flush();
    expect(calls.some(({ start }) => Math.abs(start - 0xc0000000) < 1024 * 1024)).toBe(true);

    await goTo("0xF0000000");
    await flush();
    expect(calls.some(({ start }) => Math.abs(start - 0xf0000000) < 1024 * 1024)).toBe(true);
    expect(qa(".hex-row").length).toBeGreaterThan(0);
    expect(qa(".hex-byte").filter((cell) => cell.textContent === "??")).toHaveLength(0);
  });

  it("shows the needle limit the search reports", async () => {
    await render(makeSource(makeBytes(64)));
    await key(window, { key: "f", ctrlKey: true });
    const input = q<HTMLInputElement>('input[aria-label="Find bytes or text"]');
    await setValue(input, "aa".repeat(1025));
    await key(input!, { key: "Enter" });
    expect(qa(".warn.small").map((node) => node.textContent).join(" ")).toContain(
      "Search needle is 2050 bytes; the limit is 1024 bytes",
    );
  });

  it("stops reading when the viewer unmounts in the middle of a search", async () => {
    const calls: Array<[number, number]> = [];
    let releaseChunk: () => void = () => {};
    const source: FileSource = {
      id: "hex-slow",
      name: "slow.bin",
      size: 8 * 1024 * 1024,
      readAll: async () => new ArrayBuffer(0),
      readRange: async (start, end) => {
        calls.push([start, end]);
        // Page reads answer at once; the first 1 MB search chunk waits for the test.
        if (end - start > 64 * 1024) await new Promise<void>((resolve) => (releaseChunk = resolve));
        return new ArrayBuffer(end - start);
      },
      url: async () => "blob:hex-slow",
      release: () => {},
    };
    await render(source);

    await key(window, { key: "f", ctrlKey: true });
    const input = q<HTMLInputElement>('input[aria-label="Find bytes or text"]');
    await setValue(input, "zzz");
    await key(input!, { key: "Enter" });
    const searchReads = () => calls.filter(([start, end]) => end - start > 64 * 1024).length;
    expect(searchReads()).toBe(1);

    await act(async () => root!.unmount());
    root = null;
    releaseChunk();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(searchReads()).toBe(1);
  });

  it("remembers the top offset per file", async () => {
    await render(makeSource(makeBytes(4096), { path: "C:/tmp/sample.bin" }));
    await goTo("0x1f0");
    const stored = JSON.parse(localStorage.getItem("uniview.hexstate.v1") ?? "{}");
    const entry = Object.values(stored)[0] as { offset: number };
    expect(entry.offset).toBe(256);
  });
});
