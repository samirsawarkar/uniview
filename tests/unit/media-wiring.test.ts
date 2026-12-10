// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileSource, ShellBridge } from "../../src/core/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeMemoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

function makeSource(overrides: Partial<FileSource> = {}): FileSource {
  return {
    id: overrides.id ?? "src-1",
    name: overrides.name ?? "movie.mkv",
    size: overrides.size ?? 4096,
    path: overrides.path ?? "C:\\videos\\movie.mkv",
    readAll: async () => new ArrayBuffer(0),
    readRange: async () => new ArrayBuffer(0),
    url: async () => "uniview-file://tok/movie.mkv",
    release: () => {},
    ...overrides,
  };
}

describe("main process media IPC wiring", () => {
  it("keeps uniview-media: in CSP media-src only and permits it in isAllowedRequestUrl", async () => {
    // @ts-expect-error plain ESM module without types
    const mod = await import("../../electron/main.mjs");
    const csp: string = mod.CSP;
    const directives = Object.fromEntries(
      csp.split(";").map((part) => {
        const trimmed = part.trim();
        const space = trimmed.indexOf(" ");
        return space < 0 ? [trimmed, ""] : [trimmed.slice(0, space), trimmed.slice(space + 1)];
      })
    );
    expect(directives["media-src"]).toContain("uniview-media:");
    for (const [dir, val] of Object.entries(directives)) {
      if (dir !== "media-src") {
        expect(val, `${dir} must not contain uniview-media:`).not.toContain("uniview-media:");
      }
    }
    expect(mod.isAllowedRequestUrl("uniview-media://0123456789abcdef0123456789abcdef/")).toBe(true);
    expect(mod.isAllowedRequestUrl("https://example.com/video.mp4")).toBe(false);
    expect(mod.isAllowedRequestUrl("file:///C:/video.mp4")).toBe(false);
  });

  it("defines uniview-media: in index.html CSP media-src only and does not patch index.html at runtime in main.mjs", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const html = fs.readFileSync(path.resolve(__dirname, "../../index.html"), "utf8");
    const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
    expect(cspMatch).not.toBeNull();
    const directives = Object.fromEntries(
      cspMatch![1]!.split(";").map((part) => {
        const trimmed = part.trim();
        const space = trimmed.indexOf(" ");
        return space < 0 ? [trimmed, ""] : [trimmed.slice(0, space), trimmed.slice(space + 1)];
      })
    );
    expect(directives["media-src"]).toContain("uniview-media:");
    for (const [dir, val] of Object.entries(directives)) {
      if (dir !== "media-src") {
        expect(val, `index.html ${dir} must not contain uniview-media:`).not.toContain("uniview-media:");
      }
    }

    const mainSource = fs.readFileSync(path.resolve(__dirname, "../../electron/main.mjs"), "utf8");
    expect(mainSource).not.toMatch(/child_process/);
    expect(mainSource).not.toContain("extractCoverDataUrl");
    expect(mainSource).not.toContain('.replace(\n        "media-src');
    expect(mainSource).not.toContain("media-src 'self' blob: uniview-file:;");

    const registrySource = fs.readFileSync(path.resolve(__dirname, "../../src/viewers/registry.ts"), "utf8");
    expect(registrySource).not.toContain("remux-trigger");
  });

  it("refuses agent-scoped grants across media:info, media:stream, media:subtitles, media:siblings, and media:subtitle-embedded without invoking ffmpeg", async () => {
    // @ts-expect-error plain ESM module without types
    const { GrantStore } = await import("../../electron/lib/core.mjs");
    // @ts-expect-error plain ESM module without types
    const { createMediaControllers } = await import("../../electron/main.mjs");

    const grants = new GrantStore();
    const agentToken = "b".repeat(32);

    const ffmpeg = {
      probe: vi.fn(),
      encoders: vi.fn(),
      planPlayback: vi.fn(),
      stream: vi.fn(),
      extractSubtitle: vi.fn(),
      cover: vi.fn(),
      killAll: vi.fn(),
    };
    const mediaFiles = {
      siblings: vi.fn(async () => [{ path: "C:\\agent\\secret.mkv", name: "secret.mkv", size: 100 }]),
      sidecarSubtitles: vi.fn(async () => [{ path: "C:\\agent\\secret.srt", label: "English", language: "en" }]),
    };

    const ctrl = createMediaControllers({
      grants,
      appAgents: {
        getGrant: (t: string, scope?: string) =>
          t === agentToken && (!scope || scope === "scope-1")
            ? { token: agentToken, canonical: "C:\\agent\\secret.mkv", size: 500, handle: {} }
            : undefined,
      },
      getFfmpeg: () => ffmpeg,
      mediaFiles,
      dialog: { showOpenDialog: vi.fn() },
      BrowserWindow: { fromWebContents: () => ({ id: 1 }) },
      fromApp: () => true,
    });

    const event = { sender: { id: 10 }, senderFrame: { url: "uniview://app/index.html" } };

    expect(await ctrl.handlers["media:info"]!(event, agentToken, "scope-1", { h264: true })).toBeNull();
    expect(await ctrl.handlers["media:info"]!(event, agentToken)).toBeNull();
    expect(await ctrl.handlers["media:stream"]!(event, agentToken, { start: 0, scopeId: "scope-1", caps: { h264: true } })).toBeNull();
    expect(await ctrl.handlers["media:stream"]!(event, agentToken, { start: 0, caps: { h264: true } })).toBeNull();
    expect(await ctrl.handlers["media:subtitles"]!(event, agentToken)).toEqual([]);
    expect(await ctrl.handlers["media:siblings"]!(event, agentToken)).toEqual([]);
    expect(await ctrl.handlers["media:subtitle-embedded"]!(event, agentToken, 0, "scope-1")).toBeNull();

    expect(ffmpeg.probe).not.toHaveBeenCalled();
    expect(ffmpeg.stream).not.toHaveBeenCalled();
    expect(ffmpeg.extractSubtitle).not.toHaveBeenCalled();
    expect(ffmpeg.cover).not.toHaveBeenCalled();
    expect(mediaFiles.siblings).not.toHaveBeenCalled();
    expect(mediaFiles.sidecarSubtitles).not.toHaveBeenCalled();
  });

  it("extracts audio cover art via ffmpeg.cover() in media:info", async () => {
    // @ts-expect-error plain ESM module without types
    const { GrantStore } = await import("../../electron/lib/core.mjs");
    // @ts-expect-error plain ESM module without types
    const { createMediaControllers } = await import("../../electron/main.mjs");

    const grants = new GrantStore();
    const token = grants.grant("C:\\music\\song.flac", 1024);
    const ffmpeg = {
      probe: vi.fn(async () => ({
        duration: 180,
        formatName: "flac",
        video: [],
        audio: [{ index: 0, codec: "flac", channels: 2, default: true }],
        subtitles: [],
        chapters: [],
        tags: { title: "Song" },
        hasCover: true,
      })),
      encoders: vi.fn(async () => []),
      planPlayback: vi.fn(() => ({ mode: "direct", container: "mp4", video: null, audio: "copy" })),
      stream: vi.fn(),
      extractSubtitle: vi.fn(),
      cover: vi.fn(async () => ({ dataUrl: "data:image/jpeg;base64,/9j/4AAQ" })),
      killAll: vi.fn(),
    };

    const ctrl = createMediaControllers({
      grants,
      appAgents: null,
      getFfmpeg: () => ffmpeg,
      mediaFiles: { siblings: vi.fn(), sidecarSubtitles: vi.fn() },
      dialog: { showOpenDialog: vi.fn() },
      BrowserWindow: { fromWebContents: () => ({ id: 1 }) },
      fromApp: () => true,
    });

    const event = { sender: { id: 10 }, senderFrame: { url: "uniview://app/index.html" } };
    const info = await ctrl.handlers["media:info"]!(event, token, undefined, { flac: true });
    expect(ffmpeg.cover).toHaveBeenCalledWith("C:\\music\\song.flac");
    expect(info?.cover).toBe("data:image/jpeg;base64,/9j/4AAQ");
    expect(info?.planMode).toBe("direct");
  });

  it("refuses unknown senders and unknown tokens across all media IPC handlers", async () => {
    // @ts-expect-error plain ESM module without types
    const { GrantStore } = await import("../../electron/lib/core.mjs");
    // @ts-expect-error plain ESM module without types
    const { createMediaControllers } = await import("../../electron/main.mjs");

    const grants = new GrantStore();
    const validToken = grants.grant("C:\\videos\\clip.mkv", 2048);

    const ffmpeg = {
      probe: vi.fn(async () => ({
        duration: 120,
        formatName: "matroska,webm",
        video: [{ index: 0, codec: "h264", width: 1280, height: 720, fps: 24, profile: "High", pixFmt: "yuv420p" }],
        audio: [{ index: 1, codec: "ac3", channels: 6, language: "eng", title: "Surround", default: true }],
        subtitles: [{ index: 2, codec: "subrip", language: "eng", title: "English", forced: false, default: true, bitmap: false }],
        chapters: [],
        tags: {},
        hasCover: false,
      })),
      encoders: vi.fn(async () => []),
      planPlayback: vi.fn(() => ({ mode: "remux", container: "mp4", video: "copy", audio: "aac" })),
      stream: vi.fn(),
      extractSubtitle: vi.fn(async () => ({ vtt: "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHi\n" })),
      killAll: vi.fn(),
    };

    const mediaFiles = {
      siblings: vi.fn(async () => [{ path: "C:\\videos\\clip.mkv", name: "clip.mkv", size: 2048 }]),
      sidecarSubtitles: vi.fn(async () => []),
    };

    const ctrl = createMediaControllers({
      grants,
      appAgents: null,
      getFfmpeg: () => ffmpeg,
      mediaFiles,
      dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
      BrowserWindow: { fromWebContents: () => ({ id: 1 }) },
      fromApp: (e: any) => e?.senderFrame?.url === "uniview://app/index.html",
    });

    const appEvent = { sender: { id: 10 }, senderFrame: { url: "uniview://app/index.html" } };
    const evilEvent = { sender: { id: 99 }, senderFrame: { url: "https://evil.example/" } };

    for (const ch of ["media:info", "media:siblings", "media:subtitles", "media:subtitle-embedded", "media:stream", "media:pick-subtitle"]) {
      await expect(Promise.resolve().then(() => ctrl.handlers[ch]!(evilEvent, validToken, 0))).rejects.toThrow(/unknown sender/i);
    }

    const unknownToken = "f".repeat(32);
    for (const [ch, args] of [
      ["media:info", [unknownToken]],
      ["media:siblings", [unknownToken]],
      ["media:subtitles", [unknownToken]],
      ["media:subtitle-embedded", [unknownToken, 2]],
      ["media:stream", [unknownToken, { start: 0, caps: { h264: true, aac: true, mp4: true } }]],
    ] as const) {
      await expect(ctrl.handlers[ch]!(appEvent, ...args)).rejects.toThrow(/unknown token/i);
    }
  });

  it("mints grants only for listed siblings, excludes agent sources, and grants sidecar subtitles", async () => {
    // @ts-expect-error plain ESM module without types
    const { GrantStore } = await import("../../electron/lib/core.mjs");
    // @ts-expect-error plain ESM module without types
    const { createMediaControllers } = await import("../../electron/main.mjs");

    const grants = new GrantStore();
    const token = grants.grant("C:\\videos\\ep1.mp4", 1000);
    const agentToken = "a".repeat(32);

    const mediaFiles = {
      siblings: vi.fn(async () => [
        { path: "C:\\videos\\ep1.mp4", name: "ep1.mp4", size: 1000 },
        { path: "C:\\videos\\ep2.mp4", name: "ep2.mp4", size: 1500 },
      ]),
      sidecarSubtitles: vi.fn(async () => [
        { path: "C:\\videos\\ep1.en.srt", label: "English", language: "en", forced: false },
      ]),
    };

    const ffmpeg = {
      probe: vi.fn(async () => ({
        duration: 60,
        formatName: "mov,mp4,m4a,3gp,3g2,mj2",
        video: [{ index: 0, codec: "h264", width: 1280, height: 720, fps: 30, profile: "High", pixFmt: "yuv420p" }],
        audio: [{ index: 1, codec: "aac", channels: 2, default: true }],
        subtitles: [
          { index: 2, codec: "subrip", language: "eng", title: "Embedded EN", forced: false, default: false, bitmap: false },
          { index: 3, codec: "hdmv_pgs_subtitle", language: "eng", title: "PGS", forced: false, default: false, bitmap: true },
        ],
        chapters: [{ start: 0, end: 30, title: "Part 1" }],
        tags: { title: "Episode 1" },
        hasCover: false,
      })),
      encoders: vi.fn(async () => []),
      planPlayback: vi.fn(() => ({ mode: "direct", container: "mp4", video: "copy", audio: "copy" })),
      stream: vi.fn(),
      extractSubtitle: vi.fn(async () => ({ vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nLine\n" })),
      killAll: vi.fn(),
    };

    const ctrl = createMediaControllers({
      grants,
      appAgents: {
        getGrant: (t: string) => (t === agentToken ? { token: agentToken, canonical: "C:\\agent\\secret.mp4", size: 500, handle: {} } : undefined),
      },
      getFfmpeg: () => ffmpeg,
      mediaFiles,
      statFile: async (p: string) => {
        if (p === "C:\\videos\\ep1.en.srt") return { isFile: () => true, size: 128 };
        throw new Error("ENOENT");
      },
      dialog: { showOpenDialog: vi.fn() },
      BrowserWindow: { fromWebContents: () => ({ id: 1 }) },
      fromApp: () => true,
    });

    const event = { sender: { id: 10 }, senderFrame: { url: "uniview://app/index.html" } };

    const sibs = await ctrl.handlers["media:siblings"]!(event, token);
    expect(sibs).toHaveLength(2);
    expect(sibs[0]).toMatchObject({ token, name: "ep1.mp4", path: "C:\\videos\\ep1.mp4", size: 1000 });
    expect(sibs[1].token).toMatch(/^[0-9a-f]{32}$/);
    expect(grants.get(sibs[1].token)).toMatchObject({ path: "C:\\videos\\ep2.mp4", size: 1500 });

    // Agent-scoped sources get no siblings
    expect(await ctrl.handlers["media:siblings"]!(event, agentToken)).toEqual([]);

    // Subtitles: sidecar granted in GrantStore + text embedded only (bitmap excluded)
    const subs = await ctrl.handlers["media:subtitles"]!(event, token);
    expect(subs).toHaveLength(2);
    expect(subs[0]).toMatchObject({ label: "English", language: "en", kind: "sidecar", name: "ep1.en.srt", size: 128 });
    expect(grants.get(subs[0].token)).toMatchObject({ path: "C:\\videos\\ep1.en.srt", size: 128 });
    expect(subs[1]).toMatchObject({ id: "embedded:2", label: "Embedded EN", language: "eng", kind: "embedded" });

    // Embedded subtitle extraction
    const vtt = await ctrl.handlers["media:subtitle-embedded"]!(event, token, 2);
    expect(vtt).toContain("WEBVTT");
  });

  it("registers 128-bit streamIds, serves stdout without range support, and revokes on replacement, window close, and quit", async () => {
    const { PassThrough } = await import("node:stream");
    // @ts-expect-error plain ESM module without types
    const { GrantStore } = await import("../../electron/lib/core.mjs");
    // @ts-expect-error plain ESM module without types
    const { createMediaControllers } = await import("../../electron/main.mjs");

    const grants = new GrantStore();
    const token = grants.grant("C:\\videos\\movie.mkv", 5000);
    const kills: ReturnType<typeof vi.fn>[] = [];

    const ffmpeg = {
      probe: vi.fn(async () => ({
        duration: 90,
        formatName: "matroska,webm",
        video: [{ index: 0, codec: "h264", width: 1920, height: 1080, fps: 24, profile: "High", pixFmt: "yuv420p" }],
        audio: [{ index: 1, codec: "ac3", channels: 6, default: true }],
        subtitles: [],
        chapters: [],
        tags: {},
        hasCover: false,
      })),
      encoders: vi.fn(async () => ["libopenh264"]),
      planPlayback: vi.fn(() => ({ mode: "remux", container: "mp4", video: "copy", audio: "aac" })),
      stream: vi.fn(() => {
        const s = new PassThrough();
        s.end(Buffer.from("ftypmp42"));
        const kill = vi.fn(() => { s.destroy(); });
        kills.push(kill);
        return { stream: s, contentType: "video/mp4", kill };
      }),
      extractSubtitle: vi.fn(),
      killAll: vi.fn(),
    };

    let currentFfmpeg: typeof ffmpeg | null = ffmpeg;
    const ctrl = createMediaControllers({
      grants,
      appAgents: null,
      getFfmpeg: () => currentFfmpeg,
      mediaFiles: { siblings: vi.fn(), sidecarSubtitles: vi.fn() },
      dialog: { showOpenDialog: vi.fn() },
      BrowserWindow: { fromWebContents: (wc: any) => ({ id: wc.winId }) },
      fromApp: () => true,
    });

    const win1Event = { sender: { id: 1, winId: 1 }, senderFrame: { url: "uniview://app/index.html" } };
    const s1 = await ctrl.handlers["media:stream"]!(win1Event, token, { start: 10, audioIndex: 1, caps: { h264: true, aac: true, mp4: true } });
    expect(s1).toMatchObject({
      startOffset: 10,
      duration: 90,
      mode: "remux",
    });
    expect(s1.url).toMatch(/^uniview-media:\/\/[0-9a-f]{32}\/[0-9a-f]{32}\/$/);

    // Protocol serves stream with Content-Type and ignores Range
    const res1 = await ctrl.handleMediaProtocol(new Request(s1.url, { headers: { Range: "bytes=0-3" } }));
    expect(res1.status).toBe(200);
    expect(res1.headers.get("Content-Type")).toBe("video/mp4");
    expect(res1.headers.get("Accept-Ranges")).toBeNull();
    expect(Buffer.from(await res1.arrayBuffer()).toString()).toBe("ftypmp42");

    // Starting a new stream for the same token revokes the old streamId and kills its ffmpeg handle
    const s2 = await ctrl.handlers["media:stream"]!(win1Event, token, { start: 30, caps: { h264: true, aac: true, mp4: true } });
    expect(s2.url).not.toBe(s1.url);
    expect(kills[0]).toHaveBeenCalledTimes(1);
    const revokedRes = await ctrl.handleMediaProtocol(new Request(s1.url));
    expect(revokedRes.status).toBe(403);

    // Closing the window revokes all streamIds for that window
    const res2 = await ctrl.handleMediaProtocol(new Request(s2.url));
    expect(res2.status).toBe(200);
    ctrl.revokeWindowStreams(1);
    expect(kills[1]).toHaveBeenCalledTimes(1);
    expect((await ctrl.handleMediaProtocol(new Request(s2.url))).status).toBe(403);

    // Missing ffmpeg returns null
    currentFfmpeg = null;
    expect(await ctrl.handlers["media:stream"]!(win1Event, token, { start: 0, caps: {} })).toBeNull();

    // Quit kills all
    currentFfmpeg = ffmpeg;
    ctrl.killAll();
    expect(ffmpeg.killAll).toHaveBeenCalled();
  });

  it("binds streams to the creating webContents secret and revokes streams for the same token across windows", async () => {
    const { PassThrough } = await import("node:stream");
    // @ts-expect-error plain ESM module without types
    const { GrantStore } = await import("../../electron/lib/core.mjs");
    // @ts-expect-error plain ESM module without types
    const { createMediaControllers } = await import("../../electron/main.mjs");

    const grants = new GrantStore();
    const tokenA = grants.grant("C:\\videos\\a.mkv", 5000);
    const tokenB = grants.grant("C:\\videos\\b.mkv", 6000);
    const kills: ReturnType<typeof vi.fn>[] = [];

    const ffmpeg = {
      probe: vi.fn(async () => ({
        duration: 60,
        formatName: "matroska,webm",
        video: [{ index: 0, codec: "h264", width: 1280, height: 720, fps: 24, profile: "High", pixFmt: "yuv420p" }],
        audio: [{ index: 1, codec: "aac", channels: 2, default: true }],
        subtitles: [],
        chapters: [],
        tags: {},
        hasCover: false,
      })),
      encoders: vi.fn(async () => []),
      planPlayback: vi.fn(() => ({ mode: "remux", container: "mp4", video: "copy", audio: "aac" })),
      stream: vi.fn(() => {
        const s = new PassThrough();
        s.end(Buffer.from("ftypmp42"));
        const kill = vi.fn(() => { s.destroy(); });
        kills.push(kill);
        return { stream: s, contentType: "video/mp4", kill };
      }),
      extractSubtitle: vi.fn(),
      killAll: vi.fn(),
    };

    const ctrl = createMediaControllers({
      grants,
      appAgents: null,
      getFfmpeg: () => ffmpeg,
      mediaFiles: { siblings: vi.fn(), sidecarSubtitles: vi.fn() },
      dialog: { showOpenDialog: vi.fn() },
      BrowserWindow: { fromWebContents: (wc: any) => ({ id: wc.winId }) },
      fromApp: () => true,
    });

    const win1Event = { sender: { id: 101, winId: 1 }, senderFrame: { url: "uniview://app/index.html" } };
    const win2Event = { sender: { id: 202, winId: 2 }, senderFrame: { url: "uniview://app/index.html" } };

    // Window 1 creates stream for tokenA, Window 2 creates stream for tokenB
    const sA1 = await ctrl.handlers["media:stream"]!(win1Event, tokenA, { start: 0, caps: { h264: true, aac: true, mp4: true } });
    const sB2 = await ctrl.handlers["media:stream"]!(win2Event, tokenB, { start: 0, caps: { h264: true, aac: true, mp4: true } });
    const parsedA1 = new URL(sA1.url);
    const parsedB2 = new URL(sB2.url);
    const win2Secret = parsedB2.pathname.replace(/^\/+|\/+$/g, "");
    expect(win2Secret).toMatch(/^[0-9a-f]{32}$/);

    // Another window's secret or missing secret cannot access win1's stream
    expect((await ctrl.handleMediaProtocol(new Request(`uniview-media://${parsedA1.hostname}/`))).status).toBe(403);
    expect((await ctrl.handleMediaProtocol(new Request(`uniview-media://${parsedA1.hostname}/${win2Secret}/`))).status).toBe(403);
    expect((await ctrl.handleMediaProtocol(new Request(sA1.url))).status).toBe(200);

    // Replacing a stream for tokenA from window 2 revokes window 1's stream for tokenA
    const sA2 = await ctrl.handlers["media:stream"]!(win2Event, tokenA, { start: 5, caps: { h264: true, aac: true, mp4: true } });
    expect(kills[0]).toHaveBeenCalledTimes(1);
    expect((await ctrl.handleMediaProtocol(new Request(sA1.url))).status).toBe(403);
    expect((await ctrl.handleMediaProtocol(new Request(sA2.url))).status).toBe(200);
    // Unrelated stream in window 2 for tokenB remains intact
    expect((await ctrl.handleMediaProtocol(new Request(sB2.url))).status).toBe(200);
  });

  it("picks subtitle files <= 20 MB and rejects oversized ones", async () => {
    // @ts-expect-error plain ESM module without types
    const { GrantStore } = await import("../../electron/lib/core.mjs");
    // @ts-expect-error plain ESM module without types
    const { createMediaControllers } = await import("../../electron/main.mjs");

    let chosenPath = "C:\\subs\\movie.srt";
    let chosenBytes = Buffer.from("1\n00:00:00,000 --> 00:00:01,000\nHello\n");
    let chosenSize = chosenBytes.length;

    const ctrl = createMediaControllers({
      grants: new GrantStore(),
      appAgents: null,
      getFfmpeg: () => null,
      mediaFiles: { siblings: vi.fn(), sidecarSubtitles: vi.fn() },
      statFile: async () => ({ isFile: () => true, size: chosenSize }),
      readFileBytes: async () => chosenBytes,
      dialog: {
        showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: [chosenPath] })),
      },
      BrowserWindow: { fromWebContents: () => ({ id: 1 }) },
      fromApp: () => true,
    });

    const event = { sender: { id: 1 }, senderFrame: { url: "uniview://app/index.html" } };
    const picked = await ctrl.handlers["media:pick-subtitle"]!(event);
    expect(picked).toEqual({ label: "movie.srt", text: chosenBytes.toString("utf8") });

    chosenSize = 20 * 1024 * 1024 + 1;
    await expect(ctrl.handlers["media:pick-subtitle"]!(event)).rejects.toThrow(/20 MB/i);
  });
});

