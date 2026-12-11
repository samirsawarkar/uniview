import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";

const REFUSED_FORMATS = new Set([
  "hls",
  "dash",
  "concat",
  "ffconcat",
  "tee",
  "rtsp",
  "sdp",
  "image2",
  "lavfi",
]);

// Explicit demuxer allowlist verified against `ffmpeg -hide_banner -demuxers` (mpegps/vob omitted: absent in build, covered by mpeg).
const FORMAT_WHITELIST =
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,flv,mpegts,mpeg,ogg,wav,flac,mp3,aac,ac3,eac3,dts,truehd,w64,aiff,ape,wv,tta,caf,amr,m4v,h264,hevc,mpegvideo,nut,rm,dv,mxf,gxf,yuv4mpegpipe";

const BITMAP_SUBTITLE_CODECS = new Set([
  "hdmv_pgs_subtitle",
  "dvd_subtitle",
  "dvb_subtitle",
  "xsub",
  "dvb_teletext",
]);

const DIRECT_MP4_VIDEO = new Set(["h264", "hevc", "h265", "vp9", "av1"]);
const DIRECT_MP4_AUDIO = new Set(["aac", "mp3", "opus", "flac"]);
const WEBM_VIDEO = new Set(["vp8", "vp9", "av1"]);
const WEBM_AUDIO = new Set(["opus", "vorbis"]);

const ENCODER_LINE_RE = /^\s*[VAS][.A-Z]{5}\s+([a-zA-Z0-9_-]+)/;
const BITMAP_ERR_RE = /bitmap|Subtitle encoding currently only possible/i;

const PROBE_TIMEOUT_MS = 15_000;
const SUBTITLE_TIMEOUT_MS = 60_000;
const COVER_TIMEOUT_MS = 10_000;
const ENCODERS_TIMEOUT_MS = 15_000;
const STDERR_MAX_BYTES = 65_536;
const MAX_COVER_DATA_URL_BYTES = 512 * 1024;
const FRAG_MP4_FLAGS = "frag_keyframe+empty_moov+default_base_moof";

function buildWhitelistArgs() {
  return ["-protocol_whitelist", "file,pipe", "-format_whitelist", FORMAT_WHITELIST];
}

function buildFfmpegInputArgs(absPath, beforeInput = []) {
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    ...buildWhitelistArgs(),
    ...beforeInput,
    "-i",
    `file:${absPath}`,
  ];
}

function tailStderr(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  return text.length > STDERR_MAX_BYTES ? text.slice(-STDERR_MAX_BYTES) : text;
}

