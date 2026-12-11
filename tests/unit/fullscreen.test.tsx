import { act } from "react";
import { readFileSync } from "node:fs";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/ui/App";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom does not load imported CSS files, so the real stylesheet goes into the document and
// getComputedStyle answers from it: the assertions below run against src/ui/app.css itself.
beforeAll(() => {
  const style = document.createElement("style");
  style.textContent = readFileSync("src/ui/app.css", "utf8");
  document.head.appendChild(style);
});

let externalOpenCb: ((files: any[]) => void) | null = null;
let fullScreenCb: ((on: boolean) => void) | null = null;
let sourceSeq = 0;

function makeSource(name: string) {
  sourceSeq += 1;
  return {
    id: `src-${sourceSeq}`,
    name,
    path: `C:\\docs\\${name}`,
    size: 10,
    readAll: vi.fn(async () => new ArrayBuffer(0)),
    readRange: vi.fn(async () => new ArrayBuffer(0)),
    url: vi.fn(async () => `blob:${name}`),
    release: vi.fn(),
  };
}

const mockBridge = {
  kind: "electron" as const,
  remoteTransport: {} as any,
  pickFiles: vi.fn(async () => [] as any[]),
  onExternalOpen: vi.fn((cb: (files: any[]) => void) => {
    externalOpenCb = cb;
    return () => {
      externalOpenCb = null;
    };
  }),
  setFullScreen: vi.fn(async () => {}),
  onFullScreenChange: vi.fn((cb: (on: boolean) => void) => {
    fullScreenCb = cb;
    return () => {
      fullScreenCb = null;
    };
  }),
};

vi.mock("../../src/shells", () => ({
  getBridge: () => mockBridge,
}));

vi.mock("../../src/ui/TabView", () => ({
  TabView: ({ source }: { source: { name: string } }) => (
    <div data-testid="tab-view">
      {source.name}
      <div className="viewer">
        <div className="toolbar" role="toolbar">
          <button type="button" data-testid="toolbar-button">{source.name} control</button>
        </div>
      </div>
    </div>
  ),
}));

const press = (key: string, init: KeyboardEventInit = {}) =>
  window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

