// Pure helpers for Electron window lifecycle and shortcut management.
// No electron imports, so they are unit-testable.

/**
 * Session slot and renderer arguments for a window. Only the first window restores the last session;
 * every other window starts fresh and saves into its own slot, merged into the main one on quit.
 *
 * @param {number} index - 0-based creation order in this process
 * @returns {{ slot: string, restore: boolean, args: string[] }}
 */
export function windowSessionArgs(index) {
  const slot = index === 0 ? "main" : `w${index}`;
  const restore = index === 0;
  return {
    slot,
    restore,
    args: [`--uniview-session-slot=${slot}`, ...(restore ? ["--uniview-restore-session"] : [])],
  };
}

/**
 * Matches Ctrl+N (or Cmd+N on macOS) keydown shortcuts from WebContents before-input-event.
 *
 * @param {object} input - Electron before-input-event input object
 * @param {string} [platform=process.platform] - OS platform
 * @returns {boolean}
 */
export function isNewWindowShortcut(input, platform = process.platform) {
  if (!input || typeof input !== "object") return false;
  if (input.type !== "keyDown" && input.type !== "keydown") return false;
  if (input.isAutoRepeat) return false;
  if (input.alt || input.shift) return false;

  const key = typeof input.key === "string" ? input.key.toLowerCase() : "";
  const code = typeof input.code === "string" ? input.code : "";
  if (key !== "n" && code !== "KeyN") return false;

  if (platform === "darwin") {
    return Boolean(input.meta && !input.control);
  }
  return Boolean(input.control && !input.meta);
}

/**
 * Remembers whether a window was maximised when it entered full screen and restores it on leave.
 * Electron clears the maximised state as the window switches, so the value is tracked from the
 * window's own maximise/unmaximise/restore events while it is not full screen. Listens to the
 * window's events, so the IPC handler, the View menu, the OS and shortcuts all take the same path.
 *
 * @param {object} window - Electron BrowserWindow
 * @returns {void}
 */
export function attachFullScreenRestore(window) {
  const readMaximized = () => typeof window.isMaximized === "function" && window.isMaximized() === true;
  let maximized = readMaximized();
  const track = () => {
    if (typeof window.isFullScreen === "function" && window.isFullScreen() === true) return;
    maximized = readMaximized();
  };
  window.on("maximize", track);
  window.on("unmaximize", track);
  window.on("restore", track);
  window.on("leave-full-screen", () => {
    if (maximized && typeof window.maximize === "function") window.maximize();
  });
}

/**
 * Handler for uniview:set-full-screen. Only the sender's own window changes, and only for a boolean.
 *
 * @param {object} deps
 * @param {{ fromWebContents?: (sender: unknown) => any }} deps.BrowserWindow
 * @param {(event: unknown) => boolean} [deps.fromApp]
 * @returns {(event: any, on: unknown) => void}
 */
export function createSetFullScreenHandler({ BrowserWindow, fromApp = () => false }) {
  return (event, on) => {
    if (!fromApp(event)) throw new Error("Request refused: unknown sender");
    if (typeof on !== "boolean") return;
    const target = BrowserWindow?.fromWebContents?.(event?.sender);
    if (!target) return;
    target.setFullScreen(on);
  };
}

/**
 * Checks whether any live (non-destroyed) window remains among allWindows other than currentWindow.
 *
 * @param {Array<any>} allWindows - List of windows (e.g. from BrowserWindow.getAllWindows())
 * @param {any} [currentWindow] - The window to exclude (e.g. crashing or closing window)
 * @returns {boolean}
 */
export function hasOtherLiveWindows(allWindows, currentWindow) {
  if (!Array.isArray(allWindows)) return false;
  return allWindows.some((candidate) => {
    if (!candidate || candidate === currentWindow) return false;
    if (typeof candidate.isDestroyed === "function" && candidate.isDestroyed()) return false;
    return true;
  });
}

/**
 * Decides whether appAgents should be stopped when a window's render process is gone.
 * Returns true only when no other live window remains.
 *
 * @param {Array<any>} allWindows - List of windows (e.g. from BrowserWindow.getAllWindows())
 * @param {any} [currentWindow] - The window experiencing render-process-gone
 * @returns {boolean}
 */
export function shouldStopAppAgentsOnRenderProcessGone(allWindows, currentWindow) {
  return !hasOtherLiveWindows(allWindows, currentWindow);
}
