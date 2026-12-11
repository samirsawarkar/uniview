// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MediaViewer from "../../src/viewers/MediaViewer";
import type { Detection, FileSource } from "../../src/core/types";
import type { MediaServices } from "../../src/viewers/media/services";
import { readAudioTags } from "../../src/viewers/media/extras/audio-tags";
import { formatSubtitleDelay, stepSubtitleDelay } from "../../src/viewers/media/extras/subtitle-delay";
import { nextRepeatMode, stepIndex } from "../../src/viewers/media/extras/playlist";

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

const videoDetection: Detection = { kind: "video", ext: "mp4", label: "MP4 video", by: "extension" };
const audioDetection: Detection = { kind: "audio", ext: "mp3", label: "MP3 audio", by: "extension" };

function stubMediaElement(el: HTMLMediaElement, initialDuration = 100) {
  let _paused = true;
  let _currentTime = 0;
  let _volume = 1;
  let _muted = false;
  let _playbackRate = 1;

  Object.defineProperty(el, "paused", { get: () => _paused, configurable: true });
  Object.defineProperty(el, "duration", {
    get: () => initialDuration,
    set: (v) => { initialDuration = v; },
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
    get: () => ({ length: 1, start: () => 0, end: () => _currentTime + 20 }),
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

function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === label);
}

function findButtonContaining(label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(label));
}

function clickButton(node: Element | null | undefined) {
  act(() => {
    (node as HTMLElement | null | undefined)?.click();
  });
}

async function dropFiles(target: Element, files: File[]) {
  await act(async () => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files, types: ["Files"] } });
    target.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("media extras pure helpers", () => {
  it("reads title, artist, album and year from probe stats case-insensitively", () => {
    expect(readAudioTags({ Title: " Blue Monday ", ARTIST: "New Order", album: "Power, Corruption" })).toEqual({
      title: "Blue Monday",
      artist: "New Order",
      album: "Power, Corruption",
    });
    expect(readAudioTags({ "tag:title": "Song", "Album Artist": "Band", Date: "1998" })).toEqual({
      title: "Song",
      artist: "Band",
      year: "1998",
    });
    expect(readAudioTags({ Title: "   " })).toEqual({});
    expect(readAudioTags(undefined)).toEqual({});
  });

  it("steps subtitle delay in 100 ms units and clamps at ten seconds", () => {
    expect(stepSubtitleDelay(0, 0.1)).toBeCloseTo(0.1, 5);
    expect(stepSubtitleDelay(0.2, -0.1)).toBeCloseTo(0.1, 5);
    expect(stepSubtitleDelay(9.95, 0.1)).toBe(10);
    expect(stepSubtitleDelay(-9.95, -0.1)).toBe(-10);
    expect(stepSubtitleDelay(Number.NaN, 0.1)).toBe(0.1);
  });

  it("formats the delay bubble text", () => {
    expect(formatSubtitleDelay(0)).toBe("0 ms");
    expect(formatSubtitleDelay(0.3)).toBe("+300 ms");
    expect(formatSubtitleDelay(-0.1)).toBe("-100 ms");
    expect(formatSubtitleDelay(0.1 + 0.2)).toBe("+300 ms");
  });

  it("walks the playlist with repeat and shuffle rules", () => {
    expect(stepIndex(0, 3, 1, { repeat: "off" })).toBe(1);
    expect(stepIndex(2, 3, 1, { repeat: "off" })).toBeNull();
    expect(stepIndex(2, 3, 1, { repeat: "all" })).toBe(0);
    expect(stepIndex(0, 3, -1, { repeat: "off" })).toBeNull();
    expect(stepIndex(0, 3, -1, { repeat: "all" })).toBe(2);
    expect(stepIndex(-1, 3, 1, { repeat: "off" })).toBe(0);
    expect(stepIndex(-1, 3, -1, { repeat: "off" })).toBe(2);
    expect(stepIndex(0, 0, 1, { repeat: "all" })).toBeNull();
    expect(stepIndex(1, 4, 1, { repeat: "off", shuffle: true, random: () => 0.99 })).toBe(0);
    expect(stepIndex(1, 4, 1, { repeat: "off", shuffle: true, random: () => 0 })).toBe(2);
    expect(stepIndex(0, 1, 1, { repeat: "off", shuffle: true })).toBeNull();
    expect(nextRepeatMode("off")).toBe("one");
    expect(nextRepeatMode("one")).toBe("all");
    expect(nextRepeatMode("all")).toBe("off");
  });
});

