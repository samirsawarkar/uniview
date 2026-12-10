import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FontInfo } from "../../src/core/font-info";
import type { Detection, FileSource } from "../../src/core/types";
import { detect } from "../../src/core/detect";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const holder = vi.hoisted(() => ({ info: null as FontInfo | null, faces: null as FontInfo[] | null }));

vi.mock("../../src/core/font-info", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/font-info")>();
  return {
    ...actual,
    parseFontInfo: async (_bytes: Uint8Array, faceIndex = 0) => (holder.faces ?? [])[faceIndex] ?? holder.info!,
    extractFace: (bytes: Uint8Array) => bytes,
  };
});

const FontViewer = (await import("../../src/viewers/FontViewer")).default;

const asciiCodepoints = Array.from({ length: 95 }, (_, index) => 0x20 + index);

function makeInfo(patch: Partial<FontInfo> = {}): FontInfo {
  return {
    valid: true,
    truncated: false,
    format: "TrueType",
    faceCount: 1,
    names: {
      family: "Test Sans",
      subfamily: "Regular",
      fullName: "Test Sans Regular",
      postScriptName: "TestSans-Regular",
      version: "Version 1.000",
      copyright: "Copyright 2026 Test Foundry",
      trademark: "",
      manufacturer: "Test Foundry",
      designer: "A. Designer",
      description: "",
      licence: "SIL Open Font License 1.1",
      licenceUrl: "https://example.org/ofl",
      vendorUrl: "",
      designerUrl: "",
      uniqueId: "TestSans;1.000",
    },
    unitsPerEm: 1000,
    glyphCount: 900,
    weightClass: 400,
    widthClass: 5,
    capHeight: 700,
    xHeight: 500,
    fsType: 0,
    embedding: "Installable embedding allowed",
    isVariable: false,
    axes: [],
    instances: [],
    features: ["kern"],
    codepoints: asciiCodepoints,
    blocks: [{ name: "Basic Latin", start: 0x20, end: 0x7e, count: asciiCodepoints.length }],
    hasLatin: true,
    note: "",
    ...patch,
  };
}

/** A second face that only covers Kana, so the sample and the metadata must both change. */
function makeSecondFace(): FontInfo {
  const codepoints = [...new Set([..."こんにちは世界、これはフォントの見本です。"].map((char) => char.codePointAt(0)!))];
  return makeInfo({
    format: "Collection",
    faceCount: 2,
    names: { ...makeInfo().names, family: "Second Face", subfamily: "Kana", fullName: "Second Face Kana", postScriptName: "SecondFace-Kana" },
    hasLatin: false,
    codepoints,
    blocks: [{ name: "Hiragana", start: 0x3041, end: 0x3096, count: codepoints.length }],
  });
}

function makeSource(name = "Test.ttf") {
  const bytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x00, 0x01]);
  return {
    id: "font-1",
    name,
    size: bytes.byteLength,
    readAll: async () => bytes.buffer.slice(0) as ArrayBuffer,
    readRange: async (start: number, end: number) => bytes.buffer.slice(start, end) as ArrayBuffer,
    url: async () => "blob:test",
    release: () => {},
  } satisfies FileSource;
}

class FakeFontFace {
  constructor(
    public family: string,
    public source: ArrayBuffer | string,
  ) {}
  load() {
    return Promise.resolve(this);
  }
}