describe("desktop-services MediaServices adapter", () => {
  it("maps ShellBridge.media + parseSubtitles + createResumeStore and wires reveal", async () => {
    const { createMediaServices, detectPlaybackCaps } = await import("../../src/viewers/media/desktop-services");

    const source = makeSource({ id: "s1", name: "movie.mkv", path: "C:\\videos\\movie.mkv", size: 5000 });
    const nextSource = makeSource({ id: "s2", name: "movie2.mkv", path: "C:\\videos\\movie2.mkv", size: 6000 });
    const srtBytes = new TextEncoder().encode("1\n00:00:01,000 --> 00:00:03,000\nSidecar cue\n").buffer;
    const revealInFolder = vi.fn();

    const bridge: ShellBridge = {
      kind: "electron",
      pickFiles: async () => [],
      onExternalOpen: () => () => {},
      revealInFolder,
      media: {
        info: vi.fn(async () => ({
          duration: 120,
          chapters: [{ start: 0, end: 60, title: "Intro" }],
          audioTracks: [{ id: 1, label: "English · AC3" }],
          stats: { Video: "h264 1920x1080" },
          planMode: "remux" as const,
        })),
        siblings: vi.fn(async () => [source, nextSource]),
        subtitles: vi.fn(async () => [
          { id: "sidecar:tok1", label: "English", language: "en", kind: "sidecar" as const, token: "tok1", name: "movie.en.srt", size: srtBytes.byteLength },
          { id: "embedded:2", label: "Embedded", language: "en", kind: "embedded" as const },
        ]),
        loadSubtitleBytes: vi.fn(async () => srtBytes),
        loadEmbeddedSubtitle: vi.fn(async () => "WEBVTT\n\n00:00:02.000 --> 00:00:04.000\nEmbedded cue\n"),
        pickSubtitle: vi.fn(async () => ({
          label: "picked.vtt",
          text: "WEBVTT\n\n00:00:05.000 --> 00:00:07.000\nPicked cue\n",
        })),
        stream: vi.fn(async () => ({ url: "uniview-media://abc/", startOffset: 15, duration: 120, mode: "remux" as const })),
      },
    };

    const storage = makeMemoryStorage();
    const isTypeSupported = (m: string) => m.includes("avc1") || m.includes("mp4a");
    const services = createMediaServices(bridge, { storage, isTypeSupported });

    const info = await services.info(source);
    expect(info).toEqual({
      duration: 120,
      chapters: [{ start: 0, end: 60, title: "Intro" }],
      audioTracks: [{ id: 1, label: "English · AC3" }],
      stats: { Video: "h264 1920x1080" },
      cover: undefined,
      planMode: "remux",
    });

    const tracks = await services.subtitles(source);
    expect(tracks).toEqual([
      { id: "sidecar:tok1", label: "English", language: "en", kind: "sidecar" },
      { id: "embedded:2", label: "Embedded", language: "en", kind: "embedded" },
    ]);

    expect(await services.loadSubtitle(source, "sidecar:tok1")).toEqual([
      { start: 1, end: 3, text: "Sidecar cue" },
    ]);
    expect(await services.loadSubtitle(source, "embedded:2")).toEqual([
      { start: 2, end: 4, text: "Embedded cue" },
    ]);
    expect(await services.pickSubtitle()).toEqual({
      label: "picked.vtt",
      cues: [{ start: 5, end: 7, text: "Picked cue" }],
    });

    expect(await services.playlist(source)).toEqual([source, nextSource]);

    const stream = await services.stream!(source, { start: 15, audioTrack: 1 });
    expect(stream).toEqual({ url: "uniview-media://abc/", startOffset: 15, duration: 120, mode: "remux" });
    expect(bridge.media!.stream).toHaveBeenCalledWith(source, {
      start: 15,
      audioIndex: 1,
      caps: expect.objectContaining({ h264: true, aac: true, mp4: true }),
    });

    services.resume.set("k1", 25, 120);
    expect(services.resume.get("k1")).toBe(25);
    services.reveal?.(source);
    expect(revealInFolder).toHaveBeenCalledWith(source);

    expect(detectPlaybackCaps(isTypeSupported).h264).toBe(true);
    expect(detectPlaybackCaps(isTypeSupported).hevc).toBe(false);
  });

  it("falls back to noServices + resume store on web/phone", async () => {
    const { createMediaServices } = await import("../../src/viewers/media/desktop-services");
    const webBridge: ShellBridge = {
      kind: "web",
      pickFiles: async () => [],
      onExternalOpen: () => () => {},
    };
    const storage = makeMemoryStorage();
    const services = createMediaServices(webBridge, { storage });
    const src = makeSource();
    expect(await services.info(src)).toBeNull();
    expect(await services.subtitles(src)).toEqual([]);
    expect(await services.playlist(src)).toEqual([src]);
    expect(services.stream).toBeUndefined();
    services.resume.set("k2", 30, 120);
    expect(services.resume.get("k2")).toBe(30);
  });
});

