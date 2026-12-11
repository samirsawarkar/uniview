// UniView desktop shell. Serves the shared web UI from uniview://app/ and granted files from uniview-file://.
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, protocol, session, shell, nativeImage } from "electron";
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import os from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { setupRemote, thumbnailPng } from "./lib/remote-main.mjs";
import { installShutdownDismiss } from "./lib/review-ipc.mjs";
import { createAppAgents, detectEarlyArgv, runEarlyCli, runEarlyMcp, buildEarlyLaunchOptions } from "./lib/app-agents.mjs";
import { buildMcpErrorMessage } from "./lib/mcp-runner.mjs";
import { GrantStore, checkReadArgs, contentType, filesFromArgv, isAllowedUrl, isAppFrame, parseRange, safeJoin } from "./lib/core.mjs";
import { attachFullScreenRestore, createSetFullScreenHandler, isNewWindowShortcut, shouldStopAppAgentsOnRenderProcessGone, windowSessionArgs } from "./lib/window-lifecycle.mjs";
import { createAgentConnect } from "./lib/agent-connect.mjs";
import { createFfmpegMedia } from "./lib/ffmpeg-media.mjs";
import { createMediaFiles } from "./lib/media-files.mjs";
import { createSessionStore } from "./lib/session-store.mjs";


const here = dirname(fileURLToPath(import.meta.url));
const DIST = join(here, "..", "dist");
const MAX_READ = 512 * 1024 * 1024;
const MAX_SUBTITLE_BYTES = 20 * 1024 * 1024;
const PER_FILE_ICON_EXTS = new Set([
  ".exe", ".lnk", ".ico", ".url", ".cur", ".ani", ".scr", ".cpl", ".msc", ".appref-ms", ".dll",
]);
const ICON_SIZES = new Set(["small", "normal", "large"]);
export const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: uniview-file:; " +
  "font-src 'self' data: blob:; media-src 'self' blob: uniview-file: uniview-media:; connect-src 'self' blob: data: uniview-file:; worker-src 'self' blob:; " +
  "frame-src 'self' blob:; child-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'";

export function isAllowedRequestUrl(url) {
  return isAllowedUrl(url) || /^uniview-media:/i.test(url);
}

const grants = new GrantStore();
const pending = [];
let win = null;
const readyWindows = new Set();
let appAgents = null;
let mediaCtrl = null;
let fileIconHandler = null;
let fileOpen = null;

if (!process.env.VITEST) {
  protocol.registerSchemesAsPrivileged([
    { scheme: "uniview", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true, allowServiceWorkers: true } },
    { scheme: "uniview-file", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
    { scheme: "uniview-media", privileges: { standard: true, secure: true, stream: true } },
  ]);

  // Separate profiles (and so separate single-instance locks) for tests that run a host and a client side by side.
  if (!app.isPackaged && process.env.UNIVIEW_USER_DATA) app.setPath("userData", process.env.UNIVIEW_USER_DATA);

  // 8. Early CLI and MCP detection: runs before single-instance lock without creating a window.
  const early = detectEarlyArgv(process.argv, app.isPackaged);
  if (early.isMcp) {
    process.stderr.write(buildMcpErrorMessage());
    app.exit(2);
  } else if (early.isCli) {
    const code = await runEarlyCli({
      argv: early.cliArgv,
      ...buildEarlyLaunchOptions({ app, process }),
    });
    app.exit(typeof code === "number" ? code : 0);
  } else {
    appAgents = createAppAgents({
      app,
      dialog,
      ipcMain,
      fromApp,
      getWindow: () => win,
      getWindows: () => BrowserWindow.getAllWindows(),
      userDataDir: app.getPath("userData"),
      userGrants: grants,
    });

    const startRes = await appAgents.start();
    if (!startRes.ok) {
      app.quit();
    } else {
      app.on("second-instance", (_e, argv) => {
        void openPaths(filesFromArgv(argv, app.isPackaged));
        if (win) {
          if (win.isMinimized()) win.restore();
          win.focus();
        }
      });
      // macOS delivers Finder opens as events, possibly before the app is ready.
      app.on("open-file", (e, path) => {
        e.preventDefault();
        void openPaths([path]);
      });
      app.on("before-quit", () => {
        mediaCtrl?.killAll();
      });
      app.whenReady().then(start, (err) => {
        dialog.showErrorBox("UniView could not start", String(err?.stack ?? err));
        app.quit();
      });
    }
  }
}

/**
 * Opening files the person chose. The session record is added to only by main: dialog results, argv/open-with,
 * the drop paths the preload resolves from real File handles, and restore ids from main's own record.
 * No channel takes a renderer-named path: a path a File handle did not come from is never granted.
 */
