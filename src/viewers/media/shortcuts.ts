export const SPEED_PRESETS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export const CAPTION_SIZES = [0.5, 0.75, 1, 1.5, 2] as const;
export const OPACITY_PRESETS = [0, 0.25, 0.5, 0.75, 1] as const;

export interface ShortcutKeyEvent {
  key: string;
  code: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

export type PlayerAction =
  | { type: "togglePlay" }
  | { type: "seek"; delta: number }
  | { type: "volume"; delta: number }
  | { type: "toggleMute" }
  | { type: "toggleFullscreen" }
  | { type: "toggleCaptions" }
  | { type: "captionSize"; delta: 1 | -1 }
  | { type: "cycleCaptionBgOpacity" }
  | { type: "cycleCaptionTextOpacity" }
  | { type: "cycleCaptionWindowOpacity" }
  | { type: "seekPercent"; fraction: number }
  | { type: "seekStart" }
  | { type: "seekEnd" }
  | { type: "frameStep"; direction: 1 | -1 }
  | { type: "speedStep"; direction: 1 | -1 }
  | { type: "playlistStep"; direction: 1 | -1 }
  | { type: "chapterStep"; direction: 1 | -1 }
  | { type: "subtitleDelay"; delta: number }
  | { type: "toggleStats" }
  | { type: "togglePlaylist" }
  | { type: "toggleShortcuts" };

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export function keyToAction(
  e: ShortcutKeyEvent,
  state: { paused: boolean },
): PlayerAction | null {
  if (e.metaKey || e.altKey) return null;

  if (e.ctrlKey) {
    if (e.key === "ArrowLeft") return { type: "chapterStep", direction: -1 };
    if (e.key === "ArrowRight") return { type: "chapterStep", direction: 1 };
    if (e.key.toLowerCase() === "j") return { type: "toggleStats" };
    return null;
  }

  const lower = e.key.toLowerCase();

  if (e.code === "Space" || e.key === " " || lower === "k") {
    return { type: "togglePlay" };
  }
  if (lower === "j") return { type: "seek", delta: -10 };
  if (lower === "l") return { type: "seek", delta: 10 };
  if (e.key === "ArrowLeft") return { type: "seek", delta: -5 };
  if (e.key === "ArrowRight") return { type: "seek", delta: 5 };
  if (e.key === "ArrowUp") return { type: "volume", delta: 0.05 };
  if (e.key === "ArrowDown") return { type: "volume", delta: -0.05 };
  if (lower === "m") return { type: "toggleMute" };
  if (lower === "f") return { type: "toggleFullscreen" };
  if (lower === "c") return { type: "toggleCaptions" };
  if (e.key === "+" || e.key === "=") return { type: "captionSize", delta: 1 };
  if (e.key === "-") return { type: "captionSize", delta: -1 };
  if (lower === "b") return { type: "cycleCaptionBgOpacity" };
  if (lower === "o") return { type: "cycleCaptionTextOpacity" };
  if (lower === "w") return { type: "cycleCaptionWindowOpacity" };

  if (e.key >= "0" && e.key <= "9") {
    return { type: "seekPercent", fraction: Number(e.key) / 10 };
  }
  if (e.code.startsWith("Numpad") && e.code.length === 7) {
    const digit = Number(e.code.slice(6));
    if (digit >= 0 && digit <= 9) {
      return { type: "seekPercent", fraction: digit / 10 };
    }
  }

  if (e.key === "Home") return { type: "seekStart" };
  if (e.key === "End") return { type: "seekEnd" };

  // mpv-style subtitle delay (z earlier / x later); no clash with the app's keys.
  if (lower === "z") return { type: "subtitleDelay", delta: -0.1 };
  if (lower === "x") return { type: "subtitleDelay", delta: 0.1 };
  if (lower === "i") return { type: "toggleStats" };
  if (lower === "p" && !e.shiftKey) return { type: "togglePlaylist" };

  if (e.key === ">" || (e.shiftKey && e.code === "Period")) {
    return { type: "speedStep", direction: 1 };
  }
  if (e.key === "<" || (e.shiftKey && e.code === "Comma")) {
    return { type: "speedStep", direction: -1 };
  }

  if (e.key === "," && state.paused) return { type: "frameStep", direction: -1 };
  if (e.key === "." && state.paused) return { type: "frameStep", direction: 1 };

  if (e.shiftKey && lower === "n") return { type: "playlistStep", direction: 1 };
  if (e.shiftKey && lower === "p") return { type: "playlistStep", direction: -1 };

  if (e.key === "?" || (e.shiftKey && e.code === "Slash")) {
    return { type: "toggleShortcuts" };
  }

  return null;
}