describe("MediaViewer media extras", () => {
  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it("shows tag metadata, cover art and the folder playlist for audio files", async () => {
    const first = makeSource("01 - Intro.mp3", 100);
    const second = makeSource("02 - Says.mp3", 200);
    const onOpen = vi.fn();
    const services = makeFakeServices({
      info: async () => ({
        duration: 100,
        chapters: [],
        audioTracks: [],
        stats: { Title: "Intro", Artist: "Nils Frahm", Album: "Spaces" },
        cover: "data:image/png;base64,AAAA",
      }),
      playlist: async () => [first, second],
    });

    await renderPlayer({ source: first, detection: audioDetection, services, onOpen });

    expect(container.textContent).toContain("Intro");
    expect(container.textContent).toContain("Nils Frahm");
    expect(container.textContent).toContain("Spaces");
    const art = container.querySelector(".ytp-audio-art img");
    expect(art?.getAttribute("src")).toBe("data:image/png;base64,AAAA");

    clickButton(container.querySelector('button[aria-label="Playlist"]'));
    const items = Array.from(container.querySelectorAll(".uv-playlist-item"));
    expect(items).toHaveLength(2);
    expect(container.querySelector(".uv-playlist-item.is-current")?.textContent).toContain("01 - Intro.mp3");

    clickButton(items[1]);
    expect(onOpen).toHaveBeenCalledWith([second]);
  });

  it("falls back to the file name and the music note when there are no tags or cover", async () => {
    await renderPlayer({ source: makeSource("untagged.mp3", 90), detection: audioDetection });

    expect(container.querySelector(".ytp-audio-meta")?.textContent).toContain("untagged.mp3");
    expect(container.querySelector(".ytp-audio-art")?.textContent).toContain("♪");
    expect(container.querySelector(".ytp-audio-art img")).toBeNull();
  });

  it("cycles repeat and shuffle from the playlist panel and remembers both", async () => {
    const first = makeSource("a.mp3", 10);
    const services = makeFakeServices({ playlist: async () => [first, makeSource("b.mp3", 10)] });
    await renderPlayer({ source: first, detection: audioDetection, services });

    clickButton(container.querySelector('button[aria-label="Playlist"]'));
    const repeat = container.querySelector(".uv-repeat");
    expect(repeat?.textContent).toContain("off");
    clickButton(repeat);
    expect(container.querySelector(".uv-repeat")?.textContent).toContain("one");
    clickButton(container.querySelector(".uv-repeat"));
    expect(container.querySelector(".uv-repeat")?.textContent).toContain("all");
    expect(localStorage.getItem("uniview.player.repeat")).toBe("all");

    const shuffle = container.querySelector(".uv-shuffle") as HTMLButtonElement;
    expect(shuffle.getAttribute("aria-pressed")).toBe("false");
    clickButton(shuffle);
    expect(shuffle.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("uniview.player.shuffle")).toBe("true");
  });

  it("loads a subtitle file dropped on the picture and renders its cues", async () => {
    await renderPlayer();
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 100);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    const srt = "1\n00:00:05,000 --> 00:00:10,000\nDropped line\n";
    const stage = container.querySelector(".ytp-stage") as HTMLElement;
    await dropFiles(stage, [new File([srt], "movie.srt", { type: "text/plain" })]);

    expect(container.textContent).toContain("Subtitle loaded: movie.srt");
    act(() => {
      video.currentTime = 6;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(container.querySelector(".ytp-captions")?.textContent).toContain("Dropped line");
  });

  it("refuses a subtitle file over 20 MB before reading it", async () => {
    await renderPlayer();
    const stage = container.querySelector(".ytp-stage") as HTMLElement;
    const file = new File(["tiny"], "huge.srt", { type: "text/plain" });
    Object.defineProperty(file, "size", { value: 50 * 1024 * 1024 });
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    file.arrayBuffer = arrayBuffer;

    await dropFiles(stage, [file]);

    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(container.querySelector(".ytp-bubble")?.textContent ?? "").toContain("20 MB");
  });

  it("reselects a dropped subtitle from its parsed cues, not from services", async () => {
    const loadSubtitle = vi.fn(async () => [] as { start: number; end: number; text: string }[]);
    await renderPlayer({ services: makeFakeServices({ loadSubtitle }) });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 100);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    const srt = "1\n00:00:05,000 --> 00:00:10,000\nDropped line\n";
    const stage = container.querySelector(".ytp-stage") as HTMLElement;
    await dropFiles(stage, [new File([srt], "movie.srt", { type: "text/plain" })]);
    act(() => {
      video.currentTime = 6;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(container.querySelector(".ytp-captions")?.textContent).toContain("Dropped line");

    clickButton(container.querySelector('button[aria-label="Settings"]'));
    clickButton(findButtonContaining("Subtitles"));
    clickButton(findButton("Off"));
    expect(container.querySelector(".ytp-captions")).toBeNull();

    clickButton(findButtonContaining("movie.srt"));
    await act(async () => { await Promise.resolve(); });

    expect(loadSubtitle).not.toHaveBeenCalled();
    expect(container.querySelector(".ytp-captions")?.textContent).toContain("Dropped line");
  });

  it("reports a subtitle file that cannot be read instead of opening it as a tab", async () => {
    const onOpen = vi.fn();
    await renderPlayer({ onOpen });
    const stage = container.querySelector(".ytp-stage") as HTMLElement;

    await dropFiles(stage, [new File(["not subtitles at all"], "notes.srt", { type: "text/plain" })]);
    expect(container.querySelector(".ytp-bubble")?.textContent ?? "").toMatch(/subtitle file/i);
    expect(onOpen).not.toHaveBeenCalled();

    await dropFiles(stage, [new File(["x"], "clip.mp4", { type: "video/mp4" })]);
    expect(container.querySelector(".ytp-bubble")?.textContent ?? "").not.toContain("movie");
  });

  it("adjusts subtitle delay with Z and X, shows the bubble and shifts the cue", async () => {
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
      video.currentTime = 5.05;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(container.querySelector(".ytp-captions")).not.toBeNull();

    keyDown("x", { code: "KeyX" });
    expect(container.querySelector(".ytp-bubble")?.textContent).toBe("Subtitle delay: +100 ms");
    expect(container.querySelector(".ytp-captions")).toBeNull();

    keyDown("x", { code: "KeyX" });
    expect(container.querySelector(".ytp-bubble")?.textContent).toBe("Subtitle delay: +200 ms");

    keyDown("z", { code: "KeyZ" });
    expect(container.querySelector(".ytp-bubble")?.textContent).toBe("Subtitle delay: +100 ms");
    keyDown("z", { code: "KeyZ" });
    keyDown("z", { code: "KeyZ" });
    expect(container.querySelector(".ytp-bubble")?.textContent).toBe("Subtitle delay: -100 ms");
    expect(container.querySelector(".ytp-captions")).not.toBeNull();
  });

  it("switches audio tracks through services.stream without losing the position", async () => {
    const streamMock = vi.fn(async (_s, opts: { start: number; audioTrack?: number }) => ({
      url: `uniview-media://track-${opts.audioTrack ?? 0}/${opts.start}`,
      startOffset: opts.start,
      duration: 200,
      mode: "remux" as const,
    }));
    const services = makeFakeServices({
      info: async () => ({
        duration: 200,
        chapters: [],
        audioTracks: [
          { id: 1, label: "English" },
          { id: 2, label: "Hindi" },
        ],
        stats: {},
      }),
      stream: streamMock,
    });

    await renderPlayer({ source: makeSource("tour.mkv", 4096), services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 200);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });
    act(() => {
      video.currentTime = 42;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(container.textContent).toContain("0:42 / 3:20");

    clickButton(container.querySelector('button[aria-label="Settings"]'));
    clickButton(findButtonContaining("Audio track"));
    clickButton(findButton("Hindi"));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(streamMock).toHaveBeenLastCalledWith(expect.anything(), { start: 42, audioTrack: 2 });
    expect(video.getAttribute("src")).toBe("uniview-media://track-2/42");
    expect(container.textContent).toContain("0:42 / 3:20");
    expect(container.textContent).not.toContain("1:24 / 3:20");
  });

  it("keeps playing at the same position after switching audio tracks during playback", async () => {
    const streamMock = vi.fn(async (_s, opts: { start: number; audioTrack?: number }) => ({
      url: `uniview-media://track-${opts.audioTrack ?? 0}/${opts.start}`,
      startOffset: opts.start,
      duration: 200,
      mode: "remux" as const,
    }));
    const services = makeFakeServices({
      info: async () => ({
        duration: 200,
        chapters: [],
        audioTracks: [
          { id: 1, label: "English" },
          { id: 2, label: "Hindi" },
        ],
        stats: {},
      }),
      stream: streamMock,
    });

    await renderPlayer({ source: makeSource("tour.mkv", 4096), services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 200);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });
    act(() => {
      video.currentTime = 42;
      video.dispatchEvent(new Event("timeupdate"));
    });
    await act(async () => { await video.play(); });
    const playSpy = video.play as ReturnType<typeof vi.fn>;
    playSpy.mockClear();

    clickButton(container.querySelector('button[aria-label="Settings"]'));
    clickButton(findButtonContaining("Audio track"));
    clickButton(findButton("Hindi"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // The HTML media load algorithm pauses and rewinds the element when src is replaced.
    act(() => {
      video.pause();
      video.currentTime = 0;
      video.dispatchEvent(new Event("loadedmetadata"));
    });
    await act(async () => { await Promise.resolve(); });

    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(video.paused).toBe(false);
    expect(video.currentTime).toBe(0);
    expect(container.textContent).toContain("0:42 / 3:20");
  });

  it("shows a live stats overlay toggled with i and Ctrl+J", async () => {
    const services = makeFakeServices({
      info: async () => ({
        duration: 120,
        chapters: [],
        audioTracks: [],
        stats: { Format: "matroska,webm", Video: "h264 1920×1080 @ 30 fps" },
      }),
    });
    await renderPlayer({ services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 120);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    keyDown("i", { code: "KeyI" });
    const stats = container.querySelector(".uv-stats") as HTMLElement;
    expect(stats).not.toBeNull();
    expect(stats.textContent).toContain("Playback mode");
    expect(stats.textContent).toContain("direct");
    expect(stats.textContent).toContain("/videos/demo.mp4");
    expect(stats.textContent).toContain("1920×1080");
    expect(stats.textContent).toContain("matroska,webm");
    expect(stats.textContent).toContain("0:00 / 2:00");

    act(() => {
      video.currentTime = 61;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect((container.querySelector(".uv-stats") as HTMLElement).textContent).toContain("1:01 / 2:00");

    keyDown("j", { code: "KeyJ", ctrlKey: true });
    expect(container.querySelector(".uv-stats")).toBeNull();
  });

  it("lists chapters in the settings menu and jumps to one", async () => {
    const services = makeFakeServices({
      info: async () => ({
        duration: 200,
        chapters: [
          { start: 0, end: 60, title: "Opening" },
          { start: 60, end: 200, title: "Main part" },
        ],
        audioTracks: [],
        stats: {},
      }),
    });
    await renderPlayer({ services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 200);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    clickButton(container.querySelector('button[aria-label="Settings"]'));
    clickButton(findButtonContaining("Chapters"));
    const chapter = findButtonContaining("Main part");
    expect(chapter).toBeDefined();
    clickButton(chapter);
    expect(video.currentTime).toBe(60);
  });

  it("replays the same item when repeat is set to one and the media ends", async () => {
    localStorage.setItem("uniview.player.repeat", "one");
    const services = makeFakeServices({ playlist: async (s) => [s, makeSource("next.mp4", 10)] });
    await renderPlayer({ services });
    const video = container.querySelector('[data-testid="video"]') as HTMLVideoElement;
    stubMediaElement(video, 60);
    act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

    act(() => {
      video.currentTime = 59;
      video.dispatchEvent(new Event("timeupdate"));
      video.dispatchEvent(new Event("ended"));
    });
    await act(async () => { await Promise.resolve(); });

    expect(video.currentTime).toBe(0);
    expect(video.play).toHaveBeenCalled();
  });
});
