// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import PdfViewer from "../../src/viewers/PdfViewer";
import { searchPdfDocument, MAX_SEARCH_HITS } from "../../src/viewers/pdf/pdf-helpers";
import type { ViewerProps } from "../../src/viewers/types";

class MockResizeObserver {
  cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
  }
  observe(target: Element) {
    Object.defineProperty(target, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(target, "clientHeight", { value: 600, configurable: true });
    this.cb([{ target } as ResizeObserverEntry], this);
  }
  disconnect() {}
  unobserve() {}
}

class MockIntersectionObserver {
  cb: IntersectionObserverCallback;
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb;
  }
  observe(target: Element) {
    this.cb([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
  disconnect() {}
  unobserve() {}
}

const mockGetDocument = vi.fn();

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  Util: {
    transform: (m1: number[], m2: number[]) => [
      (m1[0] ?? 0) * (m2[0] ?? 0) + (m1[2] ?? 0) * (m2[1] ?? 0),
      (m1[1] ?? 0) * (m2[0] ?? 0) + (m1[3] ?? 0) * (m2[1] ?? 0),
      (m1[0] ?? 0) * (m2[2] ?? 0) + (m1[2] ?? 0) * (m2[3] ?? 0),
      (m1[1] ?? 0) * (m2[2] ?? 0) + (m1[3] ?? 0) * (m2[3] ?? 0),
      (m1[0] ?? 0) * (m2[4] ?? 0) + (m1[2] ?? 0) * (m2[5] ?? 0) + (m1[4] ?? 0),
      (m1[1] ?? 0) * (m2[4] ?? 0) + (m1[3] ?? 0) * (m2[5] ?? 0) + (m1[5] ?? 0),
    ],
  },
  TextLayer: class {
    render() {
      return Promise.resolve();
    }
    cancel() {}
  },
  getDocument: (...args: unknown[]) => mockGetDocument(...args),
}));

vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "mock-worker.js" }));

