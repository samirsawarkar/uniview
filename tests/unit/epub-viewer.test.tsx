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
});
