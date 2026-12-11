import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { strToU8, unzipSync, zipSync } from "fflate";
import EpubViewer, {
  loadEpubPosition,
  loadEpubSettings,
  readingKey,
  saveEpubPosition,
  saveEpubSettings,
} from "../../src/viewers/EpubViewer";
import { makeEpub, PNG_2x2 } from "../../scripts/fixture-builders.mjs";
import type { FileSource } from "../../src/core/types";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const createObjectURL = vi.fn((_blob: Blob | MediaSource) => `blob:mock-${Math.random().toString(36).slice(2)}`);
const revokeObjectURL = vi.fn((_url: string) => {});
URL.createObjectURL = createObjectURL;
URL.revokeObjectURL = revokeObjectURL;

const DRM_XML = `<?xml version="1.0"?><encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/><enc:CipherData><enc:CipherReference URI="OEBPS/text/ch1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>`;
const FONT_XML = `<?xml version="1.0"?><encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><enc:CipherData><enc:CipherReference URI="OEBPS/fonts/book.otf"/></enc:CipherData></enc:EncryptedData></encryption>`;

const toBytes = (v: string | Uint8Array): Uint8Array<ArrayBuffer> =>
  (typeof v === "string" ? strToU8(v) : v) as Uint8Array<ArrayBuffer>;

function epubWith(files: Record<string, string | Uint8Array>): Uint8Array {
  const zip = unzipSync(makeEpub());
  for (const [name, content] of Object.entries(files)) zip[name] = toBytes(content);
  return zipSync(zip, { level: 6 });
}

function makeCoverEpub(): Uint8Array {
  const zip = unzipSync(makeEpub());
  const opf = new TextDecoder().decode(zip["OEBPS/content.opf"]!);
  zip["OEBPS/content.opf"] = toBytes(
    opf.replace("</manifest>", '<item id="cover" href="images/cover.png" media-type="image/png" properties="cover-image"/></manifest>'),
  );
  zip["OEBPS/images/cover.png"] = toBytes(PNG_2x2);
  return zipSync(zip, { level: 6 });
}

