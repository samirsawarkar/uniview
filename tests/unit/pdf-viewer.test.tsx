// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import PdfViewer from "../../src/viewers/PdfViewer";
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

    const actualBtn = container.querySelector('button[title="Actual size (Ctrl+1)"]') as HTMLButtonElement;
    act(() => actualBtn.click());
    expect(container.querySelector('[data-testid="pdf-zoom-label"]')?.textContent).toBe("100%");

    const rotateBtn = container.querySelector('button[title="Rotate 90° clockwise"]') as HTMLButtonElement;
    expect(rotateBtn).not.toBeNull();
    act(() => rotateBtn.click());
    unmount();
  });

  it("renders outline sidebar and jumps on click", async () => {
    const doc = makeMockDoc();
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
    mockGetDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy: vi.fn() });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    const { container, unmount } = mount(<PdfViewer source={makeSource()} detection={dummyDetection} onOpen={dummyOnOpen} onReady={vi.fn()} active={true} />);
    await flush(50);

    const extLink = container.querySelector('a[aria-label="External link: https://example.com"]') as HTMLAnchorElement;
    expect(extLink).not.toBeNull();
    act(() => extLink.click());
    expect(confirmSpy).toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledWith("https://example.com", "_blank", "noopener,noreferrer");

    const field = container.querySelector('[aria-label="Form field: email (read-only)"]');
    expect(field).not.toBeNull();
    unmount();
  });

  it("prompts for password when PDF is password-protected", async () => {
    const err = new Error("No password given");
    err.name = "PasswordException";
    const doc = makeMockDoc();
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
});
