import { describe, expect, it, vi } from "vitest";
import { createSetFullScreenHandler } from "../../electron/lib/window-lifecycle.mjs";

function makeWindow({ maximized = false } = {}) {
  return { setFullScreen: vi.fn(), isMaximized: vi.fn(() => maximized), maximize: vi.fn() };
}

describe("uniview:set-full-screen handler", () => {
  it("toggles only the sender's own BrowserWindow", () => {
    const senderWindow = makeWindow();
    const otherWindow = makeWindow();
    const handler = createSetFullScreenHandler({
      BrowserWindow: {
        fromWebContents: (sender: unknown) => (sender === "sender" ? senderWindow : otherWindow),
      },
      fromApp: () => true,
    });

    handler({ sender: "sender" } as never, true);
    expect(senderWindow.setFullScreen).toHaveBeenCalledWith(true);
    expect(otherWindow.setFullScreen).not.toHaveBeenCalled();

    handler({ sender: "sender" } as never, false);
    expect(senderWindow.setFullScreen).toHaveBeenLastCalledWith(false);
    expect(otherWindow.setFullScreen).not.toHaveBeenCalled();
  });

  it("ignores non-boolean input", () => {
    const window = makeWindow();
    const handler = createSetFullScreenHandler({
      BrowserWindow: { fromWebContents: () => window },
      fromApp: () => true,
    });

    for (const value of ["true", 1, 0, null, undefined, {}]) {
      handler({ sender: "sender" } as never, value);
    }
    expect(window.setFullScreen).not.toHaveBeenCalled();
  });

  it("restores a maximised window after it leaves full screen", () => {
    const window = makeWindow({ maximized: true });
    const handler = createSetFullScreenHandler({
      BrowserWindow: { fromWebContents: () => window },
      fromApp: () => true,
    });

    handler({ sender: "sender" } as never, true);
    handler({ sender: "sender" } as never, false);

    expect(window.setFullScreen).toHaveBeenNthCalledWith(1, true);
    expect(window.setFullScreen).toHaveBeenNthCalledWith(2, false);
    expect(window.maximize).toHaveBeenCalledTimes(1);
  });

  it("does not maximise a window that was not maximised", () => {
    const window = makeWindow();
    const handler = createSetFullScreenHandler({
      BrowserWindow: { fromWebContents: () => window },
      fromApp: () => true,
    });

    handler({ sender: "sender" } as never, true);
    handler({ sender: "sender" } as never, false);

    expect(window.maximize).not.toHaveBeenCalled();
  });

  it("rejects a sender that is not the app's own frame", () => {
    const window = makeWindow();
    const handler = createSetFullScreenHandler({
      BrowserWindow: { fromWebContents: () => window },
      fromApp: () => false,
    });

    expect(() => handler({ sender: "sender" } as never, true)).toThrow(/refused/i);
    expect(window.setFullScreen).not.toHaveBeenCalled();
  });
});
