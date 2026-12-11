// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import TextViewer, { TEXT_CHUNK } from "../../src/viewers/TextViewer";
import { canHighlight } from "../../src/viewers/highlight";
import {
  buildLineStarts,
  detectEol,
  guessEncoding,
  lineColOf,
  lineOfOffset,
  TEXT_ENCODINGS,
} from "../../src/viewers/text/lines";
import { MAX_LINE_CHARS, MAX_SCROLL_PX } from "../../src/viewers/text/VirtualText";
import { TextEngine, type FindHit } from "../../src/viewers/text/text-engine";
import { createTextIndexHandler, type WorkerResponse } from "../../src/viewers/text/text-index.worker";
import type { Detection, FileSource, FormatKind } from "../../src/core/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = () => {};
}

const TEXT_DETECTION: Detection = { kind: "text", ext: "txt", label: "Text", by: "extension" };
const JS_DETECTION: Detection = {
  kind: "text",
  ext: "js",
  label: "JavaScript",
  by: "extension",
  language: "javascript",
};

interface TestSource extends FileSource {
  reads: Array<{ start: number; end: number }>;
}

function bytesSource(name: string, bytes: Uint8Array): TestSource {
  const reads: Array<{ start: number; end: number }> = [];
  return {
    id: name,
    name,
    size: bytes.length,
    readAll: async () => bytes.slice().buffer as ArrayBuffer,
    readRange: async (start, end) => {
      reads.push({ start, end });
      return bytes.slice(start, end).buffer as ArrayBuffer;
    },
    url: async () => "blob:test",
    release: () => {},
    reads,
  };
}

function textSource(name: string, text: string): TestSource {
  return bytesSource(name, new TextEncoder().encode(text));
}

/**
 * A synthetic file: `pattern` repeats for the whole size and `tail` overwrites the last bytes.
 * Reads are generated on demand so a 50 MB file costs one chunk of memory, not 50 MB.
 */
function fillRange(p: Uint8Array, t: Uint8Array, size: number, start: number, end: number): Uint8Array {
  const stop = Math.max(start, Math.min(end, size));
  const out = new Uint8Array(stop - start);
  let offset = 0;
  let at = start % p.length;
  while (offset < out.length) {
    const n = Math.min(out.length - offset, p.length - at);
    out.set(p.subarray(at, at + n), offset);
    offset += n;
    at = 0;
  }
  for (let i = Math.max(start, size - t.length); i < stop; i++) out[i - start] = t[i - (size - t.length)] ?? 0;
  return out;
}

function patternSource(name: string, size: number, pattern: string, tail = "", delayMs = 0): TestSource {
  const p = new TextEncoder().encode(pattern);
  const t = new TextEncoder().encode(tail);
  const reads: Array<{ start: number; end: number }> = [];
  return {
    id: name,
    name,
    size,
    readAll: async () => Promise.reject(new Error("patternSource is range-only")),
    readRange: async (start, end) => {
      reads.push({ start, end });
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return fillRange(p, t, size, start, end).buffer as ArrayBuffer;
    },
    url: async () => "blob:test",
    release: () => {},
    reads,
  };
}

/** Like patternSource, but every read past the first chunk waits for release(). */
function gatedSource(name: string, size: number, pattern: string, tail = ""): TestSource & { release(): void } {
  const p = new TextEncoder().encode(pattern);
  const t = new TextEncoder().encode(tail);
  const reads: Array<{ start: number; end: number }> = [];
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    id: name,
    name,
    size,
    readAll: async () => Promise.reject(new Error("gatedSource is range-only")),
    readRange: async (start, end) => {
      reads.push({ start, end });
      if (start >= TEXT_CHUNK) await gate;
      return fillRange(p, t, size, start, end).buffer as ArrayBuffer;
    },
    url: async () => "blob:test",
    release,
    reads,
  };
}

const views: Array<{ root: Root; container: HTMLElement }> = [];

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await flush(20);
  }
  throw new Error("timed out waiting for the viewer");
}

