// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";
import DocxViewer from "../../src/viewers/DocxViewer";
import LegacyOfficeViewer from "../../src/viewers/LegacyOfficeViewer";
import {
  collectOutline,
  countWords,
  headingLevelOf,
  headingLevelsFromDoc,
  lastIndexAtMost,
  visiblePage,
} from "../../src/viewers/docx/layout";
import { metafileToPng } from "../../src/viewers/metafile";
import type { Detection, FileSource } from "../../src/core/types";

vi.mock("../../src/viewers/metafile", () => ({
  metafileToPng: vi.fn(async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" })),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.requestAnimationFrame === "undefined") {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)) as unknown as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as unknown as typeof cancelAnimationFrame;
}

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function zipFiles(files: Record<string, string | Uint8Array>): Uint8Array {
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, data]) => [name, typeof data === "string" ? strToU8(data) : data])));
}

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;

function makeDocx(body: string): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS}><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`;
  return zipFiles({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    "_rels/.rels": ROOT_RELS,
    "word/document.xml": documentXml,
  });
}

const COMMENTS_PART = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments ${W_NS}><w:comment w:id="0" w:author="Ada Lovelace" w:date="2026-01-01T00:00:00Z"><w:p><w:r><w:t>Please tighten this paragraph.</w:t></w:r></w:p></w:comment></w:comments>`;

function makeCommentDocx(): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS}><w:body><w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Reviewed text</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`;
  return zipFiles({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>`,
    "_rels/.rels": ROOT_RELS,
    "word/document.xml": documentXml,
    "word/_rels/document.xml.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdComments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>`,
    "word/comments.xml": COMMENTS_PART,
  });
}

