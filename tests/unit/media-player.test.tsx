// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MediaViewer from "../../src/viewers/MediaViewer";
import type { Detection, FileSource } from "../../src/core/types";
import type { MediaServices } from "../../src/viewers/media/services";

let shellKind: "web" | "electron" = "web";
vi.mock("../../src/shells", () => ({ getBridge: () => ({ kind: shellKind }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSource(name = "demo.mp4", size = 1024): FileSource {
  return {
    id: name,
    name,
    size,
    path: `/videos/${name}`,
    url: async () => `blob:${name}`,
    readAll: async () => new ArrayBuffer(0),
    readRange: async () => new ArrayBuffer(0),
    release: () => {},
  };
}

const videoDetection: Detection = {
  kind: "video",
  ext: "mp4",
  label: "MP4 video",
  by: "extension",
};

function stubMediaElement(el: HTMLMediaElement, initialDuration = 100) {
  let _paused = true;
  let _currentTime = 0;
  let _duration = initialDuration;
  let _volume = 1;
  let _muted = false;
  let _playbackRate = 1;

  Object.defineProperty(el, "paused", { get: () => _paused, configurable: true });
  Object.defineProperty(el, "duration", {
    get: () => _duration,
    set: (v) => { _duration = v; },
    configurable: true,
  });
  Object.defineProperty(el, "currentTime", {
    get: () => _currentTime,
    set: (v) => { _currentTime = v; },
    configurable: true,
  });
  Object.defineProperty(el, "volume", {
    get: () => _volume,
    set: (v) => { _volume = v; },
    configurable: true,
  });
  Object.defineProperty(el, "muted", {
    get: () => _muted,
    set: (v) => { _muted = v; },
    configurable: true,
  });
  Object.defineProperty(el, "playbackRate", {
    get: () => _playbackRate,
    set: (v) => { _playbackRate = v; },
    configurable: true,
  });
  Object.defineProperty(el, "videoWidth", { get: () => 1920, configurable: true });
  Object.defineProperty(el, "videoHeight", { get: () => 1080, configurable: true });
  Object.defineProperty(el, "buffered", {
    get: () => ({
      length: 1,
      start: () => 0,
      end: () => _currentTime + 20,
    }),
    configurable: true,
  });

  el.play = vi.fn(async () => {
    _paused = false;
    el.dispatchEvent(new Event("play"));
  });
  el.pause = vi.fn(() => {
    _paused = true;
    el.dispatchEvent(new Event("pause"));
  });
}

function setFullscreenElement(el: Element | null) {
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => el });
}

function makeFakeServices(overrides: Partial<MediaServices> = {}): MediaServices {
  const resumeStore = new Map<string, number>();
  return {
    info: async () => ({ chapters: [], audioTracks: [], stats: {} }),
    subtitles: async () => [],
    loadSubtitle: async () => [],
    pickSubtitle: async () => null,
    playlist: async (s) => [s],
    resume: {
      get: (k) => resumeStore.get(k) ?? null,
      set: (k, t) => { resumeStore.set(k, t); },
      clear: (k) => { resumeStore.delete(k); },
    },
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

async function renderPlayer(props: Partial<React.ComponentProps<typeof MediaViewer>> = {}) {
  await act(async () => {
    root.render(
      <MediaViewer
        source={props.source ?? makeSource()}
        detection={props.detection ?? videoDetection}
        onReady={props.onReady ?? vi.fn()}
        onOpen={props.onOpen ?? vi.fn()}
        active={props.active ?? true}
        services={props.services ?? makeFakeServices()}
        appFullScreen={props.appFullScreen}
        onToggleAppFullScreen={props.onToggleAppFullScreen}
      />,
    );
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function keyDown(key: string, opts: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...opts }));
  });
}

describe("MediaViewer player-ui", () => {
  beforeEach(() => {
    localStorage.clear();
    shellKind = "web";
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    delete (document as { exitFullscreen?: unknown }).exitFullscreen;
    vi.useRealTimers();
  });

  it("toggles play/pause with K and seeks with J/L and digits, clamping to [0, duration]", async () => {
    await renderPlayer();
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    expect(video).toBeTruthy();
    stubMediaElement(video, 100);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    keyDown("k", { code: "KeyK" });
    expect(video.play).toHaveBeenCalledTimes(1);

    keyDown("k", { code: "KeyK" });
    expect(video.pause).toHaveBeenCalledTimes(1);

    keyDown("l", { code: "KeyL" });
    expect(video.currentTime).toBe(10);

    keyDown("j", { code: "KeyJ" });
    expect(video.currentTime).toBe(0);

    keyDown("j", { code: "KeyJ" });
    expect(video.currentTime).toBe(0);

    keyDown("5", { code: "Digit5" });
    expect(video.currentTime).toBe(50);

    for (let i = 0; i < 6; i++) keyDown("l", { code: "KeyL" });
    expect(video.currentTime).toBe(100);
  });

  it("wraps speed presets at ends and clamps/persists volume", async () => {
    await renderPlayer();
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 100);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    keyDown("ArrowUp", { code: "ArrowUp" });
    expect(video.volume).toBe(1);

    keyDown("ArrowDown", { code: "ArrowDown" });
    expect(video.volume).toBeCloseTo(0.95, 2);
    expect(localStorage.getItem("uniview.player.volume")).toBe("0.95");

    keyDown("<", { code: "Comma", shiftKey: true });
    expect(video.playbackRate).toBe(0.75);
    keyDown("<", { code: "Comma", shiftKey: true });
    expect(video.playbackRate).toBe(0.5);
    keyDown("<", { code: "Comma", shiftKey: true });
    expect(video.playbackRate).toBe(0.25);
    keyDown("<", { code: "Comma", shiftKey: true });
    expect(video.playbackRate).toBe(2);
  });

  it("displays caption cue at the right time", async () => {
    localStorage.setItem("uniview.player.captions", "true");
    const services = makeFakeServices({
      subtitles: async () => [{ id: "en", label: "English", kind: "sidecar" }],
      loadSubtitle: async () => [{ start: 5, end: 10, text: "Hello world" }],
    });

    await renderPlayer({ services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 100);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    act(() => {
      video.currentTime = 6;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(container.textContent).toContain("Hello world");

    act(() => {
      video.currentTime = 12;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(container.textContent).not.toContain("Hello world");
  });

  it("shows resume toast and restarts on Start over", async () => {
    const services = makeFakeServices();
    services.resume.set("/videos/demo.mp4|1024", 125, 300);

    await renderPlayer({ services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 300);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    expect(video.currentTime).toBe(125);
    expect(container.textContent).toContain("Resumed from 2:05");

    const btn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Start over"),
    );
    expect(btn).toBeTruthy();
    act(() => { btn?.click(); });
    expect(video.currentTime).toBe(0);
  });

  it("falls back to stream on MediaError and re-requests stream on far seek", async () => {
    const streamMock = vi.fn(async (_s, opts: { start: number }) => ({
      url: `http://stream.local/${opts.start}`,
      startOffset: opts.start,
      duration: 200,
      mode: "transcode" as const,
    }));
    const services = makeFakeServices({ stream: streamMock });

    await renderPlayer({ services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 200);

    Object.defineProperty(video, "error", { get: () => ({ code: 4 }), configurable: true });
    await act(async () => {
      video.dispatchEvent(new Event("error"));
      await Promise.resolve();
    });

    expect(streamMock).toHaveBeenCalledWith(expect.anything(), { start: 0, audioTrack: undefined });
    expect(video.getAttribute("src")).toBe("http://stream.local/0");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "6", code: "Digit6", bubbles: true }));
      await Promise.resolve();
    });
    expect(streamMock).toHaveBeenCalledWith(expect.anything(), { start: 120, audioTrack: undefined });
  });

  it("shows autoplay-next countdown at end and cancels it", async () => {
    vi.useFakeTimers();
    const s1 = makeSource("ep1.mp4", 100);
    const s2 = makeSource("ep2.mp4", 200);
    localStorage.setItem("uniview.player.autoplay", "true");

    const services = makeFakeServices({
      playlist: async () => [s1, s2],
    });

    await renderPlayer({ source: s1, services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 60);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    act(() => { video.dispatchEvent(new Event("ended")); });
    expect(container.textContent).toContain("Up next: ep2.mp4");

    const cancelBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Cancel"),
    );
    expect(cancelBtn).toBeTruthy();
    act(() => { cancelBtn?.click(); });
    expect(container.textContent).not.toContain("Up next: ep2.mp4");
  });

  it("ignores shortcuts when active={false}", async () => {
    await renderPlayer({ active: false });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 100);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    keyDown("k", { code: "KeyK" });
    expect(video.play).not.toHaveBeenCalled();
  });

  it("saves resume every 5s while playing, once on unmount, and none after end", async () => {
    vi.useFakeTimers();
    const setSpy = vi.fn();
    const services = makeFakeServices({
      resume: {
        get: () => null,
        set: setSpy,
        clear: vi.fn(),
      },
    });

    await renderPlayer({ services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 120);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    // Start playing
    await act(async () => { await video.play(); });
    setSpy.mockClear();

    // Advance 2s, trigger timeupdate to 2s -> should NOT save or reset 5s interval
    act(() => {
      vi.advanceTimersByTime(2000);
      video.currentTime = 2;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(setSpy).not.toHaveBeenCalled();

    // Advance another 3s (total 5s since play) -> should save once with latest time (2s)
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenLastCalledWith("/videos/demo.mp4|1024", 2, 120);

    // Trigger another timeupdate at 7s -> should NOT trigger unmount save
    act(() => {
      vi.advanceTimersByTime(2000);
      video.currentTime = 7;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(setSpy).toHaveBeenCalledTimes(1);

    // Advance 3s (total 10s) -> second 5s interval save
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(setSpy).toHaveBeenLastCalledWith("/videos/demo.mp4|1024", 7, 120);

    // Unmount -> saves exactly once
    setSpy.mockClear();
    act(() => {
      root.unmount();
    });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenLastCalledWith("/videos/demo.mp4|1024", 7, 120);

    // Render again, play to end, then unmount -> none after end
    setSpy.mockClear();
    root = createRoot(container);
    await renderPlayer({ services });
    const video2 = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video2, 120);
    act(() => { video2.dispatchEvent(new Event("loadedmetadata")); });
    await act(async () => { await video2.play(); });
    act(() => {
      video2.currentTime = 120;
      video2.dispatchEvent(new Event("timeupdate"));
      video2.dispatchEvent(new Event("ended"));
    });
    setSpy.mockClear();

    act(() => {
      vi.advanceTimersByTime(10000);
    });
    act(() => {
      root.unmount();
    });
    expect(setSpy).not.toHaveBeenCalled();
  });

  it("saves the position when the window goes away, before React can unmount", async () => {
    const setSpy = vi.fn();
    const services = makeFakeServices({
      resume: { get: () => null, set: setSpy, clear: vi.fn() },
    });

    await renderPlayer({ services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 120);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    act(() => {
      video.currentTime = 42;
      video.dispatchEvent(new Event("timeupdate"));
    });
    setSpy.mockClear();

    // A closing window tears the document down without running React cleanup: the page events must save.
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(setSpy).toHaveBeenCalledWith("/videos/demo.mp4|1024", 42, 120);

    setSpy.mockClear();
    act(() => { window.dispatchEvent(new Event("beforeunload")); });
    expect(setSpy).toHaveBeenCalledWith("/videos/demo.mp4|1024", 42, 120);
  });

  it("hides controls and cursor (is-idle) after 3s while playing", async () => {
    vi.useFakeTimers();
    await renderPlayer();
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 100);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    const stage = container.querySelector(".ytp-stage") as HTMLElement;
    expect(stage.classList.contains("is-idle")).toBe(false);

    // While paused, stays visible even after 3s
    act(() => { vi.advanceTimersByTime(3500); });
    expect(stage.classList.contains("is-idle")).toBe(false);

    // While playing, becomes idle after 3s
    await act(async () => { await video.play(); });
    expect(stage.classList.contains("is-idle")).toBe(false);
    act(() => { vi.advanceTimersByTime(3000); });
    expect(stage.classList.contains("is-idle")).toBe(true);
  });

  it("touch tap only toggles controls and double-tap seeks left/right without synthesized click/dblclick", async () => {
    await renderPlayer();
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 100);
    act(() => {
      video.currentTime = 30;
      video.dispatchEvent(new Event("loadedmetadata"));
      video.dispatchEvent(new Event("timeupdate"));
    });
    video.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200, x: 0, y: 0, toJSON: () => ({}) });

    const stage = container.querySelector(".ytp-stage") as HTMLElement;
    const playSpy = video.play as ReturnType<typeof vi.fn>;

    // Single touch tap in centre (x=150) + synthesized click
    act(() => {
      const te = new Event("touchend", { bubbles: true, cancelable: true });
      Object.defineProperty(te, "changedTouches", { value: [{ clientX: 150, clientY: 100 }] });
      video.dispatchEvent(te);
      const clickEv = new MouseEvent("click", { bubbles: true, detail: 1 });
      video.dispatchEvent(clickEv);
    });
    expect(playSpy).not.toHaveBeenCalled();
    expect(stage.classList.contains("is-idle")).toBe(true);

    // Double touch tap on left third (x=30) + synthesized dblclick
    act(() => {
      const te1 = new Event("touchend", { bubbles: true, cancelable: true });
      Object.defineProperty(te1, "changedTouches", { value: [{ clientX: 30, clientY: 100 }] });
      video.dispatchEvent(te1);
      const te2 = new Event("touchend", { bubbles: true, cancelable: true });
      Object.defineProperty(te2, "changedTouches", { value: [{ clientX: 30, clientY: 100 }] });
      video.dispatchEvent(te2);
      video.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(video.currentTime).toBe(20);
    expect(container.querySelector(".ytp-touch-ripple.left")).not.toBeNull();
  });

  it("hides reveal buttons when services.reveal is undefined and calls services.reveal when provided", async () => {
    const onOpen = vi.fn();
    await renderPlayer({ onOpen });
    const stage = container.querySelector(".ytp-stage") as HTMLElement;

    // Context menu without services.reveal: no "Show in folder"
    act(() => {
      stage.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
    });
    expect(container.textContent).not.toContain("Show in folder");

    // With services.reveal: "Show in folder" calls services.reveal(source), not onOpen
    const reveal = vi.fn();
    await renderPlayer({ onOpen, services: makeFakeServices({ reveal }) });
    const stage2 = container.querySelector(".ytp-stage") as HTMLElement;
    act(() => {
      stage2.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
    });
    const showBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Show in folder"));
    expect(showBtn).toBeDefined();
    act(() => { showBtn!.click(); });
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("applies windowOpacityIdx (w shortcut) to the caption window box separately from bgOpacityIdx and textOpacityIdx", async () => {
    const services = makeFakeServices({
      subtitles: async () => [{ id: "sub1", label: "English", kind: "sidecar" }],
      loadSubtitle: async () => [{ start: 0, end: 10, text: "Hello world" }],
    });
    await renderPlayer({ services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 100);
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
    });

    // Enable captions with 'c'
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }));
    });
    await act(async () => { await Promise.resolve(); });

    const captionBox = container.querySelector(".ytp-captions") as HTMLElement;
    expect(captionBox).not.toBeNull();
    const initialBg = getComputedStyle(captionBox).backgroundColor;

    // Press 'w' to cycle windowOpacityIdx (0 -> 0.25)
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", bubbles: true }));
    });
    const updatedBg = getComputedStyle(captionBox).backgroundColor;
    expect(updatedBg).not.toBe(initialBg);
  });

  it("starts directly in stream mode when services.info reports a non-direct planMode without falling back via MediaError", async () => {
    const streamMock = vi.fn(async (_s, opts: { start: number }) => ({
      url: `uniview-media://stream-1/${opts.start}`,
      startOffset: opts.start,
      duration: 180,
      mode: "remux" as const,
    }));
    const services = makeFakeServices({
      info: async () => ({
        duration: 180,
        chapters: [],
        audioTracks: [],
        stats: {},
        planMode: "remux",
      }),
      stream: streamMock,
    });

    await renderPlayer({ source: makeSource("movie.mkv", 2048), services });
    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(streamMock).toHaveBeenCalledWith(expect.anything(), { start: 0, audioTrack: undefined });

    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    expect(video).toBeTruthy();
    expect(video.getAttribute("src")).toBe("uniview-media://stream-1/0");
  });

  it("shows the error card when services.info reports unsupported or stream returns null for non-direct planMode", async () => {
    const unsupportedServices = makeFakeServices({
      info: async () => ({
        chapters: [],
        audioTracks: [],
        stats: {},
        planMode: "unsupported",
      }),
    });
    await renderPlayer({ source: makeSource("weird.avi", 1024), services: unsupportedServices });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Cannot play");

    const nullStreamServices = makeFakeServices({
      info: async () => ({
        chapters: [],
        audioTracks: [],
        stats: {},
        planMode: "transcode",
      }),
      stream: async () => null,
    });
    await renderPlayer({ source: makeSource("weird2.avi", 1024), services: nullStreamServices });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Cannot play");
  });

  it("in web outside app full screen, F fills the video stage and leaving returns to the normal window", async () => {
    const onToggleAppFullScreen = vi.fn();
    await renderPlayer({ appFullScreen: false, onToggleAppFullScreen });
    const stage = container.querySelector(".media-viewer") as HTMLElement;
    const stack: Element[] = [];
    const show = () => setFullscreenElement(stack[stack.length - 1] ?? null);
    const request = vi.fn(async () => {
      stack.push(stage);
      show();
    });
    (stage as any).requestFullscreen = request;
    const exit = vi.fn(async () => {
      stack.pop();
      show();
    });
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });

    keyDown("f", { code: "KeyF" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(document.fullscreenElement).toBe(stage);
    expect(onToggleAppFullScreen).not.toHaveBeenCalled();

    keyDown("f", { code: "KeyF" });
    expect(exit).toHaveBeenCalledTimes(1);
    expect(document.fullscreenElement).toBeNull();
    expect(onToggleAppFullScreen).not.toHaveBeenCalled();
  });

  it("in web app full screen, F fills the video stage and leaving returns to app full screen", async () => {
    const onToggleAppFullScreen = vi.fn();
    await renderPlayer({ appFullScreen: true, onToggleAppFullScreen });
    const stage = container.querySelector(".media-viewer") as HTMLElement;
    const stack: Element[] = [document.documentElement];
    const show = () => setFullscreenElement(stack[stack.length - 1] ?? null);
    const request = vi.fn(async () => {
      stack.push(stage);
      show();
    });
    (stage as any).requestFullscreen = request;
    const exit = vi.fn(async () => {
      stack.pop();
      show();
    });
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });
    show();

    keyDown("f", { code: "KeyF" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
    expect(document.fullscreenElement).toBe(stage);

    keyDown("f", { code: "KeyF" });
    expect(exit).toHaveBeenCalledTimes(1);
    expect(document.fullscreenElement).toBe(document.documentElement);
    expect(onToggleAppFullScreen).not.toHaveBeenCalled();
  });

  it("in Electron outside app full screen, F fills the whole screen and F again restores the window", async () => {
    shellKind = "electron";
    const onToggleAppFullScreen = vi.fn();
    await renderPlayer({ appFullScreen: false, onToggleAppFullScreen });
    const stage = container.querySelector(".media-viewer") as HTMLElement;
    const request = vi.fn();
    (stage as any).requestFullscreen = request;
    const exit = vi.fn();
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });

    keyDown("f", { code: "KeyF" });
    expect(onToggleAppFullScreen).toHaveBeenCalledTimes(1);
    expect(stage.classList.contains("is-player-fullscreen")).toBe(true);
    expect(stage.hasAttribute("data-escape-layer")).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    keyDown("f", { code: "KeyF" });
    expect(onToggleAppFullScreen).toHaveBeenCalledTimes(2);
    expect(stage.classList.contains("is-player-fullscreen")).toBe(false);
    expect(stage.hasAttribute("data-escape-layer")).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it("in Electron outside app full screen, the Fullscreen button and Esc restore the window", async () => {
    shellKind = "electron";
    const onToggleAppFullScreen = vi.fn();
    await renderPlayer({ appFullScreen: false, onToggleAppFullScreen });
    const stage = container.querySelector(".media-viewer") as HTMLElement;

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="Fullscreen"]')!.click();
    });
    expect(onToggleAppFullScreen).toHaveBeenCalledTimes(1);
    expect(stage.classList.contains("is-player-fullscreen")).toBe(true);

    keyDown("Escape");
    expect(onToggleAppFullScreen).toHaveBeenCalledTimes(2);
    expect(stage.classList.contains("is-player-fullscreen")).toBe(false);
  });

  it("in Electron app full screen, F and Esc toggle the player and never leave app full screen", async () => {
    shellKind = "electron";
    const onToggleAppFullScreen = vi.fn();
    await renderPlayer({ appFullScreen: true, onToggleAppFullScreen });
    const stage = container.querySelector(".media-viewer") as HTMLElement;

    keyDown("f", { code: "KeyF" });
    expect(stage.classList.contains("is-player-fullscreen")).toBe(true);
    expect(onToggleAppFullScreen).not.toHaveBeenCalled();

    keyDown("Escape");
    expect(stage.classList.contains("is-player-fullscreen")).toBe(false);
    expect(onToggleAppFullScreen).not.toHaveBeenCalled();

    keyDown("f", { code: "KeyF" });
    expect(stage.classList.contains("is-player-fullscreen")).toBe(true);
    keyDown("f", { code: "KeyF" });
    expect(stage.classList.contains("is-player-fullscreen")).toBe(false);
    expect(onToggleAppFullScreen).not.toHaveBeenCalled();
  });

  it("Escape closes the video Stats and Shortcuts overlays first", async () => {
    await renderPlayer();

    keyDown("i", { code: "KeyI" });
    expect(container.querySelector(".uv-stats")?.closest("[data-escape-layer]")).toBeTruthy();
    keyDown("Escape");
    expect(container.querySelector(".uv-stats")).toBeNull();

    keyDown("?", { code: "Slash", shiftKey: true });
    const shortcuts = Array.from(container.querySelectorAll(".ytp-modal")).find((el) =>
      el.textContent?.includes("Keyboard shortcuts"),
    );
    expect(shortcuts?.closest("[data-escape-layer]")).toBeTruthy();
    keyDown("Escape");
    expect(container.textContent).not.toContain("Keyboard shortcuts");
  });
});