async function mount(
  source: FileSource,
  detection: Detection = TEXT_DETECTION,
  active = true,
  onFallback?: (kind: FormatKind) => void,
  settleMs = 10,
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  views.push({ root, container });
  await act(async () => {
    root.render(
      <TextViewer
        source={source}
        detection={detection}
        onReady={() => {}}
        onOpen={() => {}}
        active={active}
        onFallback={onFallback}
      />,
    );
  });
  await flush(settleMs);
  return {
    container,
    scroll: () => container.querySelector('[data-testid="text-scroll"]') as HTMLElement,
    status: () => container.querySelector(".uv-text-status")?.textContent ?? "",
    content: () => container.querySelector('[data-testid="text-content"]') as HTMLElement | null,
    rows: () => container.querySelectorAll(".uv-text-row").length,
  };
}

function button(view: { container: HTMLElement }, text: string): HTMLButtonElement {
  const found = Array.from(view.container.querySelectorAll("button")).find(
    (b) => b.textContent === text,
  );
  if (!found) throw new Error(`button ${text} not found`);
  return found;
}

function press(key: string, init: KeyboardEventInit = {}): void {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
  });
}

function typeInto(el: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

async function openFind(container: HTMLElement, query: string): Promise<HTMLInputElement> {
  press("f", { ctrlKey: true });
  const input = container.querySelector('input[aria-label="Find"]') as HTMLInputElement | null;
  if (!input) throw new Error("find bar did not open");
  await act(async () => {
    typeInto(input, query);
  });
  await flush(220);
  return input;
}

function findCount(container: HTMLElement): string | null {
  return container.querySelector(".uv-find-count")?.textContent ?? null;
}

function statusLine(status: string): number {
  const match = status.match(/Ln (\d+)/);
  return match ? Number(match[1]) : 0;
}

async function findInBytes(
  bytes: Uint8Array,
  query: string,
  encoding?: string,
  opts: { caseSensitive?: boolean; wholeWord?: boolean } = {},
): Promise<FindHit[]> {
  const engine = new TextEngine(async (start, end) => bytes.slice(start, end), bytes.length, encoding);
  const hits: FindHit[] = [];
  await engine.find(query, opts, (batch) => hits.push(...batch), () => false);
  engine.dispose();
  return hits;
}

function utf16Bytes(text: string, littleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes[i * 2] = littleEndian ? code & 0xff : code >> 8;
    bytes[i * 2 + 1] = littleEndian ? code >> 8 : code & 0xff;
  }
  return bytes;
}

async function unmount(view: { container: HTMLElement }): Promise<void> {
  const index = views.findIndex((entry) => entry.container === view.container);
  if (index === -1) return;
  const [entry] = views.splice(index, 1);
  await act(async () => {
    entry?.root.unmount();
  });
  view.container.remove();
}

afterEach(async () => {
  while (views.length > 0) {
    const view = views.pop();
    if (!view) continue;
    await act(async () => {
      view.root.unmount();
    });
    view.container.remove();
  }
  document.body.innerHTML = "";
});

describe("text helpers", () => {
  it("builds line starts and maps offsets to line/column", () => {
    const starts = buildLineStarts("one\ntwo\nthree");
    expect(Array.from(starts)).toEqual([0, 4, 8]);
    expect(lineOfOffset(starts, 0)).toBe(0);
    expect(lineOfOffset(starts, 5)).toBe(1);
    expect(lineColOf(starts, 6)).toEqual({ line: 2, col: 3 });
    expect(Array.from(buildLineStarts("a\n"))).toEqual([0, 2]);
  });

  it("detects CRLF, LF and CR line endings", () => {
    expect(detectEol("a\r\nb")).toBe("CRLF");
    expect(detectEol("a\nb")).toBe("LF");
    expect(detectEol("a\rb")).toBe("CR");
    expect(detectEol("no newline")).toBeNull();
  });

  it("guesses the encoding from a byte order mark, UTF-8 validity, or Windows-1252 fallback", () => {
    expect(guessEncoding(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), true)).toEqual({
      encoding: "utf-8",
      guessed: false,
    });
    expect(guessEncoding(new Uint8Array([0xff, 0xfe, 0x61, 0x00]), true)).toEqual({
      encoding: "utf-16le",
      guessed: false,
    });
    expect(guessEncoding(new Uint8Array([0xfe, 0xff, 0x00, 0x61]), true)).toEqual({
      encoding: "utf-16be",
      guessed: false,
    });
    expect(guessEncoding(new Uint8Array([0x61, 0x62]), true)).toEqual({
      encoding: "utf-8",
      guessed: false,
    });
    expect(guessEncoding(new Uint8Array([0xe9]), true)).toEqual({
      encoding: "windows-1252",
      guessed: true,
    });
  });

  it("offers the encodings the status bar can reopen with", () => {
    const values = TEXT_ENCODINGS.map((entry) => entry.value);
    for (const enc of [
      "utf-8",
      "utf-16le",
      "utf-16be",
      "windows-1252",
      "iso-8859-1",
      "shift_jis",
      "gbk",
    ]) {
      expect(values).toContain(enc);
    }
  });
});