export function createFileOpenHandlers({
  grants: store,
  sessions,
  isAgentPath = async () => false,
  dialog: dlg,
  BrowserWindow: BW,
  statFile = stat,
  fromApp: checkApp = fromApp,
}) {
  const windowIdOf = (event) => BW?.fromWebContents?.(event.sender)?.id ?? event.sender?.id ?? 0;
  const isUncPath = (path) => /^[\\/]{2}[^\\/]/.test(path);
  async function grantFile(path, recordable = false) {
    const s = await statFile(path);
    if (!s.isFile()) throw new Error(`${path} is not a file`);
    return { token: store.grant(path, s.size, { recordable }), name: basename(path), path, size: s.size };
  }
  async function userOpened(path, windowId, { allowUnc = true } = {}) {
    if (typeof path !== "string" || !path || path.length > 32767) throw new Error("Invalid path");
    if (!allowUnc && isUncPath(path)) {
      throw new Error("Network paths can only be opened with Open or from the command line");
    }
    // Provenance first: a file an agent holds is never markable, whatever token it later gets.
    const agent = await isAgentPath(path);
    const file = await grantFile(path, !agent);
    if (sessions && !agent) {
      try {
        file.restoreId = await sessions.record(path, { windowId, userOpened: true });
      } catch {}
    }
    return file;
  }
  const openById = guard(async (event, id) => {
    const windowId = windowIdOf(event);
    const path = sessions ? await sessions.resolve(id, windowId) : undefined;
    if (!path) throw new Error("Not part of a saved session");
    return { ...(await grantFile(path, true)), restoreId: id };
  }, checkApp);
  return {
    userOpened,
    handlers: {
      "uniview:pick": guard(async (event) => {
        const parent = BW.fromWebContents(event.sender);
        const res = await dlg.showOpenDialog(parent, { properties: ["openFile", "multiSelections"], title: "Open files" });
        if (res.canceled) return [];
        return Promise.all(res.filePaths.map((path) => userOpened(path, windowIdOf(event))));
      }, checkApp),
      // The preload turns real OS File handles into paths with webUtils.getPathForFile before calling this.
      // A JS-built File has no path there, and a network path is outside the offline guarantee.
      "uniview:drop": guard(async (event, paths) => {
        if (!Array.isArray(paths) || !paths.length || paths.length > 100) throw new Error("Invalid paths");
        return Promise.all(
          paths.map((path) => {
            if (typeof path !== "string" || !path || path.length > 32767) throw new Error("Invalid path");
            return userOpened(path, windowIdOf(event), { allowUnc: false });
          })
        );
      }, checkApp),
      "uniview:open-recent": openById,
      "uniview:session-restore": openById,
      // A sibling is only promoted when the renderer opens it as a tab and main confirms it came from the
      // sibling list of a file the user opened; listing siblings alone never records anything.
      "uniview:open-token": guard(async (event, token) => {
        const entry = store.get(token);
        const anchor = entry?.siblingOf ? store.get(entry.siblingOf) : undefined;
        if (!sessions || !entry || entry.handle || !anchor || anchor.handle || !anchor.recordable) {
          throw new Error("Not a file the user opened");
        }
        if (await isAgentPath(entry.path)) throw new Error("Not a file the user opened");
        entry.recordable = true;
        entry.siblingOf = undefined;
        return {
          token: entry.token,
          name: basename(entry.path),
          path: entry.path,
          size: entry.size,
          restoreId: await sessions.record(entry.path, { windowId: windowIdOf(event), userOpened: true }),
        };
      }, checkApp),
      // Stat-only existence pass for the saved tabs: no grants, no reads.
      "uniview:session-missing": guard(async (_e, ids) => {
        if (!Array.isArray(ids)) return [];
        const missing = [];
        for (const id of ids.slice(0, 50)) {
          const path = sessions ? await sessions.resolve(id) : undefined;
          if (path) {
            try {
              if ((await stat(path)).isFile()) continue;
            } catch {}
          }
          missing.push(id);
        }
        return missing;
      }, checkApp),
    },
  };
}

async function openPaths(paths) {
  const files = [];
  for (const p of paths) {
    try {
      files.push(await ensureFileOpen().userOpened(p));
    } catch (err) {
      console.warn("Cannot open", p, err?.message);
    }
  }
  if (!files.length) return;
  if (win && readyWindows.has(win)) win.webContents.send("open-files", files);
  else pending.push(...files);
}