describe("App playlist opens in same tab", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("replaces source in the same tab when a media viewer calls onOpen", async () => {
    let externalCb: ((files: FileSource[]) => void) | null = null;
    vi.doMock("../../src/shells", () => ({
      getBridge: () => ({
        kind: "electron",
        pickFiles: async () => [],
        onExternalOpen: (cb: (files: FileSource[]) => void) => {
          externalCb = cb;
          return () => {};
        },
      }),
    }));
    vi.doMock("../../src/ui/TabView", () => ({
      TabView: ({ source, onDetected, onOpen }: any) =>
        createElement(
          "div",
          { "data-testid": "mock-tabview", "data-source-name": source.name },
          createElement("button", {
            type: "button",
            "data-testid": "detect-video",
            onClick: () => onDetected({ kind: "video", label: "MP4 video", ext: "mp4", by: "extension" }),
          }),
          createElement("button", {
            type: "button",
            "data-testid": "next-clip",
            onClick: () => onOpen([makeSource({ id: "clip-2", name: "clip2.mp4", path: "C:\\videos\\clip2.mp4" })]),
          })
        ),
    }));

    const { App } = await import("../../src/ui/App");
    await act(async () => {
      root.render(createElement(App));
    });

    await act(async () => {
      externalCb?.([makeSource({ id: "clip-1", name: "clip1.mp4", path: "C:\\videos\\clip1.mp4" })]);
    });

    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(container.querySelector('[role="tab"]')?.textContent).toContain("clip1.mp4");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="detect-video"]')?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="next-clip"]')?.click();
    });

    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(container.querySelector('[role="tab"]')?.textContent).toContain("clip2.mp4");
  });
});