describe("TextEngine chunk seams", () => {
  it("reports the exact line and column of a hit that spans a chunk seam", async () => {
    const text = "x".repeat(TEXT_CHUNK - 2) + "NEEDLE\n";
    const hits = await findInBytes(new TextEncoder().encode(text), "NEEDLE");
    expect(hits).toEqual([{ line: 0, col: TEXT_CHUNK - 1, length: 6 }]);
  });

  it("does not double count a newline carried across a chunk seam", async () => {
    const text = "x".repeat(TEXT_CHUNK - 1) + "\n" + "alpha\nbefore NEEDLE\n";
    const hits = await findInBytes(new TextEncoder().encode(text), "NEEDLE");
    expect(hits).toEqual([{ line: 2, col: 8, length: 6 }]);
  });

  it("counts a CRLF pair split across a chunk seam once", async () => {
    const text = "x".repeat(TEXT_CHUNK - 1) + "\r\nalpha\r\nbefore NEEDLE\r\n";
    const hits = await findInBytes(new TextEncoder().encode(text), "NEEDLE");
    expect(hits).toEqual([{ line: 2, col: 8, length: 6 }]);
  });

  it("finds a surrogate pair split across a chunk seam in UTF-16 LE", async () => {
    const units = (TEXT_CHUNK - 2) / 2;
    const text = "x".repeat(units) + "\u{1F600}NEEDLE\n";
    const hits = await findInBytes(utf16Bytes(text, true), "\u{1F600}NEEDLE", "utf-16le");
    expect(hits).toEqual([{ line: 0, col: units + 1, length: 8 }]);
  });

  it("finds a surrogate pair split across a chunk seam in UTF-16 BE", async () => {
    const units = (TEXT_CHUNK - 2) / 2;
    const text = "x".repeat(units) + "\u{1F600}NEEDLE\n";
    const hits = await findInBytes(utf16Bytes(text, false), "\u{1F600}NEEDLE", "utf-16be");
    expect(hits).toEqual([{ line: 0, col: units + 1, length: 8 }]);
  });
});

describe("highlight capability", () => {
  it("highlights known languages below the character limit only", () => {
    expect(canHighlight("const x = 1;", "javascript")).toBe(true);
    expect(canHighlight("plain", undefined)).toBe(false);
    expect(canHighlight("plain", "not-a-language")).toBe(false);
    expect(canHighlight("x".repeat(400_001), "javascript")).toBe(false);
  });
});

