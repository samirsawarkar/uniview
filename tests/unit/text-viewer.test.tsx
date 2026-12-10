// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import TextViewer, { TEXT_PAGE } from "../../src/viewers/TextViewer";
import { canHighlight } from "../../src/viewers/highlight";
import {
  buildLineStarts,
  detectEol,
  guessEncoding,
  lineColOf,
  lineOfOffset,
  TEXT_ENCODINGS,
} from "../../src/viewers/text/lines";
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

const views: Array<{ root: Root; container: HTMLElement }> = [];

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mount(
  source: FileSource,
  detection: Detection = TEXT_DETECTION,
  active = true,
  onFallback?: (kind: FormatKind) => void,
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
  await flush(10);
  return {
    container,
    scroll: () => container.querySelector('[data-testid="text-scroll"]') as HTMLElement,
    status: () => container.querySelector(".uv-text-status")?.textContent ?? "",
    content: () => container.querySelector('[data-testid="text-content"]') as HTMLElement | null,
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

    expect(view.content()?.textContent).toBe("alpha\r\nbeta\r\n");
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

    const body = view.container.querySelector(".uv-text-body");
    expect(body).not.toBeNull();
    expect(body?.querySelectorAll(".uv-text-row").length).toBe(4);
    expect(body?.textContent).toContain("three");
    expect(body?.querySelectorAll(".uv-text-ln").length).toBe(4);

    press("z", { altKey: true });
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");
    expect(view.container.querySelector(".uv-text-body")).toBeNull();
  });

  it("toggles the line-number gutter", async () => {
    const view = await mount(textSource("a.txt", "one\ntwo"));

    act(() => button(view, "Wrap").click());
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

  it("loads the whole file up to the paging cap and finds hits past the first page", async () => {
    const filler = `${"x".repeat(699)}\n`.repeat(3000);
    const source = textSource("big.log", `${filler}needle`);

    expect(source.size).toBeGreaterThan(TEXT_PAGE);
    const view = await mount(source);

    expect(source.reads.length).toBe(2);
    await openFind(view.container, "needle");
    expect(findCount(view.container)).toBe("1 of 1");
    expect(view.container.querySelector("mark.uv-find-current")).not.toBeNull();
    expect(view.scroll().scrollTop).toBeGreaterThan(0);
  });

  it("keeps a multi-byte character that straddles the page boundary", async () => {
    const prefix = `${"x".repeat(699)}\n`.repeat(2995) + "a".repeat(651);
    expect(new TextEncoder().encode(prefix).length).toBe(TEXT_PAGE - 1);

    const source = textSource("split.log", `${prefix}😀tail`);
    expect(source.reads.length).toBe(0);
    const view = await mount(source);

    expect(source.reads.length).toBe(2);
    const input = await openFind(view.container, "😀");
    expect(input.value).toBe("😀");
    expect(findCount(view.container)).toBe("1 of 1");
    expect(view.container.querySelector("mark.uv-find-current")?.textContent).toBe("😀");
  });

  it("reopens the file with a chosen encoding", async () => {
    const source = bytesSource("enc.txt", new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x21]));
    const view = await mount(source);

    expect(view.content()?.textContent).toBe("café!");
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

    expect(view.container.querySelector("pre.hljs")).not.toBeNull();
    expect(view.container.querySelector(".hljs-keyword")?.textContent).toBe("const");
  });
});