describe("FontViewer", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    holder.info = makeInfo();
    holder.faces = null;
    localStorage.clear();
    (globalThis as any).FontFace = FakeFontFace;
    (globalThis as any).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    Object.defineProperty(document, "fonts", { configurable: true, value: { add: vi.fn(), delete: vi.fn() } });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  async function render(options: { detection?: Detection; name?: string; active?: boolean } = {}) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <FontViewer
          source={makeSource(options.name ?? "Test.ttf")}
          detection={options.detection ?? { kind: "font", label: "Font", ext: "ttf", by: "extension" }}
          onReady={() => {}}
          onOpen={() => {}}
          active={options.active ?? true}
        />,
      );
    });
  }

  const q = <T extends Element>(selector: string) => container!.querySelector(selector) as T | null;
  const qa = (selector: string) => [...container!.querySelectorAll(selector)] as HTMLElement[];

  async function click(element: Element | null) {
    expect(element).toBeTruthy();
    await act(async () => {
      element!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  async function openTab(name: string) {
    await click(qa('[role="tab"]').find((tab) => tab.textContent === name) ?? null);
  }

  async function setValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null, value: string) {
    expect(element).toBeTruthy();
    const proto =
      element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
      element!.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
  }

  it("draws the sample text at the default preview size", async () => {
    await render();
    const sheet = q('[data-testid="font-sheet"]')!;
    expect(sheet.textContent).toContain("The quick brown fox jumps over the lazy dog");
    const lines = qa(".fv-line");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.getAttribute("style")).toContain("font-size: 48px");
  });

  it("sets the preview size with the size slider, leaving line height separate", async () => {
    await render();
    const size = q<HTMLInputElement>('input[aria-label="Font size"]');
    expect(size).toBeTruthy();
    expect(size!.min).toBe("8");
    expect(size!.max).toBe("200");

    await setValue(size, "136");
    expect(q(".fv-line")!.getAttribute("style")).toContain("font-size: 136px");
    expect(q('[data-testid="font-sheet"]')!.getAttribute("style")).toContain("line-height: 1.3");

    await setValue(q<HTMLInputElement>('input[aria-label="Line height"]'), "2");
    expect(q('[data-testid="font-sheet"]')!.getAttribute("style")).toContain("line-height: 2");
    expect(q(".fv-line")!.getAttribute("style")).toContain("font-size: 136px");

    const stored = JSON.parse(localStorage.getItem("uniview.font.v1") ?? "{}");
    expect(stored.size).toBe(136);
    expect(stored.lineHeight).toBe(2);
  });

  it("reports the font's own metadata on the Details tab", async () => {
    await render();
    await openTab("Details");
    const text = q(".fv-details")!.textContent!;
    expect(text).toContain("Test Sans");
    expect(text).toContain("Version 1.000");
    expect(text).toContain("Installable embedding allowed");
    expect(text).toContain("900");
    expect(text).toContain("SIL Open Font License 1.1");
  });

  it("virtualises the character map and moves the window when scrolled", async () => {
    holder.info = makeInfo({ codepoints: Array.from({ length: 5000 }, (_, index) => 0x4e00 + index), blocks: [] });
    await render();
    await openTab("Characters");

    const cells = qa(".fv-cell");
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.length).toBeLessThan(300);
    const first = Number(cells[0]!.dataset.cp);
    expect(first).toBe(0x4e00);

    const map = q(".fv-map") as HTMLElement;
    await act(async () => {
      Object.defineProperty(map, "scrollTop", { configurable: true, value: 4000 });
      map.dispatchEvent(new Event("scroll"));
    });

    const after = Number(qa(".fv-cell")[0]!.dataset.cp);
    expect(after).toBeGreaterThan(first);
  });

  it("copies a character when its cell is clicked", async () => {
    await render();
    await openTab("Characters");
    const cell = qa(".fv-cell").find((item) => Number(item.dataset.cp) === 0x41)!;
    await click(cell);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("A");
    expect(q(".fv-hint")!.textContent).toContain("Copied U+0041");
  });

  it("opens a glyph dialog on double-click and closes it with Escape", async () => {
    await render();
    await openTab("Characters");
    const cell = qa(".fv-cell").find((item) => Number(item.dataset.cp) === 0x41)!;

    await act(async () => {
      cell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    const dialog = q('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog!.textContent).toContain("U+0041");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(q('[role="dialog"]')).toBeNull();
  });

  it("leaves the glyph dialog alone when the tab is not active", async () => {
    await render({ active: false });
    await openTab("Characters");
    const cell = qa(".fv-cell").find((item) => Number(item.dataset.cp) === 0x41)!;

    await act(async () => {
      cell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(q('[role="dialog"]')).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(q('[role="dialog"]')).toBeTruthy();
  });

  it("drives variable axes from a named instance", async () => {
    holder.info = makeInfo({
      isVariable: true,
      axes: [
        { tag: "wght", name: "Weight", min: 100, default: 400, max: 900 },
        { tag: "wdth", name: "Width", min: 75, default: 100, max: 125 },
      ],
      instances: [{ name: "Bold", coordinates: { wght: 700, wdth: 100 } }],
    });
    await render();

    expect(q('input[aria-label="Weight"]')).toBeTruthy();
    const select = q<HTMLSelectElement>('select[aria-label="Named instance"]')!;
    await act(async () => {
      select.value = "0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const style = q(".fv-line")!.getAttribute("style") ?? "";
    expect(style).toContain("wght");
    expect(style).toContain("700");
  });

  it("remembers the sample text for the next visit", async () => {
    await render();
    const area = q<HTMLTextAreaElement>('textarea[aria-label="Sample text"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(area, "Hamburgefonstiv 123");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const stored = JSON.parse(localStorage.getItem("uniview.font.v1") ?? "{}");
    expect(stored.text).toBe("Hamburgefonstiv 123");

    await act(async () => root?.unmount());
    container!.remove();
    container = null;
    root = null;
    await render();
    expect(q<HTMLTextAreaElement>('textarea[aria-label="Sample text"]')!.value).toBe("Hamburgefonstiv 123");
  });

  it("still shows metadata when the font cannot be drawn", async () => {
    (globalThis as any).FontFace = class extends FakeFontFace {
      override load() {
        return Promise.reject(new Error("bad outlines"));
      }
    };
    await render();
    expect(q('[role="alert"]')!.textContent).toContain("bad outlines");
    expect(q(".fv-details")!.textContent).toContain("Test Sans");
  });

  it("keeps the face picker visible when the first face fails to load", async () => {
    holder.faces = [makeInfo({ format: "Collection", faceCount: 2 }), makeSecondFace()];
    let loads = 0;
    (globalThis as any).FontFace = class extends FakeFontFace {
      override load() {
        loads += 1;
        return loads === 1 ? Promise.reject(new Error("bad outlines")) : Promise.resolve(this);
      }
    };
    await render();

    expect(q('[role="alert"]')!.textContent).toContain("bad outlines");
    const select = q<HTMLSelectElement>('select[aria-label="Face"]');
    expect(select?.options).toHaveLength(2);

    await setValue(select, "1");
    expect(q('[role="alert"]')).toBeNull();
    expect(q(".fv-line")).toBeTruthy();
  });

  it("picks a collection's second face and changes the preview and metadata", async () => {
    holder.faces = [makeInfo({ format: "Collection", faceCount: 2 }), makeSecondFace()];
    await render();
    expect(q(".fv-line")!.textContent).toContain("The quick brown fox");
    expect(q(".fv-script")!.textContent).toContain("Latin");

    await openTab("Details");
    expect(q(".fv-details")!.textContent).toContain("Test Sans");
    expect(q(".fv-details")!.textContent).toContain("Showing face");

    await openTab("Sample");
    await setValue(q<HTMLSelectElement>('select[aria-label="Face"]'), "1");

    expect(q(".fv-line")!.textContent).toBe("こんにちは世界、これはフォントの見本です。");
    expect(q(".fv-script")!.textContent).toContain("Kana");

    await openTab("Details");
    const details = q(".fv-details")!.textContent!;
    expect(details).toContain("Second Face");
    expect(details).toContain("SecondFace-Kana");
  });

  it("offers a face picker for collections", async () => {
    holder.info = makeInfo({ format: "Collection", faceCount: 2 });
    await render();
    const select = q<HTMLSelectElement>('select[aria-label="Face"]')!;
    expect(select.options).toHaveLength(2);
  });

  it("opens a .ttc collection with the face picker", async () => {
    holder.info = makeInfo({ format: "Collection", faceCount: 2 });
    const ttcf = new Uint8Array([0x74, 0x74, 0x63, 0x66, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02]);
    const detection = detect("Test.ttc", ttcf);
    expect(detection.kind).toBe("font");

    await render({ detection, name: "Test.ttc" });
    const select = q<HTMLSelectElement>('select[aria-label="Face"]');
    expect(select?.options).toHaveLength(2);
  });
});
