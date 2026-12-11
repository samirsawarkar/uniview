import { describe, expect, it, vi } from "vitest";
import { attachFullScreenRestore, createSetFullScreenHandler } from "../../electron/lib/window-lifecycle.mjs";

type Listener = () => void;

/** BrowserWindow stand-in that emits the real events setFullScreen and maximise actions produce. */
function makeWindow({ maximized = false } = {}) {
  const listeners = new Map<string, Listener[]>();
  const window = {
    fullScreen: false,
    maximized,
    setFullScreen: vi.fn((on: boolean) => {
      window.fullScreen = on;
      window.emit(on ? "enter-full-screen" : "leave-full-screen");
    }),
    isFullScreen: () => window.fullScreen,
    // Electron 45 on Windows clears the maximised state as the window enters full screen.
    isMaximized: vi.fn(() => !window.fullScreen && window.maximized),
    maximize: vi.fn(() => {
      window.maximized = true;
      window.emit("maximize");
    }),
    unmaximize: vi.fn(() => {
      window.maximized = false;
      window.emit("unmaximize");
    }),
    on: (event: string, cb: Listener) => {
      listeners.set(event, [...(listeners.get(event) ?? []), cb]);
    },
    emit: (event: string) => {
      for (const cb of listeners.get(event) ?? []) cb();
    },
  };
  return window;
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

  it("restores a maximised window after IPC leaves full screen", () => {
    const window = makeWindow({ maximized: true });
    attachFullScreenRestore(window);
    const handler = createSetFullScreenHandler({
      BrowserWindow: { fromWebContents: () => window },
      fromApp: () => true,
    });

    handler({ sender: "sender" } as never, true);
    // Entering full screen already cleared it, so the restore must come from the tracked state.
    expect(window.isMaximized()).toBe(false);
    handler({ sender: "sender" } as never, false);

    expect(window.setFullScreen).toHaveBeenNthCalledWith(1, true);
    expect(window.setFullScreen).toHaveBeenNthCalledWith(2, false);
    expect(window.maximize).toHaveBeenCalledTimes(1);
  });

  it("restores a maximised window when the View menu enters full screen directly", () => {
    const window = makeWindow({ maximized: true });
    attachFullScreenRestore(window);

    // The View menu does exactly this: no IPC, no set-full-screen handler.
    window.setFullScreen(!window.isFullScreen());
    expect(window.isMaximized()).toBe(false);
    window.setFullScreen(!window.isFullScreen());

    expect(window.maximize).toHaveBeenCalledTimes(1);
  });

  it("does not maximise a window that was not maximised", () => {
    const window = makeWindow();
    attachFullScreenRestore(window);
    expect(window.isMaximized).toHaveBeenCalledTimes(1);

    window.setFullScreen(true);
    window.setFullScreen(false);

    expect(window.maximize).not.toHaveBeenCalled();
  });

  it("tracks a window maximised while out of full screen", () => {
    const window = makeWindow();
    attachFullScreenRestore(window);

    window.maximize();
    window.setFullScreen(true);
    expect(window.isMaximized()).toBe(false);
    window.setFullScreen(false);

    // Once by the user before full screen, once restored on leave.
    expect(window.maximize).toHaveBeenCalledTimes(2);
  });

  it("forgets a window unmaximised before full screen", () => {
    const window = makeWindow({ maximized: true });
    attachFullScreenRestore(window);

    window.unmaximize();
    window.setFullScreen(true);
    window.setFullScreen(false);

    expect(window.maximize).not.toHaveBeenCalled();
  });

  it("ignores maximise events while the window is full screen", () => {
    const window = makeWindow({ maximized: true });
    attachFullScreenRestore(window);

    window.setFullScreen(true);
    window.emit("unmaximize");
    window.setFullScreen(false);

    expect(window.maximize).toHaveBeenCalledTimes(1);
  });

  it("re-reads the window state on restore", () => {
    const window = makeWindow();
    attachFullScreenRestore(window);
    window.isMaximized.mockClear();

    window.emit("restore");

    expect(window.isMaximized).toHaveBeenCalledTimes(1);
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