const chapterFile = (title: string, body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title><link rel="stylesheet" href="../style.css"/></head><body><h1>${title}</h1>${body}</body></html>`;

/** A cover image whose file name is also mentioned in chapter one's text. */
function makeNamedCoverEpub(): Uint8Array {
  const zip = unzipSync(makeCoverEpub());
  const ch1 = new TextDecoder().decode(zip["OEBPS/text/ch1.xhtml"]!);
  zip["OEBPS/text/ch1.xhtml"] = toBytes(ch1.replace("It was a bright cold day.", "cover.png is the file name."));
  return zipSync(zip, { level: 6 });
}

/** Chapter one links to a local fragment and to chapter two. */
function makeLinksEpub(): Uint8Array {
  return epubWith({
    "OEBPS/text/ch1.xhtml": chapterFile(
      "Chapter One",
      '<p>It was a bright cold day.</p><p><a id="to-local" href="#here">Local note</a></p><p id="here">A note.</p><p><a id="to-two" href="ch2.xhtml#spot">Chapter two</a></p>',
    ),
    "OEBPS/text/ch2.xhtml": chapterFile("Chapter Two", '<p id="spot">The end.</p>'),
  });
}

/** A book whose publisher CSS paints black text on white. */
function makeStyledEpub(): Uint8Array {
  return epubWith({
    "OEBPS/style.css": "p{color:rgb(0,0,0);background-color:rgb(255,255,255)}img{background-color:rgb(1,2,3)}",
  });
}

function sourceOf(data: Uint8Array, name = "book.epub", path?: string): FileSource {
  const bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  return {
    id: `test-${name}`,
    name,
    size: bytes.byteLength,
    path: path ?? `C:\\Books\\${name}`,
    readAll: async () => bytes,
    readRange: async (start, end) => bytes.slice(start, end),
    url: async () => "blob:mock",
    release: () => {},
  };
}

const detection = { kind: "epub" as const, ext: "epub", by: "signature" as const, label: "EPUB book" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("reading position and settings storage", () => {
  beforeEach(() => localStorage.clear());

  it("keys a position by path and size and clamps the ratio", () => {
    const source = sourceOf(makeEpub(), "a.epub", "C:\\Books\\a.epub");
    expect(readingKey(source)).toBe(`C:\\Books\\a.epub|${source.size}`);
    saveEpubPosition(readingKey(source), { spine: 1, ratio: 0.5 });
    expect(loadEpubPosition(readingKey(source))).toEqual({ spine: 1, ratio: 0.5 });
    saveEpubPosition(readingKey(source), { spine: 0, ratio: 2 });
    expect(loadEpubPosition(readingKey(source))).toEqual({ spine: 0, ratio: 1 });
    expect(loadEpubPosition("some other book")).toBeUndefined();
  });

  it("remembers theme, text size, line spacing and TOC visibility", () => {
    expect(loadEpubSettings()).toEqual({ theme: "light", fontScale: 1, lineHeight: 1.6, tocOpen: true });
    saveEpubSettings({ theme: "sepia", fontScale: 1.3, lineHeight: 2, tocOpen: false });
    expect(loadEpubSettings()).toEqual({ theme: "sepia", fontScale: 1.3, lineHeight: 2, tocOpen: false });
  });

  it("starts with the contents closed on a narrow screen", () => {
    const original = window.matchMedia;
    (window as any).matchMedia = () => ({ matches: true });
    try {
      expect(loadEpubSettings().tocOpen).toBe(false);
    } finally {
      (window as any).matchMedia = original;
    }
  });

  it("survives corrupted or hostile stored values", () => {
    localStorage.setItem("uniview.epub.v1", "{not json");
    expect(loadEpubSettings()).toEqual({ theme: "light", fontScale: 1, lineHeight: 1.6, tocOpen: true });
    expect(loadEpubPosition("x")).toBeUndefined();
    localStorage.setItem("uniview.epub.v1", JSON.stringify({ settings: { theme: "purple", fontScale: 99, lineHeight: 0 } }));
    expect(loadEpubSettings()).toEqual({ theme: "light", fontScale: 1, lineHeight: 1.6, tocOpen: true });
  });
});

describe("EpubViewer", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    revokeObjectURL.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    await act(async () => {
      await sleep(0);
    });
    container.remove();
  });

  async function open(source: FileSource, active = true) {
    await act(async () => {
      root.render(<EpubViewer source={source} detection={detection} onReady={() => {}} onOpen={() => {}} active={active} />);
    });
    await act(async () => {
      await sleep(80);
    });
  }

  const position = () => container.querySelector("[data-testid='epub-position']")?.textContent;

  async function press(key: string, init: KeyboardEventInit = {}) {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    });
  }

  const frame = () => container.querySelector("iframe") as HTMLIFrameElement;
  const frameDoc = () => frame().contentDocument!;
  const frameWin = () => frame().contentWindow as any;

  /** jsdom loads about:blank for an iframe, never its srcdoc: write the chapter into the frame like a browser would. */
  async function loadChapter() {
    const iframe = frame();
    const doc = iframe.contentDocument!;
    doc.open();
    doc.write(iframe.getAttribute("srcdoc") ?? "");
    doc.close();
    await act(async () => {
      await sleep(40);
    });
  }

  /** Click an element inside the chapter frame, from the frame's own realm. */
  async function clickInside(id: string) {
    const doc = frameDoc();
    const win = frameWin();
    const el = doc.getElementById(id)!;
    await act(async () => {
      el.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
      await sleep(20);
    });
  }

  it("says plainly when a book is DRM-protected and shows no page", async () => {
    await open(sourceOf(epubWith({ "META-INF/encryption.xml": DRM_XML })));
    expect(container.querySelector("[data-testid='epub-drm']")?.textContent).toMatch(/protected by DRM/i);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).not.toContain("It was a bright cold day.");
  });

  it("warns about obfuscated fonts but still opens the book", async () => {
    await open(sourceOf(epubWith({ "META-INF/encryption.xml": FONT_XML })));
    expect(container.textContent).toContain("fallback font");
    expect(container.querySelector("iframe")).not.toBeNull();
  });

  it("shows the cover first, then opens the first chapter", async () => {
    await open(sourceOf(makeCoverEpub()));
    expect(container.querySelector("[data-testid='epub-cover']")).not.toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain("The Test Book");
    const start = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Start reading");
    expect(start).toBeDefined();
    await act(async () => start!.click());
    expect(container.querySelector("[data-testid='epub-cover']")).toBeNull();
    expect(container.querySelector("iframe")).not.toBeNull();
    expect(position()).toBe("Chapter 1 of 2 · 0 %");
  });

  it("starts at chapter one when the cover is skipped forward", async () => {
    await open(sourceOf(makeCoverEpub()));
    await act(async () => (container.querySelector("button[aria-label='Next chapter']") as HTMLButtonElement).click());
    expect(position()).toBe("Chapter 1 of 2 · 0 %");
  });

  it("reopens at the remembered chapter without the cover", async () => {
    const source = sourceOf(makeCoverEpub());
    saveEpubPosition(readingKey(source), { spine: 1, ratio: 0.5 });
    await open(source);
    expect(container.querySelector("[data-testid='epub-cover']")).toBeNull();
    expect(position()).toBe("Chapter 2 of 2 · 75 %");
  });

  it("reopens on the cover when the book was closed without reading", async () => {
    const source = sourceOf(makeCoverEpub());
    await open(source);
    expect(container.querySelector("[data-testid='epub-cover']")).not.toBeNull();
    await act(async () => root.unmount());
    expect(loadEpubPosition(readingKey(source))).toBeUndefined();
    root = createRoot(container);
    await open(source);
    expect(container.querySelector("[data-testid='epub-cover']")).not.toBeNull();
  });

  it("reopens inside the chapter where the book was closed", async () => {
    const source = sourceOf(makeEpub());
    await open(source);
    await press("PageDown");
    expect(position()).toBe("Chapter 2 of 2 · 50 %");
    await act(async () => root.unmount());
    expect(loadEpubPosition(readingKey(source))).toEqual({ spine: 1, ratio: 0 });
    root = createRoot(container);
    await open(source);
    expect(container.querySelector("[data-testid='epub-cover']")).toBeNull();
    expect(position()).toBe("Chapter 2 of 2 · 50 %");
  });

  it("turns pages with arrows, PageDown/PageUp and Space, and keeps Alt+arrows for chapters", async () => {
    await open(sourceOf(makeEpub()));
    expect(position()).toBe("Chapter 1 of 2 · 0 %");
    await press("ArrowRight");
    expect(position()).toBe("Chapter 2 of 2 · 50 %");
    await press("PageUp");
    expect(position()).toBe("Chapter 1 of 2 · 0 %");
    await press("PageDown");
    expect(position()).toBe("Chapter 2 of 2 · 50 %");
    await press(" ", { shiftKey: true });
    expect(position()).toBe("Chapter 1 of 2 · 0 %");
    await press(" ", {});
    expect(position()).toBe("Chapter 2 of 2 · 50 %");
    await press("ArrowLeft", { altKey: true });
    expect(position()).toBe("Chapter 1 of 2 · 0 %");
    await press("ArrowRight", { altKey: true });
    expect(position()).toBe("Chapter 2 of 2 · 50 %");
  });

  it("ignores page keys when the tab is inactive or focus is in an input", async () => {
    await open(sourceOf(makeEpub()), false);
    await press("ArrowRight");
    expect(position()).toBe("Chapter 1 of 2 · 0 %");

    await act(async () => root.unmount());
    root = createRoot(container);
    await open(sourceOf(makeEpub()));
    const input = document.createElement("input");
    container.appendChild(input);
    input.focus();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    });
    expect(position()).toBe("Chapter 1 of 2 · 0 %");
  });

  it("keeps chapter resources through a StrictMode remount and frees them when the book closes", async () => {
    revokeObjectURL.mockClear();
    await act(async () => {
      root.render(
        <StrictMode>
          <EpubViewer source={sourceOf(makeEpub())} detection={detection} onReady={() => {}} onOpen={() => {}} />
        </StrictMode>,
      );
    });
    await act(async () => {
      await sleep(80);
    });
    const html = container.querySelector("[data-testid='epub-frame']")?.getAttribute("srcdoc") ?? "";
    const imageUrl = /src="(blob:[^"]+)"/.exec(html)?.[1];
    expect(imageUrl).toBeDefined();
    expect(revokeObjectURL).not.toHaveBeenCalledWith(imageUrl);
    await act(async () => root.unmount());
    await act(async () => {
      await sleep(20);
    });
    expect(revokeObjectURL).toHaveBeenCalled();
    root = createRoot(container);
  });

  it("saves the current chapter when the page is put away", async () => {
    const source = sourceOf(makeEpub());
    await open(source);
    await press("PageDown");
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(loadEpubPosition(readingKey(source))?.spine).toBe(1);
  });

  it("applies and remembers reading theme and line spacing", async () => {
    await open(sourceOf(makeEpub()));
    const theme = container.querySelector("select[aria-label='Reading theme']") as HTMLSelectElement;
    await act(async () => {
      theme.value = "dark";
      theme.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(loadEpubSettings().theme).toBe("dark");
    const doc = container.querySelector("iframe")!.contentDocument;
    expect(doc?.documentElement.dataset.uvTheme).toBe("dark");

    const spacing = container.querySelector("select[aria-label='Line spacing']") as HTMLSelectElement;
    await act(async () => {
      spacing.value = "2";
      spacing.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(loadEpubSettings().lineHeight).toBe(2);
    expect(doc?.documentElement.style.getPropertyValue("--uv-lh")).toBe("2");
  });

  it("shows a declared cover even when the first chapter mentions its file name", async () => {
    await open(sourceOf(makeNamedCoverEpub()));
    expect(container.querySelector("[data-testid='epub-cover']")).not.toBeNull();
  });

  it("follows in-book links from inside the chapter frame", async () => {
    await open(sourceOf(makeLinksEpub()));
    await loadChapter();
    const win = frameWin();
    win.Element.prototype.scrollIntoView = function (this: Element) {
      win.__scrolled = this.id;
    };

    await clickInside("to-local");
    expect(win.__scrolled).toBe("here");
    expect(position()).toBe("Chapter 1 of 2 · 0 %");

    await clickInside("to-two");
    expect(position()).toBe("Chapter 2 of 2 · 50 %");
    await loadChapter();
    expect(win.__scrolled).toBe("spot");
    expect(frameDoc().getElementById("spot")?.textContent).toContain("The end.");
  });

  it("keeps publisher text readable on the dark theme and leaves images alone", async () => {
    await open(sourceOf(makeStyledEpub()));
    await loadChapter();
    const theme = container.querySelector("select[aria-label='Reading theme']") as HTMLSelectElement;
    await act(async () => {
      theme.value = "dark";
      theme.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const win = frameWin();
    const doc = frameDoc();
    expect(win.getComputedStyle(doc.querySelector("p")!).color).toBe("rgb(230, 225, 216)");
    expect(win.getComputedStyle(doc.querySelector("p")!).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(win.getComputedStyle(doc.querySelector("img")!).backgroundColor).toBe("rgb(1, 2, 3)");
  });

  it("keeps publisher text readable on the sepia theme and leaves images alone", async () => {
    await open(sourceOf(makeStyledEpub()));
    await loadChapter();
    const theme = container.querySelector("select[aria-label='Reading theme']") as HTMLSelectElement;
    await act(async () => {
      theme.value = "sepia";
      theme.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const win = frameWin();
    const doc = frameDoc();
    expect(win.getComputedStyle(doc.querySelector("p")!).color).toBe("rgb(91, 70, 54)");
    expect(win.getComputedStyle(doc.querySelector("p")!).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(win.getComputedStyle(doc.querySelector("img")!).backgroundColor).toBe("rgb(1, 2, 3)");
  });

  it("restores the saved scroll position inside the frame, not just the label", async () => {
    const source = sourceOf(makeEpub());
    saveEpubPosition(readingKey(source), { spine: 0, ratio: 0.5 });
    // jsdom has no layout: give the frame a page 900px taller than its viewport as soon as it is inserted,
    // before its first load event runs the restore.
    const layout = { top: 0 };
    const observer = new MutationObserver(() => {
      const iframe = container.querySelector("iframe");
      const doc = iframe?.contentDocument;
      if (!doc || (doc as any).__fakeLayout) return;
      (doc as any).__fakeLayout = true;
      const se = doc.documentElement;
      Object.defineProperty(doc, "scrollingElement", { configurable: true, get: () => se });
      Object.defineProperty(se, "scrollHeight", { configurable: true, get: () => 1000 });
      Object.defineProperty(se, "clientHeight", { configurable: true, get: () => 100 });
      Object.defineProperty(se, "scrollTop", { configurable: true, get: () => layout.top, set: (v: number) => { layout.top = v; } });
    });
    observer.observe(container, { childList: true, subtree: true });
    await open(source);
    observer.disconnect();
    expect(position()).toBe("Chapter 1 of 2 · 25 %");
    expect(layout.top).toBe(450);
  });
});