describe("app-wide full screen", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  const app = () => container.querySelector(".app") as HTMLElement;
  const viewerText = () =>
    container.querySelector(".tab-panel:not([hidden]) [data-testid=tab-view]")?.textContent ?? "";
  const enterWithF11 = async () =>
    act(async () => {
      press("F11");
    });
  const pressEsc = async () => {
    await act(async () => {
      press("Escape");
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  beforeEach(() => {
    localStorage.clear();
    externalOpenCb = null;
    fullScreenCb = null;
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
    delete (document as any).fullscreenElement;
    document.querySelectorAll(".modal-backdrop, .uv-find-bar").forEach((el) => el.remove());
    vi.useRealTimers();
  });

  async function renderApp() {
    root = createRoot(container);
    await act(async () => {
      root!.render(<App />);
      await Promise.resolve();
    });
  }

  async function openFiles(...files: any[]) {
    expect(externalOpenCb).toBeTruthy();
    await act(async () => {
      externalOpenCb!(files);
      await Promise.resolve();
    });
  }

  it("F11 enters full screen, hides the tab strip and app header, and shows the hint", async () => {
    await renderApp();
    await openFiles(makeSource("a.txt"));
    expect(container.querySelector(".chrome")).toBeTruthy();

    await enterWithF11();

    expect(app().classList.contains("is-fullscreen")).toBe(true);
    expect(container.querySelector(".chrome")).toBeNull();
    expect(container.querySelector(".top-open")).toBeNull();
    expect(container.querySelector(".tab-new")).toBeNull();
    expect(mockBridge.setFullScreen).toHaveBeenCalledWith(true);
    expect(container.querySelector(".fullscreen-hint")?.textContent).toContain("Press F11 or Esc to exit full screen");
    expect(viewerText()).toContain("a.txt");
  });

  it("the Full screen button next to Open toggles the mode, and the edge button exits", async () => {
    await renderApp();
    await openFiles(makeSource("a.txt"));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Full screen"]')!.click();
    });
    expect(app().classList.contains("is-fullscreen")).toBe(true);
    expect(mockBridge.setFullScreen).toHaveBeenCalledWith(true);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Exit full screen"]')!.click();
    });
    expect(app().classList.contains("is-fullscreen")).toBe(false);
    expect(mockBridge.setFullScreen).toHaveBeenLastCalledWith(false);
    expect(container.querySelector(".chrome")).toBeTruthy();
  });

  it("Esc exits unless a data-escape-layer overlay or the player's own full screen takes it first", async () => {
    await renderApp();
    await openFiles(makeSource("a.txt"));
    await enterWithF11();

    const dialog = document.createElement("div");
    dialog.className = "modal-backdrop";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("data-escape-layer", "");
    document.body.appendChild(dialog);
    await pressEsc();
    expect(app().classList.contains("is-fullscreen")).toBe(true);
    dialog.remove();

    const findBar = document.createElement("div");
    findBar.className = "uv-find-bar";
    findBar.setAttribute("data-escape-layer", "");
    container.querySelector(".tab-panel:not([hidden])")!.appendChild(findBar);
    await pressEsc();
    expect(app().classList.contains("is-fullscreen")).toBe(true);
    findBar.remove();

    const stage = document.createElement("div");
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => stage });
    await pressEsc();
    expect(app().classList.contains("is-fullscreen")).toBe(true);
    delete (document as any).fullscreenElement;
    stage.remove();

    await pressEsc();
    expect(app().classList.contains("is-fullscreen")).toBe(false);
    expect(container.querySelector(".chrome")).toBeTruthy();
  });

  it("Escape closes the pairing dialog first, then a second Escape leaves full screen", async () => {
    await renderApp();
    await enterWithF11();

    const opener = container.querySelector<HTMLButtonElement>('[data-testid="connect-computer"]')!;
    expect(opener).toBeTruthy();
    opener.focus();
    await act(async () => {
      opener.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="pair-dialog"]')).toBeTruthy();

    await pressEsc();
    expect(container.querySelector('[data-testid="pair-dialog"]')).toBeNull();
    expect(app().classList.contains("is-fullscreen")).toBe(true);
    expect(document.activeElement).toBe(opener);

    await pressEsc();
    expect(app().classList.contains("is-fullscreen")).toBe(false);
  });

  it("any open element in the active tab marked data-escape-layer consumes Escape", async () => {
    await renderApp();
    await openFiles(makeSource("a.txt"));
    await enterWithF11();

    const overlay = document.createElement("div");
    overlay.setAttribute("data-escape-layer", "");
    container.querySelector(".tab-panel:not([hidden])")!.appendChild(overlay);

    await pressEsc();
    expect(app().classList.contains("is-fullscreen")).toBe(true);

    overlay.remove();
    await pressEsc();
    expect(app().classList.contains("is-fullscreen")).toBe(false);
  });

  it("a hidden data-escape-layer overlay does not consume Escape", async () => {
    await renderApp();
    await openFiles(makeSource("a.txt"));
    await enterWithF11();

    const overlay = document.createElement("div");
    overlay.setAttribute("data-escape-layer", "");
    overlay.style.display = "none";
    container.querySelector(".tab-panel:not([hidden])")!.appendChild(overlay);

    await pressEsc();
    expect(app().classList.contains("is-fullscreen")).toBe(false);
  });

  it("a data-escape-layer overlay in a hidden tab does not own Escape on the active tab", async () => {
    await renderApp();
    await openFiles(makeSource("a.txt"), makeSource("b.txt"));
    await enterWithF11();
    expect(viewerText()).toContain("b.txt");

    const overlay = document.createElement("div");
    overlay.setAttribute("data-escape-layer", "");
    container.querySelectorAll(".tab-panel")[0]!.appendChild(overlay);

    await pressEsc();
    expect(app().classList.contains("is-fullscreen")).toBe(false);
    expect(container.querySelector(".chrome")).toBeTruthy();
  });

  it("shows the hint for 3 seconds", async () => {
    vi.useFakeTimers();
    await renderApp();
    await openFiles(makeSource("a.txt"));
    await enterWithF11();
    expect(container.querySelector(".fullscreen-hint")).toBeTruthy();

    act(() => vi.advanceTimersByTime(2999));
    expect(container.querySelector(".fullscreen-hint")).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    expect(container.querySelector(".fullscreen-hint")).toBeNull();
  });

  it("hides viewer toolbars after 2.5 s without mouse movement and brings them back on mousemove and focus", async () => {
    vi.useFakeTimers();
    await renderApp();
    await openFiles(makeSource("a.txt"));
    await enterWithF11();
    const toolbarButton = container.querySelector<HTMLButtonElement>('[data-testid="toolbar-button"]')!;
    expect(app().classList.contains("is-idle")).toBe(false);

    act(() => vi.advanceTimersByTime(2499));
    expect(app().classList.contains("is-idle")).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(app().classList.contains("is-idle")).toBe(true);

    act(() => {
      window.dispatchEvent(new MouseEvent("mousemove"));
    });
    expect(app().classList.contains("is-idle")).toBe(false);

    act(() => vi.advanceTimersByTime(2500));
    expect(app().classList.contains("is-idle")).toBe(true);
    act(() => {
      toolbarButton.focus();
    });
    expect(app().classList.contains("is-idle")).toBe(false);
  });

  it("hides the agent conversation bar in full screen and shows it again on exit", async () => {
    await renderApp();
    await openFiles({ ...makeSource("a.txt"), sessionId: "session-1" });
    const bar = () => container.querySelector(".agent-bar") as HTMLElement | null;
    expect(bar()).toBeTruthy();
    expect(window.getComputedStyle(bar()!).display).not.toBe("none");

    await enterWithF11();
    expect(app().classList.contains("is-fullscreen")).toBe(true);
    expect(window.getComputedStyle(bar()!).display).toBe("none");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Exit full screen"]')!.click();
    });
    expect(app().classList.contains("is-fullscreen")).toBe(false);
    expect(window.getComputedStyle(bar()!).display).not.toBe("none");
  });

  it("keeps Ctrl+Tab switching documents in full screen", async () => {
    await renderApp();
    await openFiles(makeSource("a.txt"), makeSource("b.txt"));
    expect(viewerText()).toContain("b.txt");

    await enterWithF11();
    await act(async () => {
      press("Tab", { ctrlKey: true });
    });
    expect(viewerText()).toContain("a.txt");
  });

  it("leaves full screen when the last tab is closed", async () => {
    await renderApp();
    await openFiles(makeSource("a.txt"));
    await enterWithF11();

    await act(async () => {
      press("w", { ctrlKey: true });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(app().classList.contains("is-fullscreen")).toBe(false);
    expect(container.querySelector(".chrome")).toBeTruthy();
  });

  it("follows the main process leave-full-screen event", async () => {
    await renderApp();
    await openFiles(makeSource("a.txt"));
    await enterWithF11();
    expect(fullScreenCb).toBeTruthy();

    await act(async () => {
      fullScreenCb!(false);
    });
    expect(app().classList.contains("is-fullscreen")).toBe(false);
    expect(container.querySelector(".chrome")).toBeTruthy();
  });
});
