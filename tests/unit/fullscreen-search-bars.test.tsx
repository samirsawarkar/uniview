// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileSource } from "../../src/core/types";
import { App } from "../../src/ui/App";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// The real viewers, so the bars here are the ones a user gets; only the shell bridge is fake.
class FakeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = FakeObserver as unknown as typeof ResizeObserver;
globalThis.IntersectionObserver = FakeObserver as unknown as typeof IntersectionObserver;
if (typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = () => {};
}

let externalOpenCb: ((files: FileSource[]) => void) | null = null;
let sourceSeq = 0;

function makeSource(name: string, bytes: Uint8Array): FileSource {
  sourceSeq += 1;
  return {
    id: `src-${sourceSeq}`,
    name,
    path: `C:\\docs\\${name}`,
    size: bytes.byteLength,
    readAll: async () => bytes.slice().buffer as ArrayBuffer,
    readRange: async (start: number, end: number) => bytes.slice(start, Math.min(end, bytes.byteLength)).buffer as ArrayBuffer,
    url: async () => `blob:${name}`,
    release: () => {},
  };
}

const mockBridge = {
  kind: "electron" as const,
  remoteTransport: {} as any,
  pickFiles: vi.fn(async () => [] as FileSource[]),
  onExternalOpen: vi.fn((cb: (files: FileSource[]) => void) => {
    externalOpenCb = cb;
    return () => {
      externalOpenCb = null;
    };
  }),
  setFullScreen: vi.fn(async () => {}),
  onFullScreenChange: vi.fn(() => () => {}),
};

vi.mock("../../src/shells", () => ({
  getBridge: () => mockBridge,
}));

const key = (k: string, init: KeyboardEventInit = {}) =>
  window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));

describe("the real search bars inside app full screen", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  const app = () => container.querySelector(".app") as HTMLElement;

  beforeEach(() => {
    localStorage.clear();
    externalOpenCb = null;
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container.remove();
    vi.clearAllTimers();
  });

  async function flush(times = 6) {
    for (let i = 0; i < times; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function renderApp() {
    root = createRoot(container);
    await act(async () => {
      root!.render(<App />);
      await Promise.resolve();
    });
  }

  async function openFile(source: FileSource) {
    expect(externalOpenCb, "the app never registered an external-open handler").toBeTruthy();
    await act(async () => {
      externalOpenCb!([source]);
      await Promise.resolve();
    });
    await flush();
  }

  /** Polls until the real viewer mounts: detection and the first page read are async. */
  async function waitFor(selector: string, label: string): Promise<HTMLElement> {
    for (let i = 0; i < 100; i++) {
      const found = container.querySelector<HTMLElement>(selector);
      if (found) return found;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    throw new Error(`${label} (${selector}) never mounted`);
  }

  /** Waits for the real viewer to mount, then enters full screen the way a user does. */
  async function openInFullScreen(source: FileSource, viewerSelector: string) {
    await renderApp();
    await openFile(source);
    await waitFor(viewerSelector, "the viewer");
    await act(async () => {
      key("F11");
    });
    await flush();
    expect(app().classList.contains("is-fullscreen")).toBe(true);
  }

  async function pressCtrlF() {
    await act(async () => {
      key("f", { ctrlKey: true });
    });
    await flush();
  }

  /** Escape as the browser delivers it: from the focused control, bubbling up to window. */
  async function pressEscape() {
    const target = document.activeElement ?? window;
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush(2);
  }

  it("the find bar in a text tab takes the first Escape and only the second leaves full screen", async () => {
    await openInFullScreen(makeSource("notes.txt", new TextEncoder().encode("alpha beta\nsecond line\n")), ".text-viewer");

    await pressCtrlF();
    const findBar = await waitFor(".uv-find-bar", "the find bar");
    expect(findBar.hasAttribute("data-escape-layer")).toBe(true);

    await pressEscape();
    expect(container.querySelector(".uv-find-bar"), "the first Escape left the find bar open").toBeNull();
    expect(document.activeElement, "focus landed on a toolbar button instead of the document").toBe(
      container.querySelector('[data-testid="text-scroll"]'),
    );
    expect(app().classList.contains("is-fullscreen"), "the first Escape also left full screen").toBe(true);
    expect(container.querySelector(".chrome"), "the app header came back too early").toBeNull();

    await pressEscape();
    expect(app().classList.contains("is-fullscreen"), "the second Escape did not leave full screen").toBe(false);
    expect(container.querySelector(".chrome"), "the app header did not come back").toBeTruthy();
  });

  it("the hex search bar in a hex tab takes the first Escape and only the second leaves full screen", async () => {
    const bytes = new Uint8Array(512);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
    await openInFullScreen(makeSource("sample.bin", bytes), ".hex-viewer");

    await pressCtrlF();
    const hexBar = await waitFor(".hex-search", "the hex search bar");
    expect(hexBar.hasAttribute("data-escape-layer")).toBe(true);

    await pressEscape();
    expect(container.querySelector(".hex-search"), "the first Escape left the hex search bar open").toBeNull();
    expect(document.activeElement, "focus landed on a toolbar button instead of the document").toBe(
      container.querySelector('[data-testid="hex-scroll"]'),
    );
    expect(app().classList.contains("is-fullscreen"), "the first Escape also left full screen").toBe(true);
    expect(container.querySelector(".chrome"), "the app header came back too early").toBeNull();

    await pressEscape();
    expect(app().classList.contains("is-fullscreen"), "the second Escape did not leave full screen").toBe(false);
    expect(container.querySelector(".chrome"), "the app header did not come back").toBeTruthy();
  });
});
