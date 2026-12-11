import { describe, expect, it } from "vitest";
import { keyToAction, type ShortcutKeyEvent } from "../../src/viewers/media/shortcuts";

function ev(
  key: string,
  opts: Partial<ShortcutKeyEvent> = {},
): ShortcutKeyEvent {
  return {
    key,
    code: opts.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key),
    shiftKey: opts.shiftKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
    altKey: opts.altKey ?? false,
  };
}

describe("media shortcuts keyToAction", () => {
  const playing = { paused: false };
  const paused = { paused: true };

  it("maps play/pause keys", () => {
    expect(keyToAction(ev(" ", { code: "Space" }), playing)).toEqual({ type: "togglePlay" });
    expect(keyToAction(ev("k"), playing)).toEqual({ type: "togglePlay" });
    expect(keyToAction(ev("K", { shiftKey: true }), playing)).toEqual({ type: "togglePlay" });
  });

  it("maps seek keys j/l and ArrowLeft/ArrowRight", () => {
    expect(keyToAction(ev("j"), playing)).toEqual({ type: "seek", delta: -10 });
    expect(keyToAction(ev("l"), playing)).toEqual({ type: "seek", delta: 10 });
    expect(keyToAction(ev("ArrowLeft"), playing)).toEqual({ type: "seek", delta: -5 });
    expect(keyToAction(ev("ArrowRight"), playing)).toEqual({ type: "seek", delta: 5 });
  });

  it("maps volume and mute keys", () => {
    expect(keyToAction(ev("ArrowUp"), playing)).toEqual({ type: "volume", delta: 0.05 });
    expect(keyToAction(ev("ArrowDown"), playing)).toEqual({ type: "volume", delta: -0.05 });
    expect(keyToAction(ev("m"), playing)).toEqual({ type: "toggleMute" });
  });

  it("maps fullscreen and captions keys", () => {
    expect(keyToAction(ev("f"), playing)).toEqual({ type: "toggleFullscreen" });
    expect(keyToAction(ev("c"), playing)).toEqual({ type: "toggleCaptions" });
    expect(keyToAction(ev("+"), playing)).toEqual({ type: "captionSize", delta: 1 });
    expect(keyToAction(ev("="), playing)).toEqual({ type: "captionSize", delta: 1 });
    expect(keyToAction(ev("-"), playing)).toEqual({ type: "captionSize", delta: -1 });
    expect(keyToAction(ev("b"), playing)).toEqual({ type: "cycleCaptionBgOpacity" });
    expect(keyToAction(ev("o"), playing)).toEqual({ type: "cycleCaptionTextOpacity" });
    expect(keyToAction(ev("w"), playing)).toEqual({ type: "cycleCaptionWindowOpacity" });
  });

  it("maps 0-9 and numpad 0-9 to percentage seeks", () => {
    for (let d = 0; d <= 9; d++) {
      expect(keyToAction(ev(String(d), { code: `Digit${d}` }), playing)).toEqual({
        type: "seekPercent",
        fraction: d / 10,
      });
      expect(keyToAction(ev(String(d), { code: `Numpad${d}` }), playing)).toEqual({
        type: "seekPercent",
        fraction: d / 10,
      });
    }
  });

  it("maps Home and End", () => {
    expect(keyToAction(ev("Home"), playing)).toEqual({ type: "seekStart" });
    expect(keyToAction(ev("End"), playing)).toEqual({ type: "seekEnd" });
  });

  it("maps frame step , and . only when paused", () => {
    expect(keyToAction(ev(","), paused)).toEqual({ type: "frameStep", direction: -1 });
    expect(keyToAction(ev("."), paused)).toEqual({ type: "frameStep", direction: 1 });
    expect(keyToAction(ev(","), playing)).toBeNull();
    expect(keyToAction(ev("."), playing)).toBeNull();
  });

  it("maps > and < (Shift+. / Shift+,) to speed presets", () => {
    expect(keyToAction(ev(">", { code: "Period", shiftKey: true }), playing)).toEqual({
      type: "speedStep",
      direction: 1,
    });
    expect(keyToAction(ev("<", { code: "Comma", shiftKey: true }), playing)).toEqual({
      type: "speedStep",
      direction: -1,
    });
  });

  it("maps N and P (Shift+n / Shift+p) to playlist navigation", () => {
    expect(keyToAction(ev("N", { code: "KeyN", shiftKey: true }), playing)).toEqual({
      type: "playlistStep",
      direction: 1,
    });
    expect(keyToAction(ev("P", { code: "KeyP", shiftKey: true }), playing)).toEqual({
      type: "playlistStep",
      direction: -1,
    });
  });

  it("maps Ctrl+ArrowLeft and Ctrl+ArrowRight to chapters", () => {
    expect(keyToAction(ev("ArrowLeft", { ctrlKey: true }), playing)).toEqual({
      type: "chapterStep",
      direction: -1,
    });
    expect(keyToAction(ev("ArrowRight", { ctrlKey: true }), playing)).toEqual({
      type: "chapterStep",
      direction: 1,
    });
  });

  it("maps ? (Shift+/) to shortcuts overlay", () => {
    expect(keyToAction(ev("?", { code: "Slash", shiftKey: true }), playing)).toEqual({
      type: "toggleShortcuts",
    });
  });

  it("maps z and x to subtitle delay steps of 100 ms", () => {
    expect(keyToAction(ev("z"), playing)).toEqual({ type: "subtitleDelay", delta: -0.1 });
    expect(keyToAction(ev("x"), playing)).toEqual({ type: "subtitleDelay", delta: 0.1 });
    expect(keyToAction(ev("Z", { shiftKey: true }), playing)).toEqual({ type: "subtitleDelay", delta: -0.1 });
  });

  it("maps i and Ctrl+J to the live stats overlay", () => {
    expect(keyToAction(ev("i"), playing)).toEqual({ type: "toggleStats" });
    expect(keyToAction(ev("j", { ctrlKey: true }), playing)).toEqual({ type: "toggleStats" });
  });

  it("maps p to the folder playlist panel", () => {
    expect(keyToAction(ev("p"), playing)).toEqual({ type: "togglePlaylist" });
  });

  it("ignores other Ctrl/Meta/Alt modified keys", () => {
    expect(keyToAction(ev("k", { ctrlKey: true }), playing)).toBeNull();
    expect(keyToAction(ev("f", { metaKey: true }), playing)).toBeNull();
    expect(keyToAction(ev("m", { altKey: true }), playing)).toBeNull();
    expect(keyToAction(ev("ArrowUp", { ctrlKey: true }), playing)).toBeNull();
  });
});