function pictureParagraph(relId: string): string {
  return `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="${relId}"/></pic:blipFill><pic:spPr><a:xfrm><a:ext cx="914400" cy="914400"/></a:xfrm></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

function makePictureDocx(): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${pictureParagraph("rIdEmf")}${pictureParagraph("rIdWmf")}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`;
  return zipFiles({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="emf" ContentType="image/x-emf"/><Default Extension="wmf" ContentType="image/x-wmf"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    "_rels/.rels": ROOT_RELS,
    "word/document.xml": documentXml,
    "word/_rels/document.xml.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdEmf" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.emf"/><Relationship Id="rIdWmf" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image2.wmf"/></Relationships>`,
    "word/media/image1.emf": new Uint8Array([1, 2, 3]),
    "word/media/image2.wmf": new Uint8Array([4, 5, 6]),
  });
}

const SPLIT_MATCH_DOC = makeDocx(
  `<w:p><w:r><w:t>Hel</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>lo</w:t></w:r></w:p>`,
);

const SPLIT_MATCH_TWICE_DOC = makeDocx(
  `<w:p><w:r><w:t>Hel</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>lo</w:t></w:r><w:r><w:t xml:space="preserve"> hello</w:t></w:r></w:p>`,
);

const RICH_DOC = makeDocx(`
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Project Charter</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">UniView opens every file offline.</w:t></w:r></w:p>
<w:p><w:ins w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:t xml:space="preserve">Added text </w:t></w:r></w:ins><w:del w:id="2" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>Removed text</w:delText></w:r></w:del></w:p>
<w:p><w:r><w:br w:type="page"/></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Second Page</w:t></w:r></w:p>
<w:p><w:r><w:t>The end.</w:t></w:r></w:p>`);

function makeSource(bytes: Uint8Array, name = "doc.docx"): FileSource {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return {
    id: name,
    name,
    size: bytes.byteLength,
    readAll: async () => buffer.slice(0),
    readRange: async (start, end) => buffer.slice(start, end),
    url: async () => "blob:test",
    release: () => {},
  };
}

const DOCX: Detection = { kind: "docx", label: "Word document", ext: "docx", by: "extension" };
const LEGACY: Detection = { kind: "legacy-office", label: "Word 97–2003 document", ext: "doc", by: "extension" };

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
    rerender(next: React.ReactElement) {
      act(() => root.render(next));
    },
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

async function waitFor(check: () => boolean, label = "condition", timeout = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${label}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

function key(target: EventTarget, init: KeyboardEventInit): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}

function type(input: HTMLInputElement, value: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function rect(top: number, bottom: number, width = 600, height = bottom - top): DOMRect {
  return { top, bottom, left: 0, right: width, width, height, x: 0, y: top, toJSON() {} } as DOMRect;
}

describe("docx layout helpers", () => {
  it("recognises heading classes and outline levels from the parsed document", () => {
    const heading = document.createElement("p");
    heading.className = "docx_heading1";
    expect(headingLevelOf(heading)).toBe(1);

    const second = document.createElement("p");
    second.className = "docx_heading-3";
    expect(headingLevelOf(second)).toBe(3);

    const custom = document.createElement("p");
    custom.className = "docx_myheading";
    const levels = headingLevelsFromDoc({
      stylesPart: { styles: [{ id: "MyHeading", name: "My Heading", paragraphProps: { outlineLevel: 1 } }] },
    });
    expect(levels.get("myheading")).toBe(2);
    expect(headingLevelOf(custom, levels)).toBe(2);
    expect(headingLevelOf(document.createElement("p"))).toBeNull();
  });

  it("collects outline items in order, skips empty headings, and assigns anchor ids", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p class="docx_heading1">One</p><p>Body</p><p class="docx_heading2"> Two </p><p class="docx_heading2"></p>';
    const items = collectOutline(root);
    expect(items.map((i) => [i.level, i.text])).toEqual([
      [1, "One"],
      [2, "Two"],
    ]);
    expect(items[0]?.el.id).toBe("docx-h-0");
    expect(items[1]?.el.id).toBe("docx-h-1");
  });

  it("picks the page with the most visible height", () => {
    expect(visiblePage([rect(-700, 92), rect(92, 884)], { top: 100, bottom: 800 })).toBe(1);
    expect(visiblePage([rect(100, 500), rect(500, 900)], { top: 0, bottom: 600 })).toBe(0);
  });

  it("finds cached offsets with a binary search", () => {
    expect(lastIndexAtMost([], 100)).toBe(0);
    expect(lastIndexAtMost([10, 300, 600], 0)).toBe(0);
    expect(lastIndexAtMost([10, 300, 600], 350)).toBe(1);
    expect(lastIndexAtMost([10, 300, 600], 900)).toBe(2);
  });

  it("counts words and characters", () => {
    expect(countWords("  one two\nthree  ")).toEqual({ words: 3, chars: 17 });
    expect(countWords("")).toEqual({ words: 0, chars: 0 });
  });
});

describe("DocxViewer", () => {
  const originalScrollIntoView = Element.prototype.scrollIntoView;

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    Element.prototype.scrollIntoView = originalScrollIntoView;
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderDocx(active = true) {
    const onReady = vi.fn();
    const view = mount(<DocxViewer source={makeSource(RICH_DOC)} detection={DOCX} onReady={onReady} onOpen={() => {}} active={active} />);
    await waitFor(() => !!view.container.querySelector('[data-testid="docx-body"] section.docx'), "docx sections");
    return { view, onReady };
  }

  it("renders the document with a heading outline, page count and text statistics", async () => {
    const { view, onReady } = await renderDocx();
    const body = view.container.querySelector('[data-testid="docx-body"]')!;
    expect(body.textContent).toContain("Project Charter");
    expect(view.container.textContent).toContain("Page 1 of 2");
    expect(view.container.textContent).toMatch(/\d+ words/);
    await waitFor(() => onReady.mock.calls.length > 0, "onReady");

    const navButton = [...view.container.querySelectorAll("button")].find((b) => b.textContent === "Navigation");
    expect(navButton).toBeTruthy();
    act(() => navButton!.click());

    const nav = view.container.querySelector('nav[aria-label="Headings"]')!;
    const entries = [...nav.querySelectorAll("button")];
    expect(entries.map((b) => b.textContent)).toEqual(["Project Charter", "Second Page"]);
    expect(entries[0]?.style.paddingLeft).toBe("0px");
    expect(entries[1]?.style.paddingLeft).toBe("12px");

    const headingEl = body.querySelector(".docx_heading2") as HTMLElement;
    headingEl.scrollIntoView = vi.fn();
    act(() => (nav.querySelectorAll("button")[1] as HTMLButtonElement).click());
    expect(headingEl.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    view.unmount();
  });

  it("finds text with Ctrl+F, counts hits, steps with Enter and clears with Escape", async () => {
    const { view } = await renderDocx();
    const body = view.container.querySelector('[data-testid="docx-body"]')!;

    key(window, { key: "f", ctrlKey: true });
    const input = view.container.querySelector('input[aria-label="Find"]') as HTMLInputElement;
    expect(input).toBeTruthy();

    type(input, "e");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    const marks = body.querySelectorAll("mark.uv-find-hit");
    expect(marks.length).toBeGreaterThan(1);
    expect(view.container.textContent).toContain(`1 of ${marks.length}`);
    expect(marks[0]?.classList.contains("uv-find-current")).toBe(true);

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(view.container.textContent).toContain(`2 of ${marks.length}`);
    expect(marks[1]?.classList.contains("uv-find-current")).toBe(true);

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
    });
    expect(view.container.textContent).toContain(`1 of ${marks.length}`);

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(view.container.querySelector('input[aria-label="Find"]')).toBeNull();
    expect(body.querySelectorAll("mark.uv-find-hit")).toHaveLength(0);
    view.unmount();
  });

  it("counts a match split across inline runs once and keeps Enter on the complete match", async () => {
    const view = mount(<DocxViewer source={makeSource(SPLIT_MATCH_DOC, "split.docx")} detection={DOCX} onReady={() => {}} onOpen={() => {}} />);
    await waitFor(() => !!view.container.querySelector('[data-testid="docx-body"] section.docx'), "split match sections");
    const body = view.container.querySelector('[data-testid="docx-body"]')!;

    key(window, { key: "f", ctrlKey: true });
    const input = view.container.querySelector('input[aria-label="Find"]') as HTMLInputElement;
    type(input, "hello");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });

    const marks = [...body.querySelectorAll<HTMLElement>("mark.uv-find-hit")];
    expect(marks.map((mark) => mark.textContent)).toEqual(["Hel", "lo"]);
    expect(marks.every((mark) => mark.dataset.hit === "0")).toBe(true);
    expect(view.container.textContent).toContain("1 of 1");

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(view.container.textContent).toContain("1 of 1");
    expect(marks.every((mark) => mark.classList.contains("uv-find-current"))).toBe(true);
    view.unmount();
  });

  it("highlights every segment of the current match when stepping between hits", async () => {
    const view = mount(<DocxViewer source={makeSource(SPLIT_MATCH_TWICE_DOC, "split-twice.docx")} detection={DOCX} onReady={() => {}} onOpen={() => {}} />);
    await waitFor(() => !!view.container.querySelector('[data-testid="docx-body"] section.docx'), "split twice sections");
    const body = view.container.querySelector('[data-testid="docx-body"]')!;

    key(window, { key: "f", ctrlKey: true });
    const input = view.container.querySelector('input[aria-label="Find"]') as HTMLInputElement;
    type(input, "hello");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });

    const marks = [...body.querySelectorAll<HTMLElement>("mark.uv-find-hit")];
    expect(marks).toHaveLength(3);
    expect(view.container.textContent).toContain("1 of 2");
    expect(marks.filter((mark) => mark.classList.contains("uv-find-current"))).toHaveLength(2);

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(view.container.textContent).toContain("2 of 2");
    expect(marks.filter((mark) => mark.classList.contains("uv-find-current"))).toEqual([marks[2]]);

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
    });
    expect(view.container.textContent).toContain("1 of 2");
    expect(marks.filter((mark) => mark.classList.contains("uv-find-current"))).toEqual([marks[0], marks[1]]);
    view.unmount();
  });

  it("applies zoom presets and fit width", async () => {
    const { view } = await renderDocx();
    const body = view.container.querySelector('[data-testid="docx-body"]') as HTMLElement;
    const select = view.container.querySelector('select[aria-label="Zoom"]') as HTMLSelectElement;
    expect(select).toBeTruthy();

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(select, "2");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(parseFloat(body.style.zoom)).toBe(2);

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(select, "1");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(parseFloat(body.style.zoom)).toBe(1);

    const scroller = view.container.querySelector(".docx-scroll") as HTMLElement;
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 800 });
    const section = body.querySelector("section.docx") as HTMLElement;
    section.getBoundingClientRect = () => rect(0, 1000, 600, 1000);

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(select, "fit-width");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(parseFloat(body.style.zoom)).toBeCloseTo(752 / 600, 3);
    view.unmount();
  });

  it("scrolls by a page on PageDown/PageUp only while active", async () => {
    const { view } = await renderDocx(true);
    const scroller = view.container.querySelector(".docx-scroll") as HTMLElement;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });

    key(window, { key: "PageDown" });
    expect(scroller.scrollTop).toBe(450);
    key(window, { key: "PageUp" });
    expect(scroller.scrollTop).toBe(0);

    view.rerender(<DocxViewer source={makeSource(RICH_DOC)} detection={DOCX} onReady={() => {}} onOpen={() => {}} active={false} />);
    key(window, { key: "PageDown" });
    expect(scroller.scrollTop).toBe(0);
    view.unmount();
  });

  it("tracks the current page from scroll position", async () => {
    const { view } = await renderDocx();
    const scroller = view.container.querySelector(".docx-scroll") as HTMLElement;
    const body = view.container.querySelector('[data-testid="docx-body"]') as HTMLElement;
    const sections = [...body.querySelectorAll("section.docx")] as HTMLElement[];

    scroller.getBoundingClientRect = () => rect(0, 700, 800, 700);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 700 });
    sections[0]!.getBoundingClientRect = () => rect(-650, 50);
    sections[1]!.getBoundingClientRect = () => rect(50, 750);

    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    act(() => {
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await waitFor(() => view.container.textContent!.includes("Page 2 of 2"), "page 2");
    view.unmount();
  });

  it("tracks the active heading from cached offsets while scrolling", async () => {
    const { view } = await renderDocx();
    const scroller = view.container.querySelector(".docx-scroll") as HTMLElement;
    const body = view.container.querySelector('[data-testid="docx-body"]') as HTMLElement;
    act(() => ([...view.container.querySelectorAll("button")].find((b) => b.textContent === "Navigation") as HTMLButtonElement).click());

    const headings = [...body.querySelectorAll<HTMLElement>("[data-docx-heading]")];
    expect(headings).toHaveLength(2);
    headings[0]!.getBoundingClientRect = () => rect(10, 30);
    headings[1]!.getBoundingClientRect = () => rect(400, 420);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 700 });

    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    scroller.scrollTop = 410;
    act(() => {
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await waitFor(() => view.container.querySelector("nav button.active")?.textContent === "Second Page", "active heading");
    view.unmount();
  });

  it("keeps layout reads bounded per scroll with 5,000 headings", async () => {
    const manyHeadings = Array.from(
      { length: 5000 },
      (_, i) => `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Heading ${i}</w:t></w:r></w:p>`,
    ).join("");
    const view = mount(<DocxViewer source={makeSource(makeDocx(manyHeadings))} detection={DOCX} onReady={() => {}} onOpen={() => {}} />);
    await waitFor(() => !!view.container.querySelector('[data-testid="docx-body"] section.docx'), "docx sections", 20000);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    const scroller = view.container.querySelector(".docx-scroll") as HTMLElement;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 700 });
    const rectReads = vi.spyOn(Element.prototype, "getBoundingClientRect");
    for (let i = 0; i < 10; i += 1) {
      act(() => {
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 16));
      });
    }
    expect(rectReads.mock.calls.length).toBeLessThanOrEqual(2);
    view.unmount();
  });

  it("shows tracked changes by default and hides them when markup is turned off", async () => {
    const { view } = await renderDocx();
    const body = view.container.querySelector('[data-testid="docx-body"]')!;
    expect(body.querySelector("ins")?.textContent).toContain("Added text");
    expect(body.querySelector("del")?.textContent).toContain("Removed text");

    const markup = [...view.container.querySelectorAll("button")].find((b) => b.textContent === "Markup") as HTMLButtonElement;
    expect(markup.getAttribute("aria-pressed")).toBe("true");
    act(() => markup.click());

    await waitFor(() => !view.container.querySelector('[data-testid="docx-body"] del') && body.textContent!.includes("Added text"), "markup re-render");
    expect(body.textContent).toContain("Added text");
    expect(body.textContent).not.toContain("Removed text");
    const nextMarkup = [...view.container.querySelectorAll("button")].find((b) => b.textContent === "Markup") as HTMLButtonElement;
    expect(nextMarkup.getAttribute("aria-pressed")).toBe("false");
    view.unmount();
  });

  it("renders comment markers and comment text, and hides them when markup is off", async () => {
    const view = mount(<DocxViewer source={makeSource(makeCommentDocx(), "comments.docx")} detection={DOCX} onReady={() => {}} onOpen={() => {}} />);
    await waitFor(() => !!view.container.querySelector('[data-testid="docx-body"] section.docx'), "comment doc sections");
    const body = view.container.querySelector('[data-testid="docx-body"]')!;

    const popover = body.querySelector(".docx-comment-popover");
    expect(popover).toBeTruthy();
    expect(popover!.textContent).toContain("Ada Lovelace");
    expect(popover!.textContent).toContain("Please tighten this paragraph.");
    expect(body.querySelector(".docx-comment-ref")).toBeTruthy();

    const markup = [...view.container.querySelectorAll("button")].find((b) => b.textContent === "Markup") as HTMLButtonElement;
    act(() => markup.click());
    await waitFor(() => !view.container.querySelector(".docx-comment-ref"), "comments hidden");
    view.unmount();
  });

  it("lets keyboard users open and close comments from the marker", async () => {
    const view = mount(<DocxViewer source={makeSource(makeCommentDocx(), "comments.docx")} detection={DOCX} onReady={() => {}} onOpen={() => {}} />);
    await waitFor(() => !!view.container.querySelector('[data-testid="docx-body"] section.docx'), "comment doc sections");
    const marker = view.container.querySelector<HTMLElement>(".docx-comment-ref")!;

    expect(marker.tabIndex).toBe(0);
    expect(marker.getAttribute("role")).toBe("button");
    expect(marker.getAttribute("aria-label")).toBe("Comment by Ada Lovelace");
    expect(marker.getAttribute("aria-expanded")).toBe("false");

    act(() => marker.focus());
    expect(marker.getAttribute("aria-expanded")).toBe("true");

    act(() => {
      marker.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(marker.getAttribute("aria-expanded")).toBe("false");

    act(() => {
      marker.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(marker.getAttribute("aria-expanded")).toBe("true");

    act(() => {
      marker.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    });
    expect(marker.getAttribute("aria-expanded")).toBe("true");

    act(() => {
      marker.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(marker.getAttribute("aria-expanded")).toBe("false");
    view.unmount();
  });

  it("renders EMF and WMF pictures through the shared metafile converter", async () => {
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:metafile-png") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    const view = mount(<DocxViewer source={makeSource(makePictureDocx(), "pictures.docx")} detection={DOCX} onReady={() => {}} onOpen={() => {}} />);
    await waitFor(() => !!view.container.querySelector('[data-testid="docx-body"] img'), "picture images");
    const images = [...view.container.querySelectorAll<HTMLImageElement>('[data-testid="docx-body"] img')];
    expect(images).toHaveLength(2);
    await waitFor(() => images.every((img) => img.src.startsWith("blob:")), "metafile conversion");
    expect(metafileToPng).toHaveBeenCalledWith(expect.any(Uint8Array), "emf");
    expect(metafileToPng).toHaveBeenCalledWith(expect.any(Uint8Array), "wmf");
    view.unmount();
  });

  it("prints with Ctrl+P only while active", async () => {
    const print = vi.fn();
    vi.stubGlobal("print", print);
    const { view } = await renderDocx(true);
    key(window, { key: "p", ctrlKey: true });
    expect(print).toHaveBeenCalledTimes(1);

    view.rerender(<DocxViewer source={makeSource(RICH_DOC)} detection={DOCX} onReady={() => {}} onOpen={() => {}} active={false} />);
    key(window, { key: "p", ctrlKey: true });
    expect(print).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});

describe("LegacyOfficeViewer", () => {
  const originalScrollIntoView = Element.prototype.scrollIntoView;

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    Element.prototype.scrollIntoView = originalScrollIntoView;
    document.body.innerHTML = "";
  });

  it("recovers text and finds inside it with Ctrl+F", async () => {
    const text = "This legacy document has findable words and more findable words.";
    const bytes = new Uint8Array((text.length + 1) * 2);
    for (let i = 0; i < text.length; i += 1) {
      bytes[i * 2] = text.charCodeAt(i) & 0xff;
      bytes[i * 2 + 1] = text.charCodeAt(i) >> 8;
    }

    const view = mount(
      <LegacyOfficeViewer source={makeSource(bytes, "old.doc")} detection={LEGACY} onReady={() => {}} onOpen={() => {}} active={true} />,
    );
    await waitFor(() => !!view.container.querySelector('[data-testid="legacy-text"]'), "legacy text");

    key(window, { key: "f", ctrlKey: true });
    const input = view.container.querySelector('input[aria-label="Find"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    type(input, "findable");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    expect(view.container.textContent).toContain("1 of 2");
    expect(view.container.querySelectorAll("mark.uv-find-hit")).toHaveLength(2);

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(view.container.querySelectorAll("mark.uv-find-hit")).toHaveLength(0);
    view.unmount();
  });
});
