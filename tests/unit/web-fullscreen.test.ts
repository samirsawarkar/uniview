import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebBridge } from "../../src/shells/web";

const setFullscreenElement = (el: Element | null) => {
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => el });
};

const change = () => document.dispatchEvent(new Event("fullscreenchange"));

describe("web shell full-screen state", () => {
  afterEach(() => {
    delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    delete (document as { exitFullscreen?: unknown }).exitFullscreen;
    delete (document.documentElement as { requestFullscreen?: unknown }).requestFullscreen;
    vi.restoreAllMocks();
  });

  it("stays in app full screen while a child element takes and gives back full screen", async () => {
    const child = document.createElement("div");
    const states: boolean[] = [];
    const bridge = createWebBridge();
    const off = bridge.onFullScreenChange!((on) => states.push(on));
    try {
      (document.documentElement as any).requestFullscreen = vi.fn(async () =>
        setFullscreenElement(document.documentElement)
      );
      (document as any).exitFullscreen = vi.fn(async () => setFullscreenElement(null));

      await bridge.setFullScreen!(true);
      change();

      // The image viewer asks for its own full screen, then gives it back.
      setFullscreenElement(child);
      change();
      setFullscreenElement(document.documentElement);
      change();

      setFullscreenElement(null);
      change();

      expect(states).toEqual([true, true, true, false]);
    } finally {
      off();
    }
  });

  it("leaving app full screen while a child is on top exits both levels", async () => {
    const child = document.createElement("div");
    const stack: Element[] = [];
    const show = () => setFullscreenElement(stack[stack.length - 1] ?? null);
    (document.documentElement as any).requestFullscreen = vi.fn(async () => {
      stack.push(document.documentElement);
      show();
      change();
    });
    (document as any).exitFullscreen = vi.fn(async () => {
      stack.pop();
      show();
      change();
    });

    const states: boolean[] = [];
    const bridge = createWebBridge();
    const off = bridge.onFullScreenChange!((on) => states.push(on));
    try {
      await bridge.setFullScreen!(true);
      change();
      stack.push(child);
      show();
      change();
      expect(states.at(-1)).toBe(true);

      await bridge.setFullScreen!(false);

      expect(stack).toEqual([]);
      expect(document.fullscreenElement).toBeNull();
      expect(states.at(-1)).toBe(false);
    } finally {
      off();
    }
  });
});