function makeMockDoc(opts?: { numPages?: number; outline?: unknown[]; annotations?: Record<number, unknown[]> }) {
  const numPages = opts?.numPages ?? 3;
  return {
    numPages,
    getOutline: vi.fn().mockResolvedValue(
      opts?.outline ?? [
        { title: "Chapter 1", dest: "ch1", items: [] },
        { title: "Chapter 2", dest: [{ num: 2, gen: 0 }], items: [] },
      ],
    ),
    getDestination: vi.fn().mockResolvedValue([{ num: 1, gen: 0 }]),
    getPageIndex: vi.fn().mockImplementation((ref: { num: number }) => Promise.resolve(ref.num === 2 ? 1 : 0)),
    getPage: vi.fn().mockImplementation((n: number) =>
      Promise.resolve({
        getViewport: ({ scale, rotation = 0 }: { scale: number; rotation?: number }) => ({
          width: (rotation % 180 === 90 ? 792 : 612) * scale,
          height: (rotation % 180 === 90 ? 612 : 792) * scale,
          transform: [scale, 0, 0, -scale, 0, 792 * scale],
        }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        streamTextContent: () => new ReadableStream(),
        getTextContent: vi.fn().mockResolvedValue({
          items: [
            { str: `Page ${n} hello world`, transform: [12, 0, 0, 12, 50, 700], width: 100, height: 12 },
            { str: n === 2 ? "target match here" : "other text", transform: [12, 0, 0, 12, 50, 680], width: 100, height: 12 },
          ],
        }),
        getAnnotations: vi.fn().mockResolvedValue(
          opts?.annotations?.[n] ??
            (n === 1
              ? [
                  { subtype: "Link", url: "https://example.com", rect: [10, 10, 100, 30] },
                  { subtype: "Link", dest: "ch1", rect: [10, 40, 100, 60] },
                  { subtype: "Widget", fieldName: "email", rect: [10, 70, 150, 90] },
                ]
              : []),
        ),
      }),
    ),
  };
}

const dummyDetection = { kind: "pdf" as const, mime: "application/pdf", ext: "pdf", label: "PDF", by: "signature" as const };
const dummyOnOpen = vi.fn();
function makeSource(name = "sample.pdf"): ViewerProps["source"] {
  const data = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  return {
    id: name,
    name,
    size: data.byteLength,
    url: vi.fn().mockResolvedValue("blob:mock"),
    readAll: vi.fn().mockResolvedValue(data),
    readRange: vi.fn().mockResolvedValue(data),
    release: vi.fn(),
  };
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

async function flush(ms = 20) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe("PdfViewer", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.scrollTo = vi.fn();
    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
      fillRect: vi.fn(),
      clearRect: vi.fn(),
    }) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = vi.fn().mockReturnValue("data:image/jpeg;base64,");
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders pages, page jump input, zoom modes, and rotate", async () => {
    const doc = makeMockDoc({ numPages: 5 });
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });

    const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    expect(container.querySelector('[data-testid="pdf-page-total"]')?.textContent).toBe("/ 5");

    const pageInput = container.querySelector('input[aria-label="Current page"]') as HTMLInputElement;
    expect(pageInput.value).toBe("1");

    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      nativeSetter.call(pageInput, "3");
      pageInput.dispatchEvent(new Event("input", { bubbles: true }));
      pageInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();

    const actualBtn = container.querySelector('button[title="Actual size"]') as HTMLButtonElement;
    act(() => actualBtn.click());
    expect(container.querySelector('[data-testid="pdf-zoom-label"]')?.textContent).toBe("133%");

    const rotateBtn = container.querySelector('button[title="Rotate 90° clockwise"]') as HTMLButtonElement;
    expect(rotateBtn).not.toBeNull();
    act(() => rotateBtn.click());
    unmount();
  });

  it("renders outline sidebar and jumps on click", async () => {
    const doc = makeMockDoc();
    doc.getDestination.mockResolvedValue([{ num: 2, gen: 0 }]);
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });

    const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    const toggleBtn = container.querySelector('button[title="Toggle sidebar"]') as HTMLButtonElement;
    act(() => toggleBtn.click());
    await flush(30);

    const items = Array.from(container.querySelectorAll(".pdf-outline-item")) as HTMLButtonElement[];
    expect(items.some((el) => el.textContent === "Chapter 1")).toBe(true);
    const ch2 = items.find((el) => el.textContent === "Chapter 2")!;
    act(() => ch2.click());
    await flush(20);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    unmount();
  });

  it("searches across pages with FindBar and highlights hits", async () => {
    const doc = makeMockDoc();
    doc.getDestination.mockResolvedValue([{ num: 2, gen: 0 }]);
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });

    const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
    });
    await flush(20);

    const searchInput = container.querySelector(".uv-find-input") as HTMLInputElement;
    expect(searchInput).not.toBeNull();

    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      nativeSetter.call(searchInput, "target match");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(250);

    expect(container.textContent).toContain("1 of 1");
    unmount();
  });

  it("renders clickable links (with confirm for external) and read-only form fields", async () => {
    const doc = makeMockDoc();
    doc.getDestination.mockResolvedValue([{ num: 2, gen: 0 }]);
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const prevUniview = (window as unknown as Record<string, unknown>).uniview;
    (window as unknown as Record<string, unknown>).uniview = { platform: "win32" };

    try {
      const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
      await flush(50);

      const extLink = container.querySelector('a[aria-label="External link: https://example.com"]') as HTMLAnchorElement;
      expect(extLink).not.toBeNull();
      act(() => extLink.click());
      await flush(20);
      expect(confirmSpy).toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
      expect(writeText).toHaveBeenCalledWith("https://example.com");
      expect(container.textContent).toContain("Link copied");

      const intLink = container.querySelector('a[aria-label="Internal link"]') as HTMLAnchorElement;
      expect(intLink).not.toBeNull();
      act(() => intLink.click());
      await flush(30);
      expect((container.querySelector('input[aria-label="Current page"]') as HTMLInputElement).value).toBe("2");

      const field = container.querySelector('[aria-label="Form field: email (read-only)"]');
      expect(field).not.toBeNull();
      unmount();
    } finally {
      openSpy.mockRestore();
      if (prevUniview === undefined) delete (window as unknown as Record<string, unknown>).uniview;
      else (window as unknown as Record<string, unknown>).uniview = prevUniview;
    }
  });

  it("prompts for password when PDF is password-protected", async () => {
    const err = new Error("No password given");
    err.name = "PasswordException";
    const doc = makeMockDoc();
    doc.getDestination.mockResolvedValue([{ num: 2, gen: 0 }]);
    mockGetDocument
      .mockReturnValueOnce({ promise: Promise.reject(err), destroy: vi.fn() })
      .mockReturnValueOnce({ promise: Promise.resolve(doc), destroy: vi.fn() });

    const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    const pwInput = container.querySelector('input[placeholder="Enter PDF password"]') as HTMLInputElement;
    expect(pwInput).not.toBeNull();

    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      nativeSetter.call(pwInput, "secret");
      pwInput.dispatchEvent(new Event("input", { bubbles: true }));
      pwInput.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush(50);

    expect(container.querySelector('[data-testid="pdf-page-total"]')?.textContent).toBe("/ 3");
    unmount();
  });

  it("composes page /Rotate 90 with user rotation in main view and thumbnails", async () => {
    const getViewportSpy = vi.fn(({ scale, rotation = 0 }: { scale: number; rotation?: number }) => ({
      width: (rotation % 180 === 90 ? 792 : 612) * scale,
      height: (rotation % 180 === 90 ? 612 : 792) * scale,
      transform: [scale, 0, 0, -scale, 0, 792 * scale],
    }));
    const doc = {
      ...makeMockDoc({ numPages: 1 }),
      getPage: vi.fn().mockResolvedValue({
        rotate: 90,
        getViewport: getViewportSpy,
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        streamTextContent: () => new ReadableStream(),
        getTextContent: vi.fn().mockResolvedValue({ items: [] }),
        getAnnotations: vi.fn().mockResolvedValue([]),
      }),
    };
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });

    const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    expect(getViewportSpy).toHaveBeenCalledWith(expect.objectContaining({ rotation: 90 }));

    const sidebarBtn = container.querySelector('button[aria-label="Toggle sidebar"]') as HTMLButtonElement;
    act(() => sidebarBtn.click());
    await flush(20);
    const thumbsTab = Array.from(container.querySelectorAll(".pdf-sidebar-tabs button")).find((b) => b.textContent === "Thumbnails") as HTMLButtonElement;
    act(() => thumbsTab.click());
    await flush(50);

    expect(container.querySelector(".pdf-thumb img")).not.toBeNull();
    expect(getViewportSpy).toHaveBeenCalledWith({ scale: 0.2, rotation: 90 });

    const rotateBtn = container.querySelector('button[aria-label="Rotate 90° clockwise"]') as HTMLButtonElement;
    act(() => rotateBtn.click());
    await flush(50);
    expect(getViewportSpy).toHaveBeenCalledWith(expect.objectContaining({ rotation: 180 }));
    unmount();
  });

  it("finds words split across items and counts one hit per spanning match", async () => {
    const doc = {
      numPages: 1,
      getPage: vi.fn().mockResolvedValue({
        getTextContent: vi.fn().mockResolvedValue({
          items: [
            { str: "hel", transform: [1, 0, 0, 1, 10, 100], width: 15, height: 12, hasEOL: false },
            { str: "lo", transform: [1, 0, 0, 1, 25, 100], width: 10, height: 12, hasEOL: false },
          ],
        }),
      }),
    } as unknown as Parameters<typeof searchPdfDocument>[0];

    const res = await searchPdfDocument(doc, "hello", { caseSensitive: false, wholeWord: false }, new Map());
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]?.page).toBe(1);
  });

  it("keeps whole-word context and counts seam hits once at 256 KB window edges", async () => {
    const W = 256 * 1024;
    const pageOf = (str: string) =>
      ({
        numPages: 1,
        getPage: vi.fn().mockResolvedValue({
          getTextContent: vi.fn().mockResolvedValue({
            items: [{ str, transform: [1, 0, 0, 1, 10, 100], width: 100, height: 12, hasEOL: false }],
          }),
        }),
      }) as unknown as Parameters<typeof searchPdfDocument>[0];
    const whole = { caseSensitive: false, wholeWord: true };
    // "abc" ends exactly at the window edge but continues as "abcx": not a whole word.
    const glued = await searchPdfDocument(pageOf(" ".repeat(W - 3) + "abcx tail"), "abc", whole, new Map());
    expect(glued.hits).toHaveLength(0);
    // "abc" straddles the edge: one hit, not two.
    const straddle = await searchPdfDocument(pageOf(" ".repeat(W - 2) + "abc tail"), "abc", whole, new Map());
    expect(straddle.hits).toHaveLength(1);
  });

  it("cancels search on abort and caps results at 10,000", async () => {
    const ac = new AbortController();
    const docCancel = {
      numPages: 3,
      getPage: vi.fn().mockImplementation(async (n: number) => {
        if (n === 1) ac.abort();
        return {
          getTextContent: vi.fn().mockResolvedValue({
            items: [{ str: "match", transform: [1, 0, 0, 1, 10, 100], width: 30, height: 12, hasEOL: false }],
          }),
        };
      }),
    } as unknown as Parameters<typeof searchPdfDocument>[0];

    const cancelledRes = await searchPdfDocument(docCancel, "match", { caseSensitive: false, wholeWord: false }, new Map(), ac.signal);
    expect(cancelledRes.hits.length).toBeLessThanOrEqual(1);

    const manyItems = Array.from({ length: 10050 }, (_, i) => ({
      str: "x",
      transform: [1, 0, 0, 1, i * 5, 100],
      width: 4,
      height: 12,
      hasEOL: true,
    }));
    const docCap = {
      numPages: 1,
      getPage: vi.fn().mockResolvedValue({
        getTextContent: vi.fn().mockResolvedValue({ items: manyItems }),
      }),
    } as unknown as Parameters<typeof searchPdfDocument>[0];

    const cappedRes = await searchPdfDocument(docCap, "x", { caseSensitive: false, wholeWord: false }, new Map());
    expect(cappedRes.hits).toHaveLength(MAX_SEARCH_HITS);
    expect(cappedRes.capped).toBe(true);
  });

  it("ignores Ctrl+1/Ctrl+2, sets 100% actual size to 96/72, and ignores shortcuts when inactive", async () => {
    const doc = makeMockDoc();
    doc.getDestination.mockResolvedValue([{ num: 2, gen: 0 }]);
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });

    const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    const beforeZoom = container.querySelector('[data-testid="pdf-zoom-label"]')?.textContent;
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ctrlKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", ctrlKey: true, bubbles: true }));
    });
    expect(container.querySelector('[data-testid="pdf-zoom-label"]')?.textContent).toBe(beforeZoom);

    const actualBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "100%") as HTMLButtonElement;
    act(() => actualBtn.click());
    expect(container.querySelector('[data-testid="pdf-zoom-label"]')?.textContent).toBe("133%");
    unmount();

    const inactive = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={false} />);
    await flush(50);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
    });
    expect((inactive.container.querySelector('input[aria-label="Current page"]') as HTMLInputElement).value).toBe("1");
    inactive.unmount();
  });

  it("renders read-only form widget values and handles internal links", async () => {
    const doc = makeMockDoc({
      annotations: {
        1: [
          { subtype: "Widget", rect: [10, 10, 100, 30], fieldName: "email", fieldValue: "a@b.com" },
          { subtype: "Widget", rect: [10, 40, 30, 60], fieldName: "agree", checkBox: true, fieldValue: "Yes" },
          { subtype: "Link", rect: [10, 70, 100, 90], dest: [{ num: 2, gen: 0 }] },
        ],
      },
    });
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });

    const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    expect(container.querySelector('[aria-label="Form field: email = a@b.com (read-only)"]')?.textContent).toBe("a@b.com");
    expect(container.querySelector('[aria-label="Form field: agree = ☑ (read-only)"]')?.textContent).toBe("☑");

    const intLink = container.querySelector('a[aria-label="Internal link"]') as HTMLAnchorElement;
    act(() => intLink.click());
    await flush(30);
    expect((container.querySelector('input[aria-label="Current page"]') as HTMLInputElement).value).toBe("2");
    unmount();
  });

  it("renders all pages before calling window.print and supports wrong-password retry", async () => {
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const renderedPages: number[] = [];
    let lastRenderedPage = 0;
    const doc = {
      numPages: 6,
      getPage: vi.fn(async (n: number) => ({
        pageNumber: n,
        rotate: 0,
        getViewport: ({ scale, rotation = 0 }: { scale: number; rotation?: number }) => ({
          width: 600 * scale,
          height: 800 * scale,
          scale,
          rotation,
        }),
        render: () => {
          renderedPages.push(n);
          lastRenderedPage = n;
          return { promise: Promise.resolve(), cancel: vi.fn() };
        },
        getTextContent: async () => ({ items: [] }),
        streamTextContent: () => new ReadableStream(),
        getAnnotations: async () => [],
      })),
      getOutline: async () => null,
      destroy: vi.fn(),
    };
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function () {
      return `data:image/png;base64,page-${lastRenderedPage}`;
    };
    const err = new Error("Incorrect password");
    err.name = "PasswordException";
    mockGetDocument
      .mockImplementationOnce(() => ({ promise: Promise.reject(err), destroy: vi.fn() }))
      .mockImplementationOnce(() => ({ promise: Promise.reject(err), destroy: vi.fn() }))
      .mockImplementationOnce(() => ({ promise: Promise.resolve(doc), destroy: vi.fn() }));

    try {
      const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
      await flush(50);

      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      const submitPw = (pw: string) => {
        const pwInput = container.querySelector('input[placeholder="Enter PDF password"]') as HTMLInputElement;
        act(() => {
          nativeSetter.call(pwInput, pw);
          pwInput.dispatchEvent(new Event("input", { bubbles: true }));
          pwInput.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        });
      };

      submitPw("wrong");
      await flush(50);
      expect(container.querySelector('input[placeholder="Enter PDF password"]')).not.toBeNull();

      submitPw("right");
      await flush(50);
      expect(container.querySelector('[data-testid="pdf-page-total"]')?.textContent).toBe("/ 6");

      const printBtn = container.querySelector('button[aria-label="Print"]') as HTMLButtonElement;
      act(() => printBtn.click());
      await flush(100);

      expect(printSpy).toHaveBeenCalledTimes(1);
      const imgs = Array.from(container.querySelectorAll(".pdf-print-page")) as HTMLImageElement[];
      expect(imgs).toHaveLength(6);
      imgs.forEach((img, idx) => {
        expect(img.src).toBe(`data:image/png;base64,page-${idx + 1}`);
      });
      expect(renderedPages).toEqual(expect.arrayContaining([1, 2, 3, 4, 5, 6]));
      unmount();
    } finally {
      HTMLCanvasElement.prototype.toDataURL = origToDataURL;
    }
  });

  it("yields in bounded slices on a huge page and supports mid-page abort", async () => {
    const { searchPdfDocument } = await import("../../src/viewers/pdf/pdf-helpers");
    const items = Array.from({ length: 10000 }, (_, i) => ({
      str: i === 9999 ? "needle" : "word",
      transform: [1, 0, 0, 1, (i % 50) * 10, Math.floor(i / 50) * 14],
      width: 20,
      height: 12,
      hasEOL: false,
    }));
    const doc = {
      numPages: 1,
      getPage: async () => ({
        getTextContent: async () => ({ items }),
      }),
    } as unknown as Parameters<typeof searchPdfDocument>[0];

    const controller = new AbortController();
    const origSetTimeout = globalThis.setTimeout;
    let yieldCount = 0;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((cb: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 0) {
        yieldCount++;
        if (yieldCount === 2) controller.abort();
      }
      return origSetTimeout(cb, ms, ...args);
    }) as typeof setTimeout);

    try {
      const res = await searchPdfDocument(
        doc,
        "needle",
        { caseSensitive: false, wholeWord: false },
        new Map(),
        controller.signal,
      );
      expect(yieldCount).toBeGreaterThanOrEqual(2);
      expect(res.hits).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("pdf.css references only custom properties defined in src/ui/app.css", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const appCss = fs.readFileSync(path.resolve(process.cwd(), "src/ui/app.css"), "utf8");
    const pdfCss = fs.readFileSync(path.resolve(process.cwd(), "src/viewers/pdf/pdf.css"), "utf8");
    const defined = new Set(Array.from(appCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g), (m) => m[1]));
    const used = Array.from(pdfCss.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g), (m) => m[1]);
    const undefinedVars = used.filter((v) => !defined.has(v));
    expect(undefinedVars).toEqual([]);
  });

  it("Ctrl+P after rotating prints with the updated rotation", async () => {
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const rotationsOnPrint: number[] = [];
    const doc = makeMockDoc({ numPages: 1 });
    const origGetPage = doc.getPage;
    doc.getPage = vi.fn(async (n: number) => {
      const p = await origGetPage(n);
      p.rotate = p.rotate ?? 0;
      const origGetViewport = p.getViewport;
      p.getViewport = (opts: { scale: number; rotation?: number }) => {
        rotationsOnPrint.push(opts.rotation ?? 0);
        return origGetViewport(opts);
      };
      return p;
    });
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });

    try {
      const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
      await flush(50);

      const rotateBtn = container.querySelector('button[aria-label="Rotate 90° clockwise"]') as HTMLButtonElement;
      act(() => rotateBtn.click());
      await flush(50);
      rotationsOnPrint.length = 0;

      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, bubbles: true }));
      });
      await flush(100);

      expect(printSpy).toHaveBeenCalledTimes(1);
      expect(rotationsOnPrint).toContain(90);
      unmount();
    } finally {
      printSpy.mockRestore();
    }
  });

  it("transforms search highlight box dimensions at 90-degree rotation", async () => {
    const doc = makeMockDoc({ numPages: 1 });
    const origGetPage = doc.getPage;
    doc.getPage = vi.fn(async (n: number) => {
      const p = await origGetPage(n);
      p.rotate = p.rotate ?? 0;
      p.getTextContent = async () => ({
        items: [{ str: "needle", transform: [1, 0, 0, 1, 100, 200], width: 80, height: 16, hasEOL: false }],
      });
      p.getViewport = ({ scale, rotation = 0 }: { scale: number; rotation?: number }) => ({
        width: (rotation % 180 === 90 ? 800 : 600) * scale,
        height: (rotation % 180 === 90 ? 600 : 800) * scale,
        scale,
        rotation,
        transform: rotation === 90 ? [0, scale, scale, 0, 0, 0] : [scale, 0, 0, -scale, 0, 800 * scale],
      });
      return p;
    });
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });

    const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    const rotateBtn = container.querySelector('button[aria-label="Rotate 90° clockwise"]') as HTMLButtonElement;
    act(() => rotateBtn.click());
    await flush(50);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
    });
    await flush(20);

    const findInput = container.querySelector('input[type="search"], .uv-find-bar input') as HTMLInputElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      nativeSetter.call(findInput, "needle");
      findInput.dispatchEvent(new Event("input", { bubbles: true }));
      findInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush(300);

    const hitEl = container.querySelector(".pdf-find-hit") as HTMLElement;
    expect(hitEl).not.toBeNull();
    // At 90 degrees, width and height are swapped: width ~= 16 * scale, height ~= 80 * scale
    const w = parseFloat(hitEl.style.width);
    const h = parseFloat(hitEl.style.height);
    expect(h).toBeGreaterThan(w);
    unmount();
  });

  it("navigates on thumbnail click and lazy-loads thumbnails", async () => {
    const observers: Array<{ cb: IntersectionObserverCallback; observed: Element[] }> = [];
    const OrigIO = globalThis.IntersectionObserver;
    class MockIO {
      cb: IntersectionObserverCallback;
      observed: Element[] = [];
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
        observers.push(this);
      }
      observe(el: Element) { this.observed.push(el); }
      unobserve() {}
      disconnect() {}
    }
    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;

    try {
      const doc = makeMockDoc({ numPages: 50 });
      mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });

      const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
      await flush(50);

      const toggleBtn = container.querySelector('button[aria-label="Toggle sidebar"]') as HTMLButtonElement;
      act(() => toggleBtn.click());
      await flush(30);
      const thumbsTab = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Thumbnails");
      if (thumbsTab) act(() => thumbsTab.click());
      await flush(50);

      const thumbs = Array.from(container.querySelectorAll(".pdf-thumb")) as HTMLButtonElement[];
      expect(thumbs.length).toBe(50);
      // Before IntersectionObserver reports entries, only the initial visible/current thumbnail(s) render
      const initialImgs = container.querySelectorAll(".pdf-thumb img").length;
      expect(initialImgs).toBeLessThan(10);

      const io = observers[observers.length - 1]!;
      act(() => {
        io.cb(
          thumbs.slice(5, 10).map((target) => ({ isIntersecting: true, target }) as unknown as IntersectionObserverEntry),
          io as unknown as IntersectionObserver,
        );
      });
      await flush(50);
      const afterImgs = container.querySelectorAll(".pdf-thumb img").length;
      expect(afterImgs).toBeGreaterThan(initialImgs);

      act(() => thumbs[2]!.click());
      await flush(30);
      expect((container.querySelector('input[aria-label="Current page"]') as HTMLInputElement).value).toBe("3");
      unmount();
    } finally {
      globalThis.IntersectionObserver = OrigIO;
    }
  });

  it("shows wrong-password error message and succeeds on retry", async () => {
    const doc = makeMockDoc({ numPages: 2 });
    const err = new Error("Incorrect password");
    err.name = "PasswordException";
    mockGetDocument
      .mockImplementationOnce(() => ({ promise: Promise.reject(err), destroy: vi.fn() }))
      .mockImplementationOnce(() => ({ promise: Promise.reject(err), destroy: vi.fn() }))
      .mockImplementationOnce(() => ({ promise: Promise.resolve(doc), destroy: vi.fn() }));

    const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const submitPw = (pw: string) => {
      const pwInput = container.querySelector('input[aria-label="Password"]') as HTMLInputElement;
      expect(pwInput).not.toBeNull();
      act(() => {
        nativeSetter.call(pwInput, pw);
        pwInput.dispatchEvent(new Event("input", { bubbles: true }));
        pwInput.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
    };

    submitPw("bad");
    await flush(50);
    const pwInputAfterErr = container.querySelector('input[aria-label="Password"]') as HTMLInputElement;
    const errId = pwInputAfterErr.getAttribute("aria-describedby");
    expect(errId).toBeTruthy();
    expect(container.querySelector(`#${errId}`)?.textContent).toContain("Incorrect");
    const errEl = container.querySelector(".pdf-password-error");
    expect(errEl?.textContent?.trim().length).toBeGreaterThan(0);

    submitPw("good");
    await flush(50);
    expect(container.querySelector('[data-testid="pdf-page-total"]')?.textContent).toBe("/ 2");
    unmount();
  });

  it("ignores all keyboard shortcuts when tab is inactive", async () => {
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    printSpy.mockClear();
    const doc = makeMockDoc({ numPages: 3 });
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });

    try {
      const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={false} />);
      await flush(50);

      const pageInput = container.querySelector('input[aria-label="Current page"]') as HTMLInputElement;
      expect(pageInput.value).toBe("1");

      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, bubbles: true }));
      });
      await flush(50);

      expect(pageInput.value).toBe("1");
      expect(container.querySelector(".uv-find-bar")).toBeNull();
      expect(printSpy).not.toHaveBeenCalled();
      unmount();
    } finally {
      printSpy.mockRestore();
    }
  });

  it("supports fit-page and restores saved page/zoom on reopen", async () => {
    const doc = makeMockDoc({ numPages: 4 });
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });
    const src = makeSource();

    const first = mount(<PdfViewer source={src} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    const fitPageBtn = first.container.querySelector('button[aria-label="Fit page"]') as HTMLButtonElement;
    expect(fitPageBtn).not.toBeNull();
    act(() => fitPageBtn.click());
    await flush(30);
    expect(first.container.querySelector(".pdf-zoom-select, select")?.textContent || (first.container.querySelector('button[aria-label="Fit page"]')?.getAttribute("aria-pressed"))).toBeTruthy();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
    });
    await flush(50);
    expect((first.container.querySelector('input[aria-label="Current page"]') as HTMLInputElement).value).toBe("2");
    first.unmount();

    const second = mount(<PdfViewer source={src} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);
    expect((second.container.querySelector('input[aria-label="Current page"]') as HTMLInputElement).value).toBe("2");
    expect(second.container.querySelector('button[aria-label="Fit page"]')?.getAttribute("aria-pressed")).toBe("true");
    second.unmount();
  });

  it("yields between 256 KB windows on a 2 MB single page and honours abort mid-page", async () => {
    const { searchPdfDocument } = await import("../../src/viewers/pdf/pdf-helpers");
    const chunk = "a".repeat(1024);
    const items = Array.from({ length: 2048 }, (_, i) => ({
      str: i === 1500 ? "needle" : chunk,
      transform: [1, 0, 0, 1, 0, i],
      width: 100,
      height: 12,
      hasEOL: true,
    }));
    const doc = {
      numPages: 1,
      getPage: vi.fn().mockResolvedValue({
        getTextContent: vi.fn().mockResolvedValue({ items }),
      }),
    } as unknown as import("pdfjs-dist").PDFDocumentProxy;

    let yields = 0;
    const origSetTimeout = globalThis.setTimeout;
    const stSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (ms === 0) yields++;
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout);

    try {
      const res = await searchPdfDocument(doc, "needle", { caseSensitive: false, wholeWord: false }, new Map());
      expect(res.hits.length).toBe(1);
      expect(yields).toBeGreaterThan(1);

      const ac = new AbortController();
      let abortYields = 0;
      stSpy.mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (ms === 0) {
          abortYields++;
          if (abortYields === 2) ac.abort();
        }
        return origSetTimeout(fn, ms, ...args);
      }) as typeof setTimeout);

      const abortedRes = await searchPdfDocument(doc, "needle", { caseSensitive: false, wholeWord: false }, new Map(), ac.signal);
      expect(abortedRes.hits.length).toBe(0);
    } finally {
      stSpy.mockRestore();
    }
  });

  it("keys saved state separately for same-name same-size different files", async () => {
    const { getPdfStorageKey, savePdfState, loadPdfState } = await import("../../src/viewers/pdf/pdf-helpers");
    const k1 = getPdfStorageKey({ name: "doc.pdf", size: 1024 }, "fp-aaaa");
    const k2 = getPdfStorageKey({ name: "doc.pdf", size: 1024 }, "fp-bbbb");
    expect(k1).not.toBe(k2);
    savePdfState(k1, { page: 3, zoom: "fit-page" });
    savePdfState(k2, { page: 7, zoom: "actual" });
    expect(loadPdfState(k1)?.page).toBe(3);
    expect(loadPdfState(k2)?.page).toBe(7);
  });
});
