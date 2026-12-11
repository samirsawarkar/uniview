import type { FileSource, ShellBridge } from "../core/types";
import { blobSource } from "./sources";

/** Show the browser file picker. Resolves to [] if the user cancels. */
export function pickWithInput(): Promise<FileSource[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.style.display = "none";
    input.setAttribute("data-testid", "file-input");
    let settled = false;
    const finish = (files: FileSource[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => finish(Array.from(input.files ?? []).map((f) => blobSource(f, f.name))));
    input.addEventListener("cancel", () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

export function createWebBridge(kind: "web" | "capacitor" = "web"): ShellBridge {
  const listeners = new Set<(files: FileSource[]) => void>();
  // App mode is its own state: a viewer's element full screen can sit on top of it and must not clear it.
  let appFullScreen = false;
  // Files handed over before the UI subscribed (a share intent at cold start) wait here.
  const queued: FileSource[][] = [];
  // Let platform glue (Capacitor intents, tests) hand files to the app.
  (window as unknown as { __univiewOpen?: (files: FileSource[]) => void }).__univiewOpen = (files) => {
    if (!listeners.size) queued.push(files);
    for (const l of listeners) l(files);
  };

  const errorListeners = new Set<(message: string) => void>();
  const queuedErrors: string[] = [];
  (window as unknown as { __univiewOpenError?: (message: string) => void }).__univiewOpenError = (message) => {
    if (!errorListeners.size) queuedErrors.push(message);
    for (const l of errorListeners) l(message);
  };

  return {
    kind,
    pickFiles: pickWithInput,
    setFullScreen: async (on) => {
      try {
        if (on) {
          appFullScreen = true;
          if (!document.fullscreenElement) await document.documentElement.requestFullscreen?.();
        } else {
          appFullScreen = false;
          // A child viewer may be on top; leave every level so the app really returns to the page.
          for (let depth = 0; document.fullscreenElement && depth < 8; depth++) {
            await document.exitFullscreen?.();
          }
        }
      } catch {
        // No Fullscreen API (or it was refused): the UI still hides, which is the documented fallback.
      }
    },
    onFullScreenChange(cb) {
      const handler = () => {
        if (document.fullscreenElement === null) appFullScreen = false;
        else if (document.fullscreenElement === document.documentElement) appFullScreen = true;
        // Any other element is a child viewer on top: the app's own mode does not change.
        cb(appFullScreen);
      };
      document.addEventListener("fullscreenchange", handler);
      return () => document.removeEventListener("fullscreenchange", handler);
    },
    onExternalOpen(cb) {
      listeners.add(cb);
      for (const files of queued.splice(0)) cb(files);
      return () => listeners.delete(cb);
    },
    onExternalOpenError(cb) {
      errorListeners.add(cb);
      for (const msg of queuedErrors.splice(0)) cb(msg);
      return () => errorListeners.delete(cb);
    },
  };
}