async function serveApp(request) {
  const url = new URL(request.url);
  const indexPath = join(DIST, "index.html");
  const file = url.pathname === "/" ? indexPath : safeJoin(DIST, url.pathname);
  if (!file) return new Response("Not found", { status: 404 });
  try {
    const s = await stat(file);
    if (!s.isFile()) return new Response("Not found", { status: 404 });
    return new Response(Readable.toWeb(createReadStream(file)), {
      status: 200,
      headers: {
        "Content-Type": contentType(file),
        "Content-Length": String(s.size),
        "Content-Security-Policy": CSP,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}

async function serveFile(request) {
  const url = new URL(request.url);
  const token = url.hostname;
  const scope = url.searchParams.get("scope");
  if (scope) {
    const agentEntry = appAgents?.getGrant(token, scope);
    if (agentEntry && agentEntry.handle) {
      return appAgents.serveAgentFile(agentEntry, request);
    }
    return new Response("Forbidden", { status: 403 });
  }
  const entry = grants.get(token);
  if (!entry || entry.handle) return new Response("Forbidden", { status: 403 });
  let size;
  try {
    size = (await stat(entry.path)).size;
  } catch {
    return new Response("Gone", { status: 410 });
  }
  const range = parseRange(request.headers.get("range"), size);
  const type = contentType(entry.path);
  if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  const body = size === 0 ? null : Readable.toWeb(createReadStream(entry.path, { start, end }));
  const headers = { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": String(size === 0 ? 0 : end - start + 1), "Cache-Control": "no-store" };
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  return new Response(body, { status: range ? 206 : 200, headers });
}

function lockDown(ses) {
  // Offline guarantee: nothing but the app's own schemes can load, so no document can phone home.
  ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !isAllowedRequestUrl(details.url) }));
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setSpellCheckerEnabled?.(false);
}

/** IPC is accepted only from the app's own top-level page, never from a subframe or other origin. */
function fromApp(event) {
  return isAppFrame(event.senderFrame);
}

function guard(handler, checkApp = fromApp) {
  return (event, ...args) => {
    if (!checkApp(event)) throw new Error("Request refused: unknown sender");
    return handler(event, ...args);
  };
}

let cachedFfmpeg = null;
let cachedFfmpegKey = "";
function resolveFfmpegBins() {
  const dir = app.isPackaged
    ? join(process.resourcesPath, "ffmpeg")
    : join(here, "..", "vendor", "ffmpeg", "win-x64");
  const ext = process.platform === "win32" ? ".exe" : "";
  const ffmpegPath = join(dir, `ffmpeg${ext}`);
  const ffprobePath = join(dir, `ffprobe${ext}`);
  if (!existsSync(ffmpegPath) || !existsSync(ffprobePath)) return null;
  return { ffmpegPath, ffprobePath };
}

function getFfmpeg() {
  const bins = resolveFfmpegBins();
  if (!bins) return null;
  const key = `${bins.ffmpegPath}|${bins.ffprobePath}`;
  if (!cachedFfmpeg || cachedFfmpegKey !== key) {
    cachedFfmpeg = createFfmpegMedia(bins);
    cachedFfmpegKey = key;
  }
  return cachedFfmpeg;
}

function decodeSubtitleText(buf) {
  const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(view.subarray(3));
  }
  if (view[0] === 0xff && view[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(view.subarray(2));
  }
  if (view[0] === 0xfe && view[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(view.subarray(2));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(view);
  } catch {
    return new TextDecoder("windows-1252").decode(view);
  }
}

function formatAudioLabel(a, index) {
  const parts = [a.title, a.language, a.codec ? a.codec.toUpperCase() : "", a.channels ? `${a.channels}ch` : ""].filter(Boolean);
  return parts.join(" · ") || `Track ${index + 1}`;
}

function formatSubtitleLabel(s, index) {
  const base = s.title || s.language || `Track ${index + 1}`;
  return s.forced && !/forced/i.test(base) ? `${base} (forced)` : base;
}

function sanitizeCaps(raw) {
  if (!raw || typeof raw !== "object") return {};
  return {
    h264: Boolean(raw.h264),
    hevc: Boolean(raw.hevc),
    vp9: Boolean(raw.vp9),
    av1: Boolean(raw.av1),
    vp8: Boolean(raw.vp8),
    aac: Boolean(raw.aac),
    opus: Boolean(raw.opus),
    mp3: Boolean(raw.mp3),
    flac: Boolean(raw.flac),
    vorbis: raw.vorbis === undefined ? undefined : Boolean(raw.vorbis),
    mp4: raw.mp4 !== false,
    webm: raw.webm !== false,
  };
}

export function createMediaControllers({
  grants,
  appAgents,
  getFfmpeg: resolveFfmpeg,
  mediaFiles = createMediaFiles(),
  dialog,
  BrowserWindow,
  fromApp: checkApp = fromApp,
  statFile = stat,
  readFileBytes = readFile,
}) {
  const streams = new Map();
  const windowSecrets = new Map();

  function resolveGranted(token, scopeId) {
    if (typeof token !== "string" || !token) return null;
    if (scopeId) {
      const agentEntry = appAgents?.getGrant?.(token, String(scopeId));
      return agentEntry && agentEntry.handle ? { isAgent: true } : null;
    }
    const entry = grants.get(token);
    if (entry) return entry.handle ? { isAgent: true } : { path: entry.path, isAgent: false };
    const agentEntry = appAgents?.getGrant?.(token);
    if (agentEntry && agentEntry.handle) return { isAgent: true };
    return null;
  }

  function resolveWindowId(event) {
    const winObj = BrowserWindow?.fromWebContents?.(event.sender);
    return winObj?.id ?? event.sender?.id ?? 0;
  }

  function getWindowSecret(webContentsId, windowId) {
    let rec = windowSecrets.get(webContentsId);
    if (!rec) {
      rec = { windowId, secret: randomBytes(16).toString("hex") };
      windowSecrets.set(webContentsId, rec);
    }
    return rec.secret;
  }

  function revokeStreamsForToken(token) {
    for (const [id, entry] of streams.entries()) {
      if (entry.token === token) {
        streams.delete(id);
        entry.handle?.kill?.();
      }
    }
  }

  function revokeWindowStreams(windowId) {
    for (const [id, entry] of streams.entries()) {
      if (entry.windowId === windowId) {
        streams.delete(id);
        entry.handle?.kill?.();
      }
    }
    for (const [wcId, rec] of windowSecrets.entries()) {
      if (rec.windowId === windowId) windowSecrets.delete(wcId);
    }
  }

  function killAll() {
    for (const entry of streams.values()) {
      entry.handle?.kill?.();
    }
    streams.clear();
    windowSecrets.clear();
    resolveFfmpeg()?.killAll?.();
  }

  const wrap = (fn) => guard(fn, checkApp);

  const handlers = {
    "media:info": wrap(async (_e, token, scopeId, caps) => {
      const resolved = resolveGranted(token, scopeId);
      if (!resolved) throw new Error("Request refused: unknown token");
      if (resolved.isAgent) return null;
      const ffmpeg = resolveFfmpeg();
      if (!ffmpeg) return null;
      const probe = await ffmpeg.probe(resolved.path);
      if (!probe || "error" in probe) return null;

      let planMode;
      if (caps && typeof caps === "object") {
        await ffmpeg.encoders();
        planMode = ffmpeg.planPlayback(probe, sanitizeCaps(caps))?.mode;
      }

      const stats = {};
      if (probe.formatName) stats.Format = probe.formatName;
      const v0 = probe.video?.[0];
      if (v0) {
        const fps = v0.fps ? ` @ ${Math.round(v0.fps * 100) / 100} fps` : "";
        stats.Video = `${v0.codec} ${v0.width}×${v0.height}${fps}`;
      }
      const a0 = probe.audio?.find((a) => a.default) ?? probe.audio?.[0];
      if (a0) {
        stats.Audio = `${a0.codec}${a0.channels ? ` (${a0.channels} ch)` : ""}`;
      }
      if (probe.tags?.title) stats.Title = probe.tags.title;
      if (probe.tags?.artist) stats.Artist = probe.tags.artist;
      if (probe.tags?.album) stats.Album = probe.tags.album;

      let cover;
      if (probe.hasCover && probe.video.length === 0 && typeof ffmpeg.cover === "function") {
        const cov = await ffmpeg.cover(resolved.path);
        if (cov && "dataUrl" in cov) cover = cov.dataUrl;
      }

      return {
        duration: probe.duration || undefined,
        chapters: probe.chapters ?? [],
        audioTracks: (probe.audio ?? []).map((a, i) => ({ id: a.index, label: formatAudioLabel(a, i) })),
        subtitleTracks: (probe.subtitles ?? [])
          .filter((s) => !s.bitmap)
          .map((s, i) => ({ index: s.index, label: formatSubtitleLabel(s, i), language: s.language })),
        stats,
        cover,
        planMode,
      };
    }),

    "media:siblings": wrap(async (_e, token) => {
      const resolved = resolveGranted(token);
      if (!resolved) throw new Error("Request refused: unknown token");
      if (resolved.isAgent) return [];
      const list = await mediaFiles.siblings(resolved.path);
      // Listing only remembers where a sibling came from; it never marks one recordable. The renderer must ask
      // main to open the token when the user navigates to it, and main then confirms this trusted anchor.
      const trusted = !resolved.isAgent && Boolean(grants.get(token)?.recordable);
      return list.map((s) => ({
        token: grants.grant(s.path, s.size, trusted ? { siblingOf: token } : {}),
        name: s.name,
        path: s.path,
        size: s.size,
        ...(trusted ? { sibling: true } : {}),
      }));
    }),

    "media:subtitles": wrap(async (_e, token) => {
      const resolved = resolveGranted(token);
      if (!resolved) throw new Error("Request refused: unknown token");
      if (resolved.isAgent) return [];
      const out = [];
      const sidecars = await mediaFiles.sidecarSubtitles(resolved.path);
      for (const s of sidecars) {
        try {
          const st = await statFile(s.path);
          if (!st.isFile()) continue;
          const subToken = grants.grant(s.path, st.size);
          out.push({
            id: `sidecar:${subToken}`,
            token: subToken,
            name: basename(s.path),
            size: st.size,
            label: s.label,
            language: s.language,
            kind: "sidecar",
          });
        } catch {
          // skip unreadable sidecars
        }
      }
      const ffmpeg = resolveFfmpeg();
      if (ffmpeg) {
        const probe = await ffmpeg.probe(resolved.path);
        if (probe && !("error" in probe)) {
          const textSubs = (probe.subtitles ?? []).filter((s) => !s.bitmap);
          textSubs.forEach((s, i) => {
            out.push({
              id: `embedded:${s.index}`,
              label: formatSubtitleLabel(s, i),
              language: s.language,
              kind: "embedded",
            });
          });
        }
      }
      return out;
    }),

    "media:subtitle-embedded": wrap(async (_e, token, index, scopeId) => {
      const resolved = resolveGranted(token, scopeId);
      if (!resolved) throw new Error("Request refused: unknown token");
      if (resolved.isAgent) return null;
      if (!Number.isInteger(index) || index < 0) throw new Error("Invalid subtitle index");
      const ffmpeg = resolveFfmpeg();
      if (!ffmpeg) return null;
      const res = await ffmpeg.extractSubtitle(resolved.path, index);
      return res && "vtt" in res ? res.vtt : null;
    }),

    "media:stream": wrap(async (event, token, opts) => {
      const resolved = resolveGranted(token, opts?.scopeId);
      if (!resolved) throw new Error("Request refused: unknown token");
      if (resolved.isAgent) return null;
      const ffmpeg = resolveFfmpeg();
      if (!ffmpeg) return null;
      const probe = await ffmpeg.probe(resolved.path);
      if (!probe || "error" in probe) return null;
      await ffmpeg.encoders();
      const plan = ffmpeg.planPlayback(probe, sanitizeCaps(opts?.caps));
      if (!plan || plan.mode === "unsupported") return null;

      const windowId = resolveWindowId(event);
      const webContentsId = event.sender?.id ?? windowId;
      revokeStreamsForToken(token);

      const start = typeof opts?.start === "number" && Number.isFinite(opts.start) && opts.start > 0 ? opts.start : 0;
      const audioIndex = Number.isInteger(opts?.audioIndex) && opts.audioIndex >= 0 ? opts.audioIndex : undefined;
      const selectedAudio =
        audioIndex !== undefined
          ? probe.audio?.find((a) => a.index === audioIndex)
          : probe.audio?.find((a) => a.default) ?? probe.audio?.[0];

      const streamId = randomBytes(16).toString("hex");
      const windowSecret = getWindowSecret(webContentsId, windowId);
      const streamKey = `${streamId}:${windowSecret}`;
      streams.set(streamKey, {
        streamId,
        windowSecret,
        windowId,
        webContentsId,
        token,
        filePath: resolved.path,
        start,
        audioIndex,
        plan,
        audioChannels: selectedAudio?.channels,
        handle: null,
      });

      return {
        url: `uniview-media://${streamId}/${windowSecret}/`,
        startOffset: start,
        duration: probe.duration || 0,
        mode: plan.mode === "transcode" ? "transcode" : "remux",
      };
    }),

    "media:pick-subtitle": wrap(async (event) => {
      const parent = BrowserWindow?.fromWebContents?.(event.sender);
      const res = await dialog.showOpenDialog(parent, {
        properties: ["openFile"],
        title: "Load subtitle file",
        filters: [{ name: "Subtitles", extensions: ["srt", "vtt", "ass", "ssa"] }],
      });
      if (res.canceled || !res.filePaths?.[0]) return null;
      const filePath = res.filePaths[0];
      const st = await statFile(filePath);
      if (!st.isFile() || st.size > MAX_SUBTITLE_BYTES) {
        throw new Error("This subtitle file is larger than 20 MB, the most UniView reads at once.");
      }
      const buf = await readFileBytes(filePath);
      return { label: basename(filePath), text: decodeSubtitleText(buf) };
    }),
  };

  function handleMediaProtocol(request) {
    let streamId = "";
    let windowSecret = "";
    try {
      const parsed = new URL(request.url);
      streamId = parsed.hostname;
      windowSecret = parsed.pathname.replace(/^\/+|\/+$/g, "");
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    const entry =
      /^[0-9a-f]{32}$/.test(streamId) && /^[0-9a-f]{32}$/.test(windowSecret)
        ? streams.get(`${streamId}:${windowSecret}`)
        : undefined;
    if (!entry) return new Response("Forbidden", { status: 403 });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const ffmpeg = resolveFfmpeg();
    if (!ffmpeg) return new Response("Service Unavailable", { status: 503 });

    if (entry.handle) {
      entry.handle.kill();
      entry.handle = null;
    }

    const handle = ffmpeg.stream(entry.filePath, {
      start: entry.start,
      audioIndex: entry.audioIndex,
      plan: entry.plan,
      audioChannels: entry.audioChannels,
    });
    entry.handle = handle;
    handle.stream.on("error", () => {});
    request.signal?.addEventListener("abort", () => handle.kill(), { once: true });

    if (request.method === "HEAD") {
      handle.kill();
      entry.handle = null;
      return new Response(null, {
        status: 200,
        headers: { "Content-Type": handle.contentType || "application/octet-stream", "Cache-Control": "no-store" },
      });
    }

    return new Response(Readable.toWeb(handle.stream), {
      status: 200,
      headers: { "Content-Type": handle.contentType || "application/octet-stream", "Cache-Control": "no-store" },
    });
  }

  return { handlers, handleMediaProtocol, revokeWindowStreams, killAll };
}

export function createFileIconHandler({
  grants,
  appAgents,
  app: electronApp,
  fromApp: checkApp = fromApp,
}) {
  const cache = new Map();
  const MAX_CACHE = 500;

  return guard(async (_e, token, size = "normal", scopeId) => {
    if (typeof token !== "string" || !token) throw new Error("Request refused: unknown token");
    const iconSize = typeof size === "string" && ICON_SIZES.has(size) ? size : null;
    if (!iconSize) throw new Error("Invalid icon size");

    if (scopeId) {
      const agentEntry = appAgents?.getGrant?.(token, String(scopeId));
      if (agentEntry && agentEntry.handle) return null;
      throw new Error("Request refused: unknown token");
    }

    const entry = grants.get(token);
    if (!entry) {
      const agentEntry = appAgents?.getGrant?.(token);
      if (agentEntry && agentEntry.handle) return null;
      throw new Error("Request refused: unknown token");
    }
    if (entry.handle) return null;

    const filePath = entry.path;
    const ext = extname(filePath).toLowerCase();
    const bypassCache = PER_FILE_ICON_EXTS.has(ext) || !ext;
    const key = bypassCache ? "" : `${ext}|${iconSize}`;
    if (!bypassCache && cache.has(key)) return cache.get(key);

    try {
      const img = await electronApp.getFileIcon(filePath, { size: iconSize });
      if (!img || img.isEmpty()) return null;
      const png = new Uint8Array(img.toPNG());
      if (!bypassCache) {
        if (cache.size >= MAX_CACHE) {
          const firstKey = cache.keys().next().value;
          if (firstKey !== undefined) cache.delete(firstKey);
        }
        cache.set(key, png);
      }
      return png;
    } catch {
      return null;
    }
  }, checkApp);
}

function ensureFileOpen() {
  fileOpen ??= createFileOpenHandlers({
    grants,
    sessions: createSessionStore({ file: join(app.getPath("userData"), "session.json") }),
    isAgentPath: async (p) => {
      const real = await realpath(p).catch(() => p);
      return Boolean(appAgents?.grants?.hasPath?.(real));
    },
    dialog,
    BrowserWindow,
    fromApp,
  });
  return fileOpen;
}

function registerIpc() {
  for (const [channel, handler] of Object.entries(ensureFileOpen().handlers)) ipcMain.handle(channel, handler);
  ipcMain.handle("uniview:read", guard(async (_e, token, start, end, scopeId) => {
    if (scopeId) {
      const agentEntry = appAgents?.getGrant(token, scopeId);
      if (agentEntry && agentEntry.handle) {
        return appAgents.readAgentHandle(agentEntry, start, end, MAX_READ);
      }
      throw new Error("This file is no longer available. Open it again.");
    }
    const entry = grants.get(token);
    if (!entry || entry.handle) throw new Error("This file is no longer available. Open it again.");
    const s = await stat(entry.path);
    const problem = checkReadArgs(start, end, s.size, MAX_READ);
    if (problem) throw new Error(problem);
    const len = Math.min(end, s.size) - start;
    const buf = Buffer.alloc(len);
    const fh = await open(entry.path, "r");
    try {
      let off = 0;
      while (off < len) {
        const { bytesRead } = await fh.read(buf, off, len - off, start + off);
        if (!bytesRead) break;
        off += bytesRead;
      }
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + off);
    } finally {
      await fh.close();
    }
  }));
  ipcMain.handle("uniview:reopen-agent", guard(async (_e, scopeId, token) => {
    if (typeof scopeId !== "string" || typeof token !== "string") {
      throw new Error("Invalid arguments");
    }
    const agentEntry = appAgents?.getGrant(token, scopeId);
    if (!agentEntry || !agentEntry.handle) {
      throw new Error("This file is no longer available. Open it again.");
    }
    let size = agentEntry.size;
    try {
      const s = await agentEntry.handle.stat();
      size = Number(s.size);
    } catch {}
    return {
      token,
      name: basename(agentEntry.canonical),
      path: agentEntry.canonical,
      size,
      scopeId,
    };
  }));
  ipcMain.on("uniview:reveal", (e, token) => {
    if (!fromApp(e)) return;
    const entry = grants.get(token);
    if (entry) shell.showItemInFolder(entry.path);
  });
  ipcMain.handle("uniview:thumb", guard(async (_e, token, size, scopeId) => {
    if (scopeId) {
      const agentEntry = appAgents?.getGrant(token, scopeId);
      if (agentEntry && agentEntry.handle) {
        return appAgents.thumbnail(agentEntry, Math.max(32, Math.min(512, Number(size) || 256)), nativeImage);
      }
      return null;
    }
    const entry = grants.get(token);
    if (!entry || entry.handle) return null;
    return thumbnailPng(entry.path, Math.max(32, Math.min(512, Number(size) || 256)));
  }));
  ipcMain.on("uniview:ready", (e) => {
    if (!fromApp(e)) return;
    const window = BrowserWindow.fromWebContents(e.sender);
    if (!window) return;
    readyWindows.add(window);
    void appAgents?.uiManager?.setReady();
    if (pending.length && window === win) window.webContents.send("open-files", pending.splice(0));
  });
  ipcMain.on("uniview:new-window", (e) => {
    if (!fromApp(e)) return;
    void openNewWindow();
  });
  ipcMain.handle(
    "uniview:set-full-screen",
    createSetFullScreenHandler({ BrowserWindow, fromApp })
  );
  ipcMain.handle("agent:send-message", guard(async (_e, args) => {
    if (!args || typeof args !== "object") throw new Error("Invalid arguments");
    const { sessionId, text, documentPath } = args;
    if (typeof sessionId !== "string" || !sessionId) throw new Error("Invalid sessionId");
    if (typeof text !== "string" || !text) throw new Error("Invalid message text");
    if (!appAgents?.host) throw new Error("Agent host not available");
    return appAgents.host.sendMessage({ sessionId, text, documentPath });
  }));
  ipcMain.handle("agent:end-session", guard(async (_e, sessionId) => {
    if (typeof sessionId !== "string" || !sessionId) throw new Error("Invalid sessionId");
    if (!appAgents?.host) throw new Error("Agent host not available");
    return appAgents.host.endSession(sessionId);
  }));
  ipcMain.handle("agents:connect-status", guard(async () => {
    return getAgentConnect().status();
  }));
  ipcMain.handle("agents:connect", guard(async (_e, client) => {
    if (client !== "claude" && client !== "codex") throw new Error("Invalid client");
    return getAgentConnect().connect(client);
  }));
  ipcMain.handle("agents:disconnect", guard(async (_e, client) => {
    if (client !== "claude" && client !== "codex") throw new Error("Invalid client");
    return getAgentConnect().disconnect(client);
  }));
  fileIconHandler = createFileIconHandler({ grants, appAgents, app, fromApp });
  ipcMain.handle("uniview:file-icon", fileIconHandler);
  mediaCtrl = createMediaControllers({
    grants,
    appAgents,
    getFfmpeg,
    dialog,
    BrowserWindow,
    fromApp,
  });
  for (const [channel, handler] of Object.entries(mediaCtrl.handlers)) {
    ipcMain.handle(channel, handler);
  }
}

let agentConnect = null;
function getAgentConnect() {
  if (!agentConnect) {
    const entryPath = app.isPackaged
      ? join(process.resourcesPath, "app.asar", "electron", "mcp-entry.mjs")
      : join(here, "mcp-entry.mjs");
    agentConnect = createAgentConnect({
      homedir: os.homedir(),
      env: process.env,
      fs: fsPromises,
      exePath: process.execPath,
      entryPath,
      platform: process.platform,
    });
  }
  return agentConnect;
}

let lastNewWindowTime = 0;
function openNewWindow() {
  const now = Date.now();
  if (now - lastNewWindowTime < 250) return null;
  lastNewWindowTime = now;
  return createWindow();
}

// Theme lives in the renderer's localStorage; this only remembers the session's menu choice.
// ponytail: the radio shows System after a restart even if the stored theme is Dark. Upgrade: send
// the renderer's stored theme back on ready and rebuild the menu from it.
let theme = "system";

function buildMenu() {
  const isMac = process.platform === "darwin";
  const pickTheme = (value) => {
    theme = value;
    (BrowserWindow.getFocusedWindow() || win)?.webContents.send("view:theme", value);
  };
  const template = [
    ...(isMac ? [{ role: "appMenu" }] : []),
    { label: "File", submenu: [{ label: "New Window", accelerator: "CommandOrControl+N", click: () => { void openNewWindow(); } }] },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        {
          label: "Full screen",
          accelerator: "F11",
          // F11 is handled by the renderer so the UI hides with the window; the menu only shows the shortcut.
          registerAccelerator: false,
          click: () => {
            const target = BrowserWindow.getFocusedWindow() || win;
            if (target) target.setFullScreen(!target.isFullScreen());
          },
        },
        { type: "separator" },
        {
          label: "Agents",
          click: () => {
            const target = BrowserWindow.getFocusedWindow() || win;
            target?.webContents.send("view:agents");
          },
        },
        {
          label: "Share with phone",
          click: () => {
            const target = BrowserWindow.getFocusedWindow() || win;
            target?.webContents.send("view:share");
          },
        },
        {
          label: "Theme",
          submenu: [
            { label: "System", type: "radio", checked: theme === "system", click: () => pickTheme("system") },
            { label: "Light", type: "radio", checked: theme === "light", click: () => pickTheme("light") },
            { label: "Dark", type: "radio", checked: theme === "dark", click: () => pickTheme("dark") },
          ],
        },
        ...(app.isPackaged ? [] : [{ role: "toggleDevTools" }]),
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function start() {
  protocol.handle("uniview", serveApp);
  protocol.handle("uniview-file", serveFile);
  lockDown(session.defaultSession);
  registerIpc();
  protocol.handle("uniview-media", mediaCtrl.handleMediaProtocol);
  await setupRemote({ fromApp, getWindow: () => win });
  buildMenu();

  app.on("web-contents-created", (_e, contents) => {
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (e, url) => {
      if (!url.startsWith("uniview://app/")) e.preventDefault();
    });
    contents.on("will-attach-webview", (e) => e.preventDefault());
  });

  await createWindow();
  void openPaths(filesFromArgv(process.argv, app.isPackaged));
}

let windowCount = 0;
async function createWindow() {
  const session = windowSessionArgs(windowCount++);
  const window = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 480,
    minHeight: 360,
    title: "UniView",
    icon: join(here, "..", "dist", "icon.png"),
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#202124" : "#ffffff",
    webPreferences: {
      preload: join(here, "preload.cjs"),
      sandbox: true,
      // The E2E hooks flag is a build fact, not an env var the app can be talked into: packaged builds never get it.
      additionalArguments: [
        ...(!app.isPackaged && process.env.UNIVIEW_E2E === "1" ? ["--uniview-e2e"] : []),
        ...session.args,
      ],
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      navigateOnDragDrop: false,
    },
  });
  const windowId = window.id;
  window.webContents.setVisualZoomLevelLimits(1, 1);
  if (!win) win = window;
  // Full screen can also be entered or left outside the renderer (menu, Windows key + Up).
  attachFullScreenRestore(window);
  window.on("enter-full-screen", () => {
    if (!window.isDestroyed()) window.webContents.send("uniview:full-screen-changed", true);
  });
  window.on("leave-full-screen", () => {
    if (!window.isDestroyed()) window.webContents.send("uniview:full-screen-changed", false);
  });
  window.webContents.on("before-input-event", (event, input) => {
    if (isNewWindowShortcut(input)) {
      event.preventDefault();
      void openNewWindow();
    }
  });
  window.on("focus", () => {
    win = window;
    if (readyWindows.has(window) && pending.length) window.webContents.send("open-files", pending.splice(0));
  });
  window.once("ready-to-show", () => window.show());
  window.webContents.on("render-process-gone", (_e, details) => {
    if (shouldStopAppAgentsOnRenderProcessGone(BrowserWindow.getAllWindows(), window)) {
      void appAgents?.stop();
    }
    if (details.reason !== "clean-exit") {
      readyWindows.delete(window);
      window.reload();
    }
  });
  window.on("closed", () => {
    mediaCtrl?.revokeWindowStreams(windowId);
    readyWindows.delete(window);
    if (win === window) {
      win = BrowserWindow.getAllWindows().find((candidate) => candidate !== window && !candidate.isDestroyed()) ?? null;
      if (win && readyWindows.has(win) && pending.length) win.webContents.send("open-files", pending.splice(0));
    }
  });
  await window.loadURL("uniview://app/index.html");
}

if (!process.env.VITEST) {
  app.on("window-all-closed", () => app.quit());
}