describe("TextViewer", () => {
  it("renders text with a status bar for encoding, line ending and language", async () => {
    const source = textSource("notes.txt", "alpha\r\nbeta\r\n");
    const view = await mount(source);

    expect(view.content()?.textContent).toContain("alpha");
    expect(view.content()?.textContent).toContain("beta");
    const status = view.status();
    expect(status).toContain("UTF-8");
    expect(status).toContain("CRLF");
    expect(status).toContain("Plain text");
    expect(status).toContain(`${source.size} B`);
  });

  it("virtualises plain text when wrap is off and Alt+Z toggles wrap", async () => {
    const source = textSource("a.txt", "one\ntwo\nthree\n");
    const view = await mount(source);

    const wrapBtn = button(view, "Wrap");
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");

    act(() => wrapBtn.click());
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("false");
    await flush(10);

    const body = view.container.querySelector(".uv-text-body");
    expect(body).not.toBeNull();
    expect(body?.querySelectorAll(".uv-text-row").length).toBe(4);
    expect(body?.textContent).toContain("three");
    expect(body?.querySelectorAll(".uv-text-ln").length).toBe(4);

    press("z", { altKey: true });
    await flush(10);
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");
    expect(view.container.querySelector(".uv-text-body")).not.toBeNull();
    expect(view.container.querySelectorAll(".uv-text-row").length).toBeLessThanOrEqual(4);
  });

  it("toggles the line-number gutter", async () => {
    const view = await mount(textSource("a.txt", "one\ntwo"));

    act(() => button(view, "Wrap").click());
    await flush(10);
    expect(view.container.querySelectorAll(".uv-text-ln").length).toBe(2);

    act(() => button(view, "123").click());
    expect(view.container.querySelectorAll(".uv-text-ln").length).toBe(0);
  });

  it("jumps to a line with Ctrl+G and updates the status line", async () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n");
    const view = await mount(textSource("long.txt", lines));
    act(() => button(view, "Wrap").click());

    press("g", { ctrlKey: true });
    const input = view.container.querySelector('input[aria-label="Go to line"]') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    if (!input) return;

    act(() => {
      typeInto(input, ":250");
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(view.status()).toContain("Ln 250");
    expect(view.scroll().scrollTop).toBeGreaterThan(0);
  });

  it("tracks the top visible line while scrolling", async () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n");
    const view = await mount(textSource("long.txt", lines));
    act(() => button(view, "Wrap").click());

    const scroll = view.scroll();
    scroll.scrollTop = 20 * 10;
    act(() => scroll.dispatchEvent(new Event("scroll")));
    await flush(40);

    expect(view.status()).toContain("Ln 11");
  });

  it("finds across the text with a count and next/previous, and Esc clears the marks", async () => {
    const view = await mount(textSource("find.txt", "alpha beta alpha"));

    const input = await openFind(view.container, "alpha");
    expect(findCount(view.container)).toBe("1 of 2");
    expect(view.container.querySelectorAll("mark.uv-find-hit").length).toBe(2);
    expect(view.container.querySelector("mark.uv-find-current")).not.toBeNull();

    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(findCount(view.container)).toBe("2 of 2");

    act(() =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })),
    );
    expect(findCount(view.container)).toBe("1 of 2");

    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(view.container.querySelector(".uv-find-bar")).toBeNull();
    expect(view.container.querySelectorAll("mark.uv-find-hit").length).toBe(0);
  });

  it("shows the first lines of a 50 MB file before every chunk has been read", async () => {
    const size = 50 * 1024 * 1024;
    const line = "0123456789abcdef".repeat(4);
    const pattern = `${`${line}\n`.repeat(15)}z`.padEnd(1024, "z");
    const source = gatedSource("huge.log", size, pattern);

    const view = await mount(source, TEXT_DETECTION, true, undefined, 20);

    expect(source.reads.length).toBeLessThan(Math.ceil(size / TEXT_CHUNK));
    expect(view.content()?.textContent).toContain(line);
    expect(view.status()).toContain("Indexing");

    source.release();
    await waitFor(() => view.status().includes("50 MB") && !view.status().includes("Indexing"), 15_000);
    expect(source.reads.length).toBeGreaterThan(1);
    expect(view.rows()).toBeLessThan(500);
  }, 30_000);

  it("finds a needle beyond 64 MB at the end of the file", async () => {
    const size = 66 * 1024 * 1024;
    const line = "0123456789abcdef".repeat(4);
    const pattern = `${`${line}\n`.repeat(15)}z`.padEnd(1024, "z");
    const source = patternSource("beyond.log", size, pattern, "needle-at-the-end");
    const view = await mount(source);

    await waitFor(() => !view.status().includes("Indexing"), 20_000);
    await openFind(view.container, "needle-at-the-end");
    await waitFor(() => findCount(view.container) === "1 of 1", 20_000);

    expect(view.content()?.textContent).toContain("needle-at-the-end");
    expect(view.scroll().scrollTop).toBeGreaterThan(0);
  }, 60_000);

  it("renders a 20 MB single line with bounded DOM", async () => {
    const source = textSource("one-line.txt", "a".repeat(20 * 1024 * 1024));
    const view = await mount(source);

    await waitFor(() => view.status().includes("20 MB") && !view.status().includes("Indexing"), 15_000);

    expect(view.rows()).toBe(1);
    const text = view.content()?.textContent ?? "";
    expect(text).toContain("Showing chars 1\u201310,000 of 20,971,520");
    expect(text.length).toBeLessThan(MAX_LINE_CHARS + 150);
  }, 30_000);

  it("pages a 20 MB single line and opens the segment containing a find hit at char 15,000,000", async () => {
    const size = 20 * 1024 * 1024;
    const needleAt = 15_000_000;
    const text = "a".repeat(needleAt) + "needle" + "a".repeat(size - needleAt - 6);
    const view = await mount(textSource("one-line.txt", text));

    await waitFor(() => view.status().includes("20 MB") && !view.status().includes("Indexing"), 20_000);
    expect(view.rows()).toBe(1);

    const next = view.container.querySelector('button[aria-label="Next segment"]') as HTMLButtonElement | null;
    expect(next).not.toBeNull();
    act(() => next?.click());
    await waitFor(
      () => (view.content()?.textContent ?? "").includes("Showing chars 10,001\u201320,000"),
      5_000,
    );

    const prev = view.container.querySelector('button[aria-label="Previous segment"]') as HTMLButtonElement | null;
    act(() => prev?.click());
    await waitFor(
      () => (view.content()?.textContent ?? "").includes("Showing chars 1\u201310,000"),
      5_000,
    );

    await openFind(view.container, "needle");
    await waitFor(() => findCount(view.container) === "1 of 1", 20_000);
    await waitFor(
      () => (view.content()?.textContent ?? "").includes("Showing chars 15,000,001\u201315,010,000"),
      5_000,
    );

    const mark = view.container.querySelector("mark.uv-find-hit");
    expect(mark?.textContent).toBe("needle");
    expect(view.container.querySelector("mark.uv-find-current")).not.toBeNull();
    expect((view.content()?.textContent ?? "").length).toBeLessThan(MAX_LINE_CHARS + 150);
  }, 60_000);

  it("keeps the DOM bounded when wrap is toggled on a large file", async () => {
    const size = 5 * 1024 * 1024;
    const line = "0123456789abcdef".repeat(4);
    const pattern = `${`${line}\n`.repeat(15)}z`.padEnd(1024, "z");
    const view = await mount(patternSource("wrap.log", size, pattern));

    await waitFor(() => !view.status().includes("Indexing"), 15_000);
    act(() => button(view, "Wrap").click());
    await flush(50);

    expect(view.container.querySelector(".uv-text-body")).not.toBeNull();
    expect(view.rows()).toBeGreaterThan(0);
    expect(view.rows()).toBeLessThan(500);

    act(() => press("End", { ctrlKey: true }));
    await flush(50);
    expect(view.rows()).toBeLessThan(500);
  }, 30_000);

  it("reaches the last line through the scaled scroll model on 5 million lines", async () => {
    const size = 5_000_000 * 2;
    const view = await mount(patternSource("five-million.txt", size, "x\n", "THE END\n"));

    await waitFor(() => !view.status().includes("Indexing"), 15_000);
    expect(Number(view.status().match(/(\d+) lines/)?.[1] ?? 0)).toBeGreaterThan(4_999_000);

    act(() => press("End", { ctrlKey: true }));
    await flush(100);

    expect(view.scroll().scrollTop).toBeGreaterThan(MAX_SCROLL_PX - 2000);
    expect(statusLine(view.status())).toBeGreaterThanOrEqual(4_999_000);
    expect(view.content()?.textContent).toContain("THE END");
    expect(view.rows()).toBeLessThan(500);
  }, 30_000);

  it("finds a multi-byte character split across the 4 MB read boundary", async () => {
    const source = textSource("split.txt", `${"x".repeat(TEXT_CHUNK - 2)}😀tail`);

    const view = await mount(source);
    await waitFor(() => !view.status().includes("Indexing"), 15_000);
    await openFind(view.container, "😀");
    await waitFor(() => findCount(view.container) === "1 of 1", 5_000);

    expect(view.container.querySelector(".uv-find-bar")).not.toBeNull();
  }, 30_000);

  it("indexes UTF-16 LE lines through the byte-level line index", async () => {
    const text = "alpha\r\nbeta\r\n";
    const bytes = new Uint8Array(2 + text.length * 2);
    bytes[0] = 0xff;
    bytes[1] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      bytes[2 + i * 2] = code & 0xff;
      bytes[3 + i * 2] = code >> 8;
    }

    const view = await mount(bytesSource("utf16.txt", bytes));
    await waitFor(() => !view.status().includes("Indexing"), 5_000);

    expect(view.content()?.textContent).toContain("alpha");
    expect(view.content()?.textContent).toContain("beta");
    expect(view.status()).toContain("UTF-16 LE");
    expect(view.status()).toContain("CRLF");
  });

  it("honours the whole-word find option", async () => {
    const view = await mount(textSource("words.txt", "cat cats\ncat\n"));

    await openFind(view.container, "cat");
    expect(findCount(view.container)).toBe("1 of 3");

    const wholeWord = view.container.querySelector('button[aria-label="Whole word"]') as HTMLButtonElement;
    act(() => wholeWord.click());
    await flush(250);

    expect(findCount(view.container)).toBe("1 of 2");
  });

  it("reports the exact line of a hit found across a chunk boundary", async () => {
    const size = 5 * 1024 * 1024;
    const line = "0123456789abcdef".repeat(4);
    const pattern = `${`${line}\n`.repeat(15)}z`.padEnd(1024, "z");
    const view = await mount(patternSource("line-check.log", size, pattern, "needle-at-the-end"));

    await waitFor(() => !view.status().includes("Indexing"), 15_000);
    await openFind(view.container, "needle-at-the-end");
    await waitFor(() => findCount(view.container) === "1 of 1", 15_000);

    // 15 newlines per 1 KB block, 5 * 1024 blocks, plus the line holding the tail.
    expect(view.status()).toContain("Ln 76801");
    expect(view.content()?.textContent).toContain("needle-at-the-end");
  }, 30_000);

  it("marks a find match that spans syntax-highlighting token boundaries", async () => {
    const view = await mount(textSource("tokens.js", "const total = alpha + beta;\n"), JS_DETECTION);

    const input = await openFind(view.container, "total = alpha");
    await waitFor(() => findCount(view.container) === "1 of 1", 5_000);

    const mark = view.container.querySelector("mark.uv-find-hit") as HTMLElement | null;
    expect(mark?.textContent).toBe("total = alpha");
    expect(view.container.querySelector("mark.uv-find-current")).not.toBeNull();
    expect(input.value).toBe("total = alpha");
  });

  it("reopens the file with a chosen encoding", async () => {
    const source = bytesSource("enc.txt", new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x21]));
    const view = await mount(source);

    expect(view.content()?.textContent).toContain("café!");
    expect(view.status()).toContain("(guessed)");

    const select = view.container.querySelector(
      'select[aria-label="Reopen with encoding"]',
    ) as HTMLSelectElement | null;
    expect(select?.value).toBe("windows-1252");
    if (!select) return;

    await act(async () => {
      typeInto(select, "utf-8");
    });
    await flush(10);

    expect(source.reads[source.reads.length - 1]?.start).toBe(0);
    expect(view.content()?.textContent).toContain("caf\uFFFD");
    expect(
      (view.container.querySelector('select[aria-label="Reopen with encoding"]') as HTMLSelectElement).value,
    ).toBe("utf-8");
  });

  it("warns about binary data and offers the hex view", async () => {
    const onFallback = vi.fn();
    const view = await mount(bytesSource("blob.txt", new Uint8Array([0, 1, 2, 0, 3])), TEXT_DETECTION, true, onFallback);

    expect(view.container.querySelector(".uv-text-binary")).not.toBeNull();
    act(() => button(view, "Open as hex").click());
    expect(onFallback).toHaveBeenCalledWith("binary");
  });

  it("leaves shortcuts to the active tab only", async () => {
    const view = await mount(textSource("a.txt", "one"), TEXT_DETECTION, false);

    press("f", { ctrlKey: true });
    press("g", { ctrlKey: true });

    expect(view.container.querySelector(".uv-find-bar")).toBeNull();
    expect(view.container.querySelector('input[aria-label="Go to line"]')).toBeNull();
  });

  it("keeps syntax highlighting for known languages", async () => {
    const view = await mount(textSource("a.js", "const x = 1;\n"), JS_DETECTION);

    expect(view.container.querySelector(".hljs-keyword")?.textContent).toBe("const");
  });
});