function splitFormats(formatName) {
  if (typeof formatName !== "string") return new Set();
  return new Set(
    formatName
      .toLowerCase()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function hasRefusedFormat(formatName) {
  for (const token of splitFormats(formatName)) {
    if (REFUSED_FORMATS.has(token)) return true;
  }
  return false;
}

function parseFps(rate) {
  if (typeof rate !== "string" || !rate) return 0;
  const parts = rate.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return Number.isFinite(num) && Number.isFinite(den) && den > 0 ? num / den : 0;
  }
  const n = Number(rate);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function pickTag(tags, key) {
  if (!tags || typeof tags !== "object") return undefined;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(tags)) {
    if (k.toLowerCase() === target && typeof v === "string" && v.length > 0) {
      return v;
    }
  }
  return undefined;
}

function isVideoSupported(codec, caps) {
  switch (codec) {
    case "h264":
      return Boolean(caps.h264);
    case "hevc":
    case "h265":
      return Boolean(caps.hevc);
    case "vp9":
      return Boolean(caps.vp9);
    case "av1":
      return Boolean(caps.av1);
    case "vp8":
      return Boolean(caps.vp8);
    default:
      return false;
  }
}

function isAudioDirectSupported(codec, caps, isWav) {
  switch (codec) {
    case "aac":
      return Boolean(caps.aac);
    case "opus":
      return Boolean(caps.opus);
    case "mp3":
      return Boolean(caps.mp3);
    case "flac":
      return Boolean(caps.flac);
    case "vorbis":
      return Boolean(caps.vorbis ?? caps.webm);
    default:
      return isWav && codec.startsWith("pcm_");
  }
}

const DEFAULT_ENCODER_ORDER = [
  "h264_nvenc",
  "h264_qsv",
  "h264_amf",
  "h264_mf",
  "libopenh264",
  "libvpx-vp9",
];
const DARWIN_ENCODER_ORDER = ["h264_videotoolbox", "libopenh264", "libvpx-vp9"];

function pickTranscodeEncoder(platform, caps, encoders) {
  if (!Array.isArray(encoders) || encoders.length === 0) return null;
  const order = platform === "darwin" ? DARWIN_ENCODER_ORDER : DEFAULT_ENCODER_ORDER;
  const available = new Set(encoders);
  for (const enc of order) {
    if (enc === "libvpx-vp9") {
      if (!caps.webm) continue;
    } else if (!caps.mp4) {
      continue;
    }
    if (available.has(enc)) return enc;
  }
  return null;
}

function pickMp4Audio(audioStream, caps) {
  if (!audioStream) return null;
  if (audioStream.codec === "aac" && caps.aac) return "copy";
  if (audioStream.codec === "mp3" && caps.mp3) return "copy";
  return "aac";
}

function pickWebmAudio(audioStream, caps) {
  if (!audioStream) return null;
  if (audioStream.codec === "opus" && caps.opus) return "copy";
  return "opus";
}

/**
 * Pure playback planner choosing direct, remux, or transcode from ffprobe metadata and renderer capabilities.
 *
 * @param {import("./ffmpeg-media.d.mts").Probe} probe
 * @param {import("./ffmpeg-media.d.mts").PlaybackCaps} caps
 * @param {{ encoders?: string[], platform?: string }} [options]
 * @returns {import("./ffmpeg-media.d.mts").Plan}
 */
export function planPlayback(probe, caps = {}, options = {}) {
  const normCaps = {
    h264: Boolean(caps?.h264),
    hevc: Boolean(caps?.hevc),
    vp9: Boolean(caps?.vp9),
    av1: Boolean(caps?.av1),
    vp8: Boolean(caps?.vp8),
    aac: Boolean(caps?.aac),
    opus: Boolean(caps?.opus),
    mp3: Boolean(caps?.mp3),
    flac: Boolean(caps?.flac),
    vorbis: caps?.vorbis,
    mp4: caps?.mp4 !== false,
    webm: caps?.webm !== false,
  };

  const video = probe?.video?.[0] ?? null;
  const audio = probe?.audio?.find((s) => s.default) ?? probe?.audio?.[0] ?? null;
  const formats = splitFormats(probe?.formatName ?? "");

  const isMp4Family = formats.has("mp4") || formats.has("mov") || formats.has("m4a");
  if (
    isMp4Family &&
    normCaps.mp4 &&
    (!video || (DIRECT_MP4_VIDEO.has(video.codec) && isVideoSupported(video.codec, normCaps))) &&
    (!audio || (DIRECT_MP4_AUDIO.has(audio.codec) && isAudioDirectSupported(audio.codec, normCaps, false)))
  ) {
    return {
      mode: "direct",
      container: "mp4",
      video: video ? "copy" : null,
      audio: audio ? "copy" : null,
    };
  }

  // FFmpeg reports "matroska,webm" for both MKV and WebM; only treat as direct WebM when codecs are WebM-compatible.
  const isWebmDirect =
    formats.has("webm") &&
    normCaps.webm &&
    (!video || (WEBM_VIDEO.has(video.codec) && isVideoSupported(video.codec, normCaps))) &&
    (!audio || (WEBM_AUDIO.has(audio.codec) && isAudioDirectSupported(audio.codec, normCaps, false)));

  if (isWebmDirect) {
    return {
      mode: "direct",
      container: "webm",
      video: video ? "copy" : null,
      audio: audio ? "copy" : null,
    };
  }

  if (!video) {
    if (
      (formats.has("mp3") && (!audio || (audio.codec === "mp3" && normCaps.mp3))) ||
      (formats.has("flac") && (!audio || (audio.codec === "flac" && normCaps.flac))) ||
      (formats.has("wav") && (!audio || isAudioDirectSupported(audio.codec, normCaps, true)))
    ) {
      return {
        mode: "direct",
        container: "mp4",
        video: null,
        audio: audio ? "copy" : null,
      };
    }

    if (formats.has("ogg") && (!audio || isAudioDirectSupported(audio.codec, normCaps, false))) {
      return {
        mode: "direct",
        container: "webm",
        video: null,
        audio: audio ? "copy" : null,
      };
    }

    if (!normCaps.mp4 && !normCaps.webm) {
      return {
        mode: "unsupported",
        reason: "No supported output container is available for playback.",
      };
    }

    const container = normCaps.mp4 ? "mp4" : "webm";
    return {
      mode: "transcode",
      container,
      video: null,
      audio: audio ? (container === "mp4" ? "aac" : "opus") : null,
    };
  }

  if (DIRECT_MP4_VIDEO.has(video.codec) && isVideoSupported(video.codec, normCaps) && normCaps.mp4) {
    return {
      mode: "remux",
      container: "mp4",
      video: "copy",
      audio: pickMp4Audio(audio, normCaps),
    };
  }

  if (WEBM_VIDEO.has(video.codec) && isVideoSupported(video.codec, normCaps) && normCaps.webm) {
    return {
      mode: "remux",
      container: "webm",
      video: "copy",
      audio: pickWebmAudio(audio, normCaps),
    };
  }

  const encoder = pickTranscodeEncoder(
    options?.platform ?? process.platform,
    normCaps,
    options?.encoders ?? caps?.encoders
  );

  if (!encoder) {
    return {
      mode: "unsupported",
      reason: "No supported video encoder is available for transcoding.",
    };
  }

  if (encoder === "libvpx-vp9") {
    return {
      mode: "transcode",
      container: "webm",
      video: "libvpx-vp9",
      audio: pickWebmAudio(audio, normCaps),
    };
  }

  return {
    mode: "transcode",
    container: "mp4",
    video: encoder,
    audio: pickMp4Audio(audio, normCaps),
  };
}

function makeErroredStream(message) {
  const out = new PassThrough();
  queueMicrotask(() => {
    if (!out.destroyed) out.destroy(new Error(message));
  });
  return out;
}

/**
 * Create an FFmpeg media controller for probing, planning, streaming, and subtitle extraction.
 */
export function createFfmpegMedia({
  ffmpegPath,
  ffprobePath,
  spawn = nodeSpawn,
  execFile = nodeExecFile,
  platform = process.platform,
  maxProcesses = 3,
} = {}) {
  const activeProcesses = new Set();
  const streamsByPath = new Map();
  let cachedEncoders = null;
  let encodersPromise = null;

  function pathKey(filePath) {
    const abs = resolve(filePath);
    return platform === "win32" ? abs.toLowerCase() : abs;
  }

  function runExecWithTimeout(bin, args, timeoutMs, maxBuffer, timeoutMessage, { encoding } = {}) {
    if (activeProcesses.size >= maxProcesses) {
      return Promise.resolve({
        error: `Too many concurrent media processes (max ${maxProcesses}).`,
        limitExceeded: true,
        stdout: "",
        stderr: "",
      });
    }

    return new Promise((resolvePromise) => {
      let settled = false;
      let timedOut = false;
      let child = null;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child && typeof child.on !== "function") {
          activeProcesses.delete(child);
        }
        resolvePromise(result);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child?.kill?.();
        } catch {
          // ignore kill failures on already-exited child
        }
        finish({ error: timeoutMessage, timedOut: true, stdout: "", stderr: "" });
      }, timeoutMs);

      const execOpts = { timeout: timeoutMs, maxBuffer, windowsHide: true, shell: false };
      if (encoding) execOpts.encoding = encoding;

      try {
        child = execFile(
          bin,
          args,
          execOpts,
          (err, stdout, stderr) => {
            if (child && !timedOut) {
              activeProcesses.delete(child);
            }
            finish({
              error: err ? err.message || "Process failed." : null,
              stdout:
                encoding === "buffer"
                  ? Buffer.isBuffer(stdout)
                    ? stdout
                    : Buffer.from(stdout ?? "")
                  : typeof stdout === "string"
                    ? stdout
                    : String(stdout ?? ""),
              stderr: tailStderr(typeof stderr === "string" ? stderr : String(stderr ?? "")),
            });
          }
        );
        if (child && !settled) {
          activeProcesses.add(child);
          if (typeof child.on === "function") {
            const release = () => activeProcesses.delete(child);
            child.once("close", release);
            child.once("error", () => {
              if (!timedOut) release();
            });
          }
        }
      } catch (err) {
        finish({ error: err?.message || "Failed to start process.", stdout: "", stderr: "" });
      }
    });
  }

  async function probe(filePath) {
    if (!ffprobePath || typeof ffprobePath !== "string") {
      return { error: "ffprobe executable is not configured." };
    }
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      return { error: "Invalid media file path." };
    }

    const absPath = resolve(filePath);
    const args = [
      "-v",
      "error",
      "-hide_banner",
      ...buildWhitelistArgs(),
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      "-show_chapters",
      "-i",
      `file:${absPath}`,
    ];

    const res = await runExecWithTimeout(
      ffprobePath,
      args,
      PROBE_TIMEOUT_MS,
      8 * 1024 * 1024,
      "Media probe timed out."
    );

    if (res.timedOut) return { error: "Media probe timed out." };
    if (res.limitExceeded) return { error: res.error };
    if (res.error) {
      return { error: res.stderr.trim() || "Could not probe media file." };
    }

    let raw;
    try {
      raw = JSON.parse(res.stdout);
    } catch {
      return { error: "Could not parse media metadata." };
    }

    const formatName = typeof raw?.format?.format_name === "string" ? raw.format.format_name : "";
    if (!formatName || hasRefusedFormat(formatName)) {
      return { error: "Unsupported or unsafe media format." };
    }

    const streams = Array.isArray(raw.streams) ? raw.streams : [];
    const video = [];
    const audio = [];
    const subtitles = [];
    let hasCover = false;

    for (const s of streams) {
      if (!s || typeof s !== "object") continue;
      const codec = typeof s.codec_name === "string" ? s.codec_name.toLowerCase() : "";
      const index = Number(s.index);
      if (!Number.isInteger(index) || index < 0) continue;

      if (s.codec_type === "video") {
        if (s.disposition?.attached_pic) {
          hasCover = true;
          continue;
        }
        video.push({
          index,
          codec,
          width: Number(s.width) || 0,
          height: Number(s.height) || 0,
          fps: parseFps(s.avg_frame_rate) || parseFps(s.r_frame_rate),
          profile: typeof s.profile === "string" ? s.profile : "",
          pixFmt: typeof s.pix_fmt === "string" ? s.pix_fmt : "",
        });
      } else if (s.codec_type === "audio") {
        audio.push({
          index,
          codec,
          channels: Number(s.channels) || 0,
          language: pickTag(s.tags, "language"),
          title: pickTag(s.tags, "title"),
          default: Boolean(s.disposition?.default),
        });
      } else if (s.codec_type === "subtitle") {
        subtitles.push({
          index,
          codec,
          language: pickTag(s.tags, "language"),
          title: pickTag(s.tags, "title"),
          forced: Boolean(s.disposition?.forced),
          default: Boolean(s.disposition?.default),
          bitmap: BITMAP_SUBTITLE_CODECS.has(codec),
        });
      }
    }

    const chapters = Array.isArray(raw.chapters)
      ? raw.chapters.map((c) => ({
          start: Number.isFinite(Number(c?.start_time)) ? Number(c.start_time) : 0,
          end: Number.isFinite(Number(c?.end_time)) ? Number(c.end_time) : 0,
          title: pickTag(c?.tags, "title") ?? "",
        }))
      : [];

    const tags = {};
    const title = pickTag(raw.format?.tags, "title");
    const artist = pickTag(raw.format?.tags, "artist");
    const album = pickTag(raw.format?.tags, "album");
    if (title) tags.title = title;
    if (artist) tags.artist = artist;
    if (album) tags.album = album;

    const durationNum = Number(raw.format?.duration);
    const duration = Number.isFinite(durationNum) && durationNum > 0 ? durationNum : 0;

    return {
      duration,
      formatName,
      video,
      audio,
      subtitles,
      chapters,
      tags,
      hasCover,
    };
  }

  async function encoders() {
    if (cachedEncoders) return cachedEncoders;
    if (!ffmpegPath || typeof ffmpegPath !== "string") return [];
    if (encodersPromise) return encodersPromise;

    encodersPromise = (async () => {
      const res = await runExecWithTimeout(
        ffmpegPath,
        ["-hide_banner", "-encoders"],
        ENCODERS_TIMEOUT_MS,
        2 * 1024 * 1024,
        "Timed out listing FFmpeg encoders."
      );
      if (res.error) {
        encodersPromise = null;
        return [];
      }
      const list = [];
      for (const line of res.stdout.split(/\r?\n/)) {
        const match = ENCODER_LINE_RE.exec(line);
        if (match) list.push(match[1]);
      }
      cachedEncoders = list;
      return list;
    })();

    return encodersPromise;
  }

  function stream(filePath, { start = 0, audioIndex, plan, audioChannels } = {}) {
    const container = plan?.container === "webm" ? "webm" : "mp4";
    const isAudioOnly = plan?.video === null;
    const mimeType = `${isAudioOnly ? "audio" : "video"}/${container}`;

    if (!ffmpegPath || typeof ffmpegPath !== "string") {
      return { stream: makeErroredStream("ffmpeg executable is not configured."), contentType: mimeType, kill() {} };
    }
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      return { stream: makeErroredStream("Invalid media file path."), contentType: mimeType, kill() {} };
    }
    if (plan?.mode === "unsupported") {
      return {
        stream: makeErroredStream(plan.reason || "Playback is not supported for this media file."),
        contentType: "",
        kill() {},
      };
    }
    if (!plan || (plan.container !== "mp4" && plan.container !== "webm")) {
      return { stream: makeErroredStream("Invalid playback plan."), contentType: mimeType, kill() {} };
    }

    const absPath = resolve(filePath);
    const key = pathKey(absPath);

    const prev = streamsByPath.get(key);
    if (prev) prev.kill();

    if (activeProcesses.size >= maxProcesses) {
      return {
        stream: makeErroredStream(`Too many concurrent media streams (max ${maxProcesses}).`),
        contentType: mimeType,
        kill() {},
      };
    }

    const beforeInput =
      typeof start === "number" && Number.isFinite(start) && start > 0 ? ["-ss", String(start)] : [];
    const args = buildFfmpegInputArgs(absPath, beforeInput);

    if (plan.video === null) {
      args.push("-vn");
    } else {
      args.push("-map", "0:v:0");
    }

    if (plan.audio === null) {
      args.push("-an");
    } else if (typeof audioIndex === "number" && Number.isInteger(audioIndex) && audioIndex >= 0) {
      args.push("-map", `0:${audioIndex}`);
    } else {
      args.push("-map", "0:a:0?");
    }

    if (plan.video === "copy") {
      args.push("-c:v", "copy");
    } else if (typeof plan.video === "string") {
      args.push("-c:v", plan.video);
      if (plan.video === "libvpx-vp9") {
        args.push(
          "-deadline",
          "realtime",
          "-cpu-used",
          "8",
          "-row-mt",
          "1",
          "-b:v",
          "0",
          "-crf",
          "32"
        );
      }
      if (plan.video === "libvpx-vp9" || plan.video === "libopenh264") {
        args.push("-vf", "scale='min(1920,iw)':-2");
      }
      args.push("-pix_fmt", "yuv420p");
    }

    if (plan.audio === "copy") {
      args.push("-c:a", "copy");
    } else if (plan.audio === "aac") {
      const ch = typeof audioChannels === "number" && audioChannels >= 6 ? "6" : "2";
      args.push("-c:a", "aac", "-ac", ch);
    } else if (plan.audio === "opus") {
      args.push("-c:a", "libopus", "-ac", "2");
    }

    if (plan.container === "mp4") {
      args.push("-f", "mp4", "-movflags", FRAG_MP4_FLAGS, "pipe:1");
    } else {
      args.push("-f", "webm", "pipe:1");
    }

    const out = new PassThrough();
    let child;
    try {
      child = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false });
    } catch (err) {
      return { stream: makeErroredStream(err?.message || "Failed to start FFmpeg."), contentType: mimeType, kill() {} };
    }

    let stderrBuf = "";
    let intentionallyKilled = false;
    let finished = false;

    const detachStream = () => {
      if (streamsByPath.get(key) === entry) streamsByPath.delete(key);
    };

    const releaseProcess = () => {
      activeProcesses.delete(child);
      detachStream();
    };

    const kill = () => {
      if (finished) return;
      intentionallyKilled = true;
      finished = true;
      detachStream();
      try {
        child.kill();
      } catch {
        // ignore kill failure
      }
      if (!out.destroyed) out.destroy();
    };

    const entry = { child, kill };
    activeProcesses.add(child);
    streamsByPath.set(key, entry);

    child.stderr?.on("data", (chunk) => {
      stderrBuf = tailStderr(stderrBuf + chunk.toString("utf8"));
    });
    child.stderr?.on("error", () => {});
    child.stdout?.on("error", () => {});

    child.stdout?.pipe(out, { end: false });

    child.on("error", (err) => {
      if (!intentionallyKilled) activeProcesses.delete(child);
      if (finished) return;
      finished = true;
      detachStream();
      if (!out.destroyed) out.destroy(new Error(err?.message || "Failed to run FFmpeg."));
    });

    child.on("close", (code) => {
      // Keep killed processes counted until OS exit ('close') so maxProcesses is never exceeded.
      releaseProcess();
      if (finished) return;
      finished = true;
      if (intentionallyKilled || code === 0) {
        if (!out.destroyed) out.end();
      } else {
        const msg = stderrBuf.trim() || `FFmpeg exited with code ${code ?? "unknown"}.`;
        if (!out.destroyed) out.destroy(new Error(msg));
      }
    });

    out.on("close", () => {
      if (!finished) kill();
    });

    return { stream: out, contentType: mimeType, kill };
  }

  async function extractSubtitle(filePath, streamIndex, options = {}) {
    if (!ffmpegPath || typeof ffmpegPath !== "string") {
      return { error: "ffmpeg executable is not configured." };
    }
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      return { error: "Invalid media file path." };
    }
    if (!Number.isInteger(streamIndex) || streamIndex < 0) {
      return { error: "Invalid subtitle stream index." };
    }
    if (
      options?.bitmap === true ||
      (typeof options?.codec === "string" && BITMAP_SUBTITLE_CODECS.has(options.codec.toLowerCase()))
    ) {
      return { error: "Picture-based subtitles are not supported yet." };
    }

    const absPath = resolve(filePath);
    const args = [
      ...buildFfmpegInputArgs(absPath),
      "-map",
      `0:${streamIndex}`,
      "-f",
      "webvtt",
      "pipe:1",
    ];

    const res = await runExecWithTimeout(
      ffmpegPath,
      args,
      SUBTITLE_TIMEOUT_MS,
      16 * 1024 * 1024,
      "Subtitle extraction timed out."
    );

    if (res.timedOut) return { error: "Subtitle extraction timed out." };
    if (res.limitExceeded) return { error: res.error };
    if (res.error) {
      if (BITMAP_ERR_RE.test(res.stderr)) {
        return { error: "Picture-based subtitles are not supported yet." };
      }
      return { error: res.stderr.trim() || "Could not extract subtitle track." };
    }

    return { vtt: res.stdout };
  }

  async function cover(filePath) {
    if (!ffmpegPath || typeof ffmpegPath !== "string") {
      return { error: "ffmpeg executable is not configured." };
    }
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      return { error: "Invalid media file path." };
    }

    const absPath = resolve(filePath);
    const args = [
      ...buildFfmpegInputArgs(absPath),
      "-an",
      "-sn",
      "-dn",
      "-map",
      "0:v:0",
      "-frames:v",
      "1",
      "-vf",
      "scale='min(512,iw)':-2",
      "-c:v",
      "mjpeg",
      "-f",
      "image2pipe",
      "pipe:1",
    ];

    const res = await runExecWithTimeout(
      ffmpegPath,
      args,
      COVER_TIMEOUT_MS,
      MAX_COVER_DATA_URL_BYTES,
      "Cover extraction timed out.",
      { encoding: "buffer" }
    );

    if (res.timedOut) return { error: "Cover extraction timed out." };
    if (res.limitExceeded) return { error: res.error };
    if (res.error) {
      return { error: res.stderr.trim() || "Could not extract cover art." };
    }

    const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? "");
    if (buf.length === 0) {
      return { error: "No cover art found." };
    }

    const dataUrl = `data:image/jpeg;base64,${buf.toString("base64")}`;
    if (dataUrl.length > MAX_COVER_DATA_URL_BYTES) {
      return { error: "Cover art exceeds 512 KB limit." };
    }

    return { dataUrl };
  }

  function killAll() {
    for (const entry of Array.from(streamsByPath.values())) {
      entry.kill();
    }
    for (const child of Array.from(activeProcesses)) {
      try {
        child.kill?.();
      } catch {
        // ignore kill failure
      }
      if (typeof child?.on !== "function") {
        activeProcesses.delete(child);
      }
    }
    streamsByPath.clear();
  }

  return {
    probe,
    planPlayback: (probeResult, caps, options) =>
      planPlayback(probeResult, caps, {
        platform,
        encoders: cachedEncoders ?? undefined,
        ...options,
      }),
    stream,
    extractSubtitle,
    cover,
    encoders,
    killAll,
  };
}