describe("text index worker", () => {
  it("stops find A when find B starts", async () => {
    const size = 9 * TEXT_CHUNK;
    const needle = "needle-at-the-end";
    const bytes = new Uint8Array(size).fill(0x61);
    bytes.set(new TextEncoder().encode(needle), size - needle.length);

    const posted: WorkerResponse[] = [];
    const reads: Array<{ id: number; start: number; end: number }> = [];
    const handler = createTextIndexHandler((message) => {
      posted.push(message);
      if (message.type === "read") reads.push(message);
    });
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const reply = (request: { id: number; start: number; end: number }) => {
      handler({ type: "read-result", id: request.id, buffer: bytes.slice(request.start, request.end).buffer });
    };
    const pump = async (rounds: number) => {
      for (let i = 0; i < rounds; i++) {
        const request = reads.shift();
        if (request) reply(request);
        await settle();
      }
    };

    handler({ type: "start", size });
    await pump(50);
    expect(posted.some((message) => message.type === "ready")).toBe(true);

    handler({ type: "find", id: 1, query: needle, opts: {} });
    await settle();
    const stalled = reads.shift();
    expect(stalled).toBeDefined();

    handler({ type: "find", id: 2, query: needle, opts: {} });
    await settle();
    expect(reads.length).toBe(1);

    if (stalled) reply(stalled);
    await pump(100);

    const stale = posted.filter(
      (message) => (message.type === "hits" || message.type === "find-done") && message.findId === 1,
    );
    expect(stale).toEqual([]);
    expect(
      posted.some(
        (message) =>
          message.type === "hits" &&
          message.findId === 2 &&
          message.hits[0]?.line === 0 &&
          message.hits[0]?.col === size - needle.length + 1,
      ),
    ).toBe(true);
    expect(posted.some((message) => message.type === "find-done" && message.findId === 2 && message.count === 1)).toBe(
      true,
    );
  }, 60_000);

  it("terminates the worker when the viewer unmounts", async () => {
    class FakeWorker {
      static instances: FakeWorker[] = [];
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      terminated = false;
      constructor(_url: URL, _options?: WorkerOptions) {
        FakeWorker.instances.push(this);
      }
      postMessage(): void {}
      terminate(): void {
        this.terminated = true;
      }
    }

    const original = (globalThis as { Worker?: typeof Worker }).Worker;
    (globalThis as { Worker?: typeof Worker }).Worker = FakeWorker as unknown as typeof Worker;
    try {
      const view = await mount(textSource("worker.txt", "hello"));
      expect(FakeWorker.instances).toHaveLength(1);
      await unmount(view);
      expect(FakeWorker.instances[0]?.terminated).toBe(true);
    } finally {
      (globalThis as { Worker?: typeof Worker }).Worker = original;
    }
  });
});
