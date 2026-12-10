import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFfmpegMedia, planPlayback } from "../../electron/lib/ffmpeg-media.mjs";
import { tmpBase } from "./helpers/tmp-base";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(__dirname, "fixtures", "ffprobe");
const realFfmpegDir = path.resolve(__dirname, "..", "..", "vendor", "ffmpeg", "win-x64");
const realFfmpegExe = path.join(realFfmpegDir, "ffmpeg.exe");
const realFfprobeExe = path.join(realFfmpegDir, "ffprobe.exe");
const hasRealFfmpeg = fs.existsSync(realFfmpegExe) && fs.existsSync(realFfprobeExe);

function loadFixture(name: string) {
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), "utf8"));
}

const DEFAULT_CAPS = {
  h264: true,
  hevc: false,
  vp9: true,
  av1: true,
  aac: true,
  opus: true,
  mp3: true,
  flac: true,
  mp4: true,
  webm: true,
};

const EXPECTED_FORMAT_WHITELIST =
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,flv,mpegts,mpeg,ogg,wav,flac,mp3,aac,ac3,eac3,dts,truehd,w64,aiff,ape,wv,tta,caf,amr,m4v,h264,hevc,mpegvideo,nut,rm,dv,mxf,gxf,yuv4mpegpipe";
const BANNED_DEMUXERS = [
  "hls",
  "applehttp",
  "dash",
  "concat",
  "ffconcat",
  "image2",
  "lavfi",
  "tee",
  "sdp",
  "rtsp",
  "data",
  "subfile",
  "crypto",
];

function makeFakeChild() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
  };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = vi.fn(() => {
    proc.killed = true;
    proc.stdout.end();
    proc.emit("close", null, "SIGTERM");
  });
  return proc;
}

function makeAsyncCloseChild() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
  };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = vi.fn(() => {
    proc.killed = true;
  });
  return proc;
}

function makeExecFileMock(handlers: {
  ffprobe?: Record<string, unknown>;
  encodersOutput?: string;
  subtitleOutput?: string;
  subtitleError?: { stderr: string; code?: number };
  hang?: boolean;
}) {
  return vi.fn((file: string, args: string[], opts: any, cb: any) => {
    if (typeof opts === "function") {
      cb = opts;
      opts = {};
    }
    expect(opts?.shell).not.toBe(true);
    const child = { kill: vi.fn() };

    if (handlers.hang) {
      return child as any;
    }

    if (file.includes("ffprobe")) {
      const idx = args.indexOf("-i");
      const input = idx >= 0 ? args[idx + 1] : "";
      for (const [key, payload] of Object.entries(handlers.ffprobe ?? {})) {
        if (input?.includes(key)) {
          queueMicrotask(() => cb(null, JSON.stringify(payload), ""));
          return child as any;
        }
      }
      queueMicrotask(() => cb(new Error("Unknown file"), "", "No such file"));
      return child as any;
    }

    if (args.includes("-encoders")) {
      queueMicrotask(() => cb(null, handlers.encodersOutput ?? "", ""));
      return child as any;
    }

    if (args.includes("webvtt")) {
      if (handlers.subtitleError) {
        const err = Object.assign(new Error("ffmpeg failed"), { code: handlers.subtitleError.code ?? 1 });
        queueMicrotask(() => cb(err, "", handlers.subtitleError!.stderr));
      } else {
        queueMicrotask(() => cb(null, handlers.subtitleOutput ?? "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n", ""));
      }
      return child as any;
    }

    if (args.includes("image2pipe")) {
      queueMicrotask(() => cb(null, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), ""));
      return child as any;
    }

    queueMicrotask(() => cb(new Error("Unexpected execFile call"), "", ""));
    return child as any;
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ffmpeg-media: probe", () => {
  it("parses mp4 h264/aac with chapters, tags, and fps", async () => {
    const fixture = loadFixture("mp4-h264-aac.json");
    const execFile = makeExecFileMock({ ffprobe: { "sample.mp4": fixture } });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
      platform: "win32",
    });

    const probe = await media.probe("C:\\videos\\sample.mp4");
    expect("error" in probe).toBe(false);
    if ("error" in probe) return;

    expect(probe.duration).toBeCloseTo(125.5, 2);
    expect(probe.formatName).toBe("mov,mp4,m4a,3gp,3g2,mj2");
    expect(probe.hasCover).toBe(false);
    expect(probe.video).toHaveLength(1);
    expect(probe.video[0]).toMatchObject({
      index: 0,
      codec: "h264",
      width: 1920,
      height: 1080,
      profile: "High",
      pixFmt: "yuv420p",
    });
    expect(probe.video[0]!.fps).toBeCloseTo(24000 / 1001, 3);
    expect(probe.audio).toEqual([
      { index: 1, codec: "aac", channels: 2, language: "eng", title: "Stereo", default: true },
    ]);
    expect(probe.chapters).toEqual([{ start: 0, end: 60, title: "Intro" }]);
    expect(probe.tags).toEqual({ title: "Sample Video", artist: "UniView" });

    // Verify exact ffprobe flags and no shell
    const [bin, args, opts] = execFile.mock.calls[0]!;
    expect(bin).toBe("/bin/ffprobe");
    expect(opts.shell).not.toBe(true);
    expect(args).toEqual(
      expect.arrayContaining([
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        "-show_chapters",
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        EXPECTED_FORMAT_WHITELIST,
        "-i",
      ])
    );
    const inputIdx = args.indexOf("-i");
    const formatWlIdx = args.indexOf("-format_whitelist");
    const protoWlIdx = args.indexOf("-protocol_whitelist");
    expect(formatWlIdx).toBeGreaterThanOrEqual(0);
    expect(formatWlIdx).toBeLessThan(inputIdx);
    expect(protoWlIdx).toBeGreaterThanOrEqual(0);
    expect(protoWlIdx).toBeLessThan(inputIdx);
    const demuxerList = (args[formatWlIdx + 1] as string).split(",");
    for (const banned of BANNED_DEMUXERS) {
      expect(demuxerList).not.toContain(banned);
    }
    const inputArg = args[inputIdx + 1]!;
    expect(inputArg.startsWith("file:")).toBe(true);
    expect(path.isAbsolute(inputArg.slice(5))).toBe(true);
  });

  it("separates attached_pic cover art from video streams in flac-with-cover", async () => {
    const fixture = loadFixture("flac-with-cover.json");
    const execFile = makeExecFileMock({ ffprobe: { "track.flac": fixture } });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
    });

    const probe = await media.probe("/music/track.flac");
    expect("error" in probe).toBe(false);
    if ("error" in probe) return;

    expect(probe.hasCover).toBe(true);
    expect(probe.video).toEqual([]);
    expect(probe.audio).toHaveLength(1);
    expect(probe.audio[0]!.codec).toBe("flac");
    expect(probe.tags).toEqual({
      title: "Midnight Signal",
      artist: "Analog Ensemble",
      album: "Test Tones",
    });
  });

  it("parses mkv multi-audio and text/bitmap subtitles", async () => {
    const fixture = loadFixture("mkv-h264-ac3.json");
    const execFile = makeExecFileMock({ ffprobe: { "movie.mkv": fixture } });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
    });

    const probe = await media.probe("/videos/movie.mkv");
    expect("error" in probe).toBe(false);
    if ("error" in probe) return;

    expect(probe.audio).toHaveLength(2);
    expect(probe.audio[0]).toMatchObject({ index: 1, codec: "ac3", channels: 6, default: true });
    expect(probe.audio[1]).toMatchObject({ index: 2, codec: "aac", channels: 2, default: false });
    expect(probe.subtitles).toEqual([
      { index: 3, codec: "subrip", language: "eng", title: "English SRT", forced: false, default: true, bitmap: false },
      { index: 4, codec: "hdmv_pgs_subtitle", language: "eng", title: "English PGS", forced: true, default: false, bitmap: true },
    ]);
  });

  it("refuses hls, concat, dash, and other disallowed input formats", async () => {
    const hlsFixture = loadFixture("hls-playlist.json");
    const concatFixture = { ...hlsFixture, format: { format_name: "concat", duration: "10" } };
    const ffconcatFixture = { ...hlsFixture, format: { format_name: "ffconcat", duration: "10" } };
    const dashFixture = { ...hlsFixture, format: { format_name: "dash", duration: "10" } };
    const execFile = makeExecFileMock({
      ffprobe: {
        "playlist.m3u8": hlsFixture,
        "list.concat": concatFixture,
        "list.ffconcat": ffconcatFixture,
        "manifest.mpd": dashFixture,
      },
    });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
    });

    for (const file of ["/tmp/playlist.m3u8", "/tmp/list.concat", "/tmp/list.ffconcat", "/tmp/manifest.mpd"]) {
      const res = await media.probe(file);
      expect(res).toEqual({ error: expect.any(String) });
    }
  });

  it("times out probe after 15 seconds and returns an error object", async () => {
    vi.useFakeTimers();
    const execFile = makeExecFileMock({ hang: true });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
    });

    const p = media.probe("/videos/stuck.mp4");
    await vi.advanceTimersByTimeAsync(15_000);
    const res = await p;
    expect(res).toEqual({ error: expect.stringMatching(/timed out/i) });
    const child = execFile.mock.results[0]!.value;
    expect(child.kill).toHaveBeenCalled();
  });
});

describe("ffmpeg-media: planPlayback & encoders", () => {
  async function probeFrom(name: string) {
    const fixture = loadFixture(name);
    const execFile = makeExecFileMock({ ffprobe: { media: fixture } });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
    });
    const res = await media.probe("/tmp/media");
    if ("error" in res) throw new Error(res.error);
    return res;
  }

  it("plans direct for mp4 h264/aac, webm vp9/opus, and flac with cover", async () => {
    const mp4 = await probeFrom("mp4-h264-aac.json");
    expect(planPlayback(mp4, DEFAULT_CAPS)).toEqual({
      mode: "direct",
      container: "mp4",
      video: "copy",
      audio: "copy",
    });

    const webm = await probeFrom("webm-vp9-opus.json");
    expect(planPlayback(webm, DEFAULT_CAPS)).toEqual({
      mode: "direct",
      container: "webm",
      video: "copy",
      audio: "copy",
    });

    const flac = await probeFrom("flac-with-cover.json");
    expect(planPlayback(flac, DEFAULT_CAPS)).toEqual({
      mode: "direct",
      container: "mp4",
      video: null,
      audio: "copy",
    });
  });

  it("plans remux for mkv h264/ac3 converting ac3 audio to aac", async () => {
    const mkv = await probeFrom("mkv-h264-ac3.json");
    expect(planPlayback(mkv, DEFAULT_CAPS)).toEqual({
      mode: "remux",
      container: "mp4",
      video: "copy",
      audio: "aac",
    });
  });

  it("plans transcode for avi xvid/mp3 and mkv hevc 10-bit when hevc is unsupported, remux when hevc is supported", async () => {
    const avi = await probeFrom("avi-xvid-mp3.json");
    expect(planPlayback(avi, DEFAULT_CAPS, { encoders: ["libvpx-vp9", "libopus"], platform: "win32" })).toEqual({
      mode: "transcode",
      container: "webm",
      video: "libvpx-vp9",
      audio: "opus",
    });

    const hevc = await probeFrom("mkv-hevc-10bit.json");
    expect(planPlayback(hevc, { ...DEFAULT_CAPS, hevc: false }, { encoders: ["libvpx-vp9"], platform: "win32" })).toEqual({
      mode: "transcode",
      container: "webm",
      video: "libvpx-vp9",
      audio: "opus",
    });

    expect(planPlayback(hevc, { ...DEFAULT_CAPS, hevc: true })).toEqual({
      mode: "remux",
      container: "mp4",
      video: "copy",
      audio: "copy",
    });
  });

  it("respects encoder preference order (default with darwin override), includes libopenh264, and falls back to libvpx-vp9", async () => {
    const avi = await probeFrom("avi-xvid-mp3.json");

    expect(
      planPlayback(avi, DEFAULT_CAPS, {
        encoders: ["libvpx-vp9", "libopenh264", "h264_mf", "h264_amf", "h264_qsv", "h264_nvenc"],
        platform: "win32",
      })
    ).toEqual({ mode: "transcode", container: "mp4", video: "h264_nvenc", audio: "copy" });

    expect(
      planPlayback(avi, DEFAULT_CAPS, {
        encoders: ["libvpx-vp9", "libopenh264", "h264_mf", "h264_amf", "h264_qsv"],
        platform: "win32",
      })
    ).toEqual({ mode: "transcode", container: "mp4", video: "h264_qsv", audio: "copy" });

    expect(
      planPlayback(avi, DEFAULT_CAPS, {
        encoders: ["libvpx-vp9", "libopenh264", "h264_mf", "h264_amf"],
        platform: "win32",
      })
    ).toEqual({ mode: "transcode", container: "mp4", video: "h264_amf", audio: "copy" });

    expect(
      planPlayback(avi, DEFAULT_CAPS, {
        encoders: ["libvpx-vp9", "libopenh264", "h264_mf", "h264_videotoolbox"],
        platform: "win32",
      })
    ).toEqual({ mode: "transcode", container: "mp4", video: "h264_mf", audio: "copy" });

    expect(
      planPlayback(avi, DEFAULT_CAPS, {
        encoders: ["libvpx-vp9", "libopenh264"],
        platform: "win32",
      })
    ).toEqual({ mode: "transcode", container: "mp4", video: "libopenh264", audio: "copy" });

    expect(
      planPlayback(avi, DEFAULT_CAPS, {
        encoders: ["libvpx-vp9", "libopenh264"],
        platform: "linux",
      })
    ).toEqual({ mode: "transcode", container: "mp4", video: "libopenh264", audio: "copy" });

    expect(
      planPlayback(avi, DEFAULT_CAPS, {
        encoders: ["libvpx-vp9", "libopenh264", "h264_mf", "h264_videotoolbox"],
        platform: "darwin",
      })
    ).toEqual({ mode: "transcode", container: "mp4", video: "h264_videotoolbox", audio: "copy" });

    expect(
      planPlayback(avi, DEFAULT_CAPS, {
        encoders: ["libvpx-vp9", "libopenh264", "h264_nvenc"],
        platform: "darwin",
      })
    ).toEqual({ mode: "transcode", container: "mp4", video: "libopenh264", audio: "copy" });

    expect(
      planPlayback(avi, { ...DEFAULT_CAPS, mp4: false }, {
        encoders: ["libopenh264", "libvpx-vp9", "libopus"],
        platform: "win32",
      })
    ).toEqual({ mode: "transcode", container: "webm", video: "libvpx-vp9", audio: "opus" });

    expect(
      planPlayback(avi, DEFAULT_CAPS, {
        encoders: ["libvpx-vp9", "libopus"],
        platform: "win32",
      })
    ).toEqual({ mode: "transcode", container: "webm", video: "libvpx-vp9", audio: "opus" });
  });

  it("returns unsupported when no reported encoder matches and stream() refuses unsupported plans", async () => {
    const avi = await probeFrom("avi-xvid-mp3.json");

    const emptyEncodersPlan = planPlayback(avi, DEFAULT_CAPS, { encoders: [], platform: "win32" });
    expect(emptyEncodersPlan).toEqual({ mode: "unsupported", reason: expect.any(String) });

    const missingEncodersPlan = planPlayback(avi, DEFAULT_CAPS, { platform: "win32" });
    expect(missingEncodersPlan).toEqual({ mode: "unsupported", reason: expect.any(String) });

    const mismatchCapsPlan = planPlayback(
      avi,
      { ...DEFAULT_CAPS, mp4: false, webm: true },
      { encoders: ["libopenh264"], platform: "win32" }
    );
    expect(mismatchCapsPlan).toEqual({ mode: "unsupported", reason: expect.any(String) });

    const spawn = vi.fn();
    const execFile = makeExecFileMock({ encodersOutput: "Encoders:\n ------\n" });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: spawn as any,
      platform: "win32",
    });

    await media.encoders();
    const mediaPlan = media.planPlayback(avi, DEFAULT_CAPS);
    expect(mediaPlan).toEqual({ mode: "unsupported", reason: expect.any(String) });

    const handle = media.stream("C:\\videos\\old.avi", { plan: mediaPlan });
    const err = await new Promise<Error>((resolve) => {
      handle.stream.on("error", resolve);
    });
    expect(err.message.length).toBeGreaterThan(0);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("parses and caches encoders() once", async () => {
    const encodersOutput = [
      "Encoders:",
      " V..... = Video",
      " ------",
      " V....D h264_nvenc           NVIDIA NVENC H.264 encoder",
      " V..... h264_mf              H264 via MediaFoundation",
      " V....D libvpx-vp9           libvpx VP9",
      " A....D aac                  AAC (Advanced Audio Coding)",
      " A....D libopus              libopus Opus",
    ].join("\n");

    const execFile = makeExecFileMock({ encodersOutput });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
      platform: "win32",
    });

    const first = await media.encoders();
    const second = await media.encoders();
    expect(first).toEqual(["h264_nvenc", "h264_mf", "libvpx-vp9", "aac", "libopus"]);
    expect(second).toEqual(first);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0]![1]).toEqual(["-hide_banner", "-encoders"]);
  });
});

describe("ffmpeg-media: stream & process management", () => {
  it("builds exact remux args with file: prefix, whitelist, -ss, audio mapping, and fMP4 flags", () => {
    const spawned: ReturnType<typeof makeFakeChild>[] = [];
    const spawn = vi.fn((_bin: string, _args: string[], opts: any) => {
      expect(opts?.shell).not.toBe(true);
      const child = makeFakeChild();
      spawned.push(child);
      return child as any;
    });

    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: vi.fn() as any,
      spawn: spawn as any,
      platform: "win32",
    });

    const res = media.stream("C:\\media\\movie.mkv", {
      start: 42.5,
      audioIndex: 2,
      plan: { mode: "remux", container: "mp4", video: "copy", audio: "aac" },
    });

    expect(res.contentType).toBe("video/mp4");
    expect(spawn).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = spawn.mock.calls[0]!;
    expect(bin).toBe("/bin/ffmpeg");
    expect(opts.shell).not.toBe(true);
    expect(args).toEqual([
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      EXPECTED_FORMAT_WHITELIST,
      "-ss",
      "42.5",
      "-i",
      `file:${path.resolve("C:\\media\\movie.mkv")}`,
      "-map",
      "0:v:0",
      "-map",
      "0:2",
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-ac",
      "2",
      "-f",
      "mp4",
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof",
      "pipe:1",
    ]);

    res.kill();
    expect(spawned[0]!.kill).toHaveBeenCalled();
  });

  it("builds exact software vp9 transcode args with scale <= 1920 and yuv420p", () => {
    const spawn = vi.fn((_bin: string, _args: string[], opts: any) => {
      expect(opts?.shell).not.toBe(true);
      return makeFakeChild() as any;
    });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: vi.fn() as any,
      spawn: spawn as any,
    });

    const res = media.stream("/videos/uhd.mkv", {
      start: 0,
      plan: { mode: "transcode", container: "webm", video: "libvpx-vp9", audio: "opus" },
    });

    expect(res.contentType).toBe("video/webm");
    const args = spawn.mock.calls[0]![1] as string[];
    expect(args).not.toContain("-ss");
    expect(args).toContain("-deadline");
    expect(args).toContain("realtime");
    expect(args).toContain("-cpu-used");
    expect(args).toContain("8");
    expect(args).toContain("-row-mt");
    expect(args).toContain("1");
    expect(args).toContain("-pix_fmt");
    expect(args).toContain("yuv420p");
    expect(args).toContain("-vf");
    const vfValue = args[args.indexOf("-vf") + 1]!;
    expect(vfValue).toContain("1920");
    expect(args).toContain("libopus");
    expect(args).toContain("webm");
    expect(args[args.length - 1]).toBe("pipe:1");
  });

  it("builds libopenh264 software transcode args into fragmented mp4 with scale <= 1920 and yuv420p", () => {
    const spawn = vi.fn((_bin: string, _args: string[], opts: any) => {
      expect(opts?.shell).not.toBe(true);
      return makeFakeChild() as any;
    });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: vi.fn() as any,
      spawn: spawn as any,
    });

    const res = media.stream("/videos/uhd.avi", {
      start: 0,
      plan: { mode: "transcode", container: "mp4", video: "libopenh264", audio: "copy" },
    });

    expect(res.contentType).toBe("video/mp4");
    const args = spawn.mock.calls[0]![1] as string[];
    expect(args).toContain("libopenh264");
    expect(args).toContain("-pix_fmt");
    expect(args).toContain("yuv420p");
    expect(args).toContain("-vf");
    expect(args[args.indexOf("-vf") + 1]).toContain("1920");
    expect(args).toContain("frag_keyframe+empty_moov+default_base_moof");
    expect(args[args.length - 1]).toBe("pipe:1");
  });

  it("kills previous stream on the same path, enforces maxProcesses, and killAll terminates all", async () => {
    const procs: ReturnType<typeof makeFakeChild>[] = [];
    const spawn = vi.fn(() => {
      const c = makeFakeChild();
      procs.push(c);
      return c as any;
    });

    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: vi.fn() as any,
      spawn: spawn as any,
      maxProcesses: 2,
      platform: "win32",
    });

    const plan = { mode: "remux" as const, container: "mp4" as const, video: "copy" as const, audio: "copy" as const };
    media.stream("C:\\a.mkv", { plan });
    media.stream("C:\\a.mkv", { start: 10, plan }); // same path kills first
    expect(procs[0]!.kill).toHaveBeenCalledTimes(1);

    media.stream("C:\\b.mkv", { plan }); // now 2 active (a.mkv #2 and b.mkv)
    expect(spawn).toHaveBeenCalledTimes(3);

    // 3rd distinct concurrent stream exceeds maxProcesses=2
    const overflow = media.stream("C:\\c.mkv", { plan });
    const err = await new Promise<Error>((resolve) => {
      overflow.stream.on("error", resolve);
    });
    expect(err.message).toMatch(/concurrent|max|too many/i);
    expect(spawn).toHaveBeenCalledTimes(3);

    media.killAll();
    expect(procs[1]!.kill).toHaveBeenCalled();
    expect(procs[2]!.kill).toHaveBeenCalled();
  });

  it("enforces maxProcesses across stream, probe, and extractSubtitle", async () => {
    const spawn = vi.fn(() => makeFakeChild() as any);
    const execProcs: ReturnType<typeof makeAsyncCloseChild>[] = [];
    const execFile = vi.fn(() => {
      const c = makeAsyncCloseChild();
      execProcs.push(c);
      return c as any;
    });

    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: spawn as any,
      maxProcesses: 2,
      platform: "win32",
    });

    const plan = { mode: "remux" as const, container: "mp4" as const, video: "copy" as const, audio: "copy" as const };
    const s1 = media.stream("C:\\one.mkv", { plan });
    const s2 = media.stream("C:\\two.mkv", { plan });

    // Both probe() and extractSubtitle() must be refused while maxProcesses slots are full
    const probeRefused = await media.probe("C:\\three.mkv");
    expect(probeRefused).toEqual({ error: expect.stringMatching(/concurrent|max|too many/i) });
    const subRefused = await media.extractSubtitle("C:\\three.mkv", 2);
    expect(subRefused).toEqual({ error: expect.stringMatching(/concurrent|max|too many/i) });
    expect(execFile).not.toHaveBeenCalled();

    // Free all stream slots, then occupy maxProcesses slots with hanging probe + extractSubtitle
    s1.kill();
    s2.kill();

    vi.useFakeTimers();
    const p1 = media.probe("C:\\p1.mkv");
    const p2 = media.extractSubtitle("C:\\p2.mkv", 2);
    expect(execFile).toHaveBeenCalledTimes(2);

    // 3rd call (probe, extractSubtitle, or stream) is refused
    expect(await media.probe("C:\\p3.mkv")).toEqual({
      error: expect.stringMatching(/concurrent|max|too many/i),
    });
    expect(await media.extractSubtitle("C:\\p3.mkv", 2)).toEqual({
      error: expect.stringMatching(/concurrent|max|too many/i),
    });
    const blockedStream = media.stream("C:\\p3.mkv", { plan });
    const streamErr = await new Promise<Error>((resolve) => {
      blockedStream.stream.on("error", resolve);
    });
    expect(streamErr.message).toMatch(/concurrent|max|too many/i);
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenCalledTimes(2);

    // Clean up pending execFile promises via timeout + close
    await vi.advanceTimersByTimeAsync(60_000);
    execProcs.forEach((c) => c.emit("close", null, "SIGTERM"));
    await Promise.all([p1, p2]);
  });

  it("keeps killed children counted in maxProcesses until their close event (replacement, direct kill, and timeout)", async () => {
    const procs: ReturnType<typeof makeAsyncCloseChild>[] = [];
    const spawn = vi.fn(() => {
      const c = makeAsyncCloseChild();
      procs.push(c);
      return c as any;
    });
    const execProcs: ReturnType<typeof makeAsyncCloseChild>[] = [];
    const execFile = vi.fn(() => {
      const c = makeAsyncCloseChild();
      execProcs.push(c);
      return c as any;
    });

    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: spawn as any,
      maxProcesses: 2,
      platform: "win32",
    });

    const plan = { mode: "remux" as const, container: "mp4" as const, video: "copy" as const, audio: "copy" as const };

    // 1. Stream replacement: killed child #0 stays counted until it emits 'close'
    media.stream("C:\\a.mkv", { plan }); // procs[0] -> active=1
    const h2 = media.stream("C:\\a.mkv", { start: 10, plan }); // kills procs[0] (no close yet), spawns procs[1] -> active=2
    expect(procs[0]!.kill).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(2);

    // While procs[0] has not emitted 'close', maxProcesses=2 is still full
    const overflowStream = media.stream("C:\\b.mkv", { plan });
    const overflowErr = await new Promise<Error>((resolve) => {
      overflowStream.stream.on("error", resolve);
    });
    expect(overflowErr.message).toMatch(/concurrent|max|too many/i);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(await media.probe("C:\\b.mkv")).toEqual({
      error: expect.stringMatching(/concurrent|max|too many/i),
    });

    // Once procs[0] emits 'close', active drops to 1 and b.mkv succeeds
    procs[0]!.emit("close", null, "SIGTERM");
    const h3 = media.stream("C:\\b.mkv", { plan }); // procs[2] -> active=2
    expect(spawn).toHaveBeenCalledTimes(3);

    // 2. Direct kill(): killed child stays counted until 'close'
    h2.kill();
    expect(procs[1]!.kill).toHaveBeenCalledTimes(1);
    const stillBlocked = media.stream("C:\\c.mkv", { plan });
    const blockedErr = await new Promise<Error>((resolve) => {
      stillBlocked.stream.on("error", resolve);
    });
    expect(blockedErr.message).toMatch(/concurrent|max|too many/i);
    expect(spawn).toHaveBeenCalledTimes(3);

    procs[1]!.emit("close", null, "SIGTERM");
    h3.kill();
    procs[2]!.emit("close", null, "SIGTERM");

    // 3. Timed-out probe child stays counted until 'close'
    vi.useFakeTimers();
    const timedProbe = media.probe("C:\\slow.mkv"); // execProcs[0] -> active=1
    const activeStream = media.stream("C:\\d.mkv", { plan }); // procs[3] -> active=2
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await timedProbe).toEqual({ error: expect.stringMatching(/timed out/i) });
    expect(execProcs[0]!.kill).toHaveBeenCalledTimes(1);

    // Still counted until execProcs[0] emits 'close'
    expect(await media.extractSubtitle("C:\\d.mkv", 2)).toEqual({
      error: expect.stringMatching(/concurrent|max|too many/i),
    });
    execProcs[0]!.emit("close", null, "SIGTERM");

    // Now slot is free; clean up activeStream
    activeStream.kill();
    procs[3]!.emit("close", null, "SIGTERM");
    const okStream = media.stream("C:\\e.mkv", { plan });
    expect(spawn).toHaveBeenCalledTimes(5);
    okStream.kill();
    procs[4]!.emit("close", null, "SIGTERM");
  });

  it("truncates stderr to the last 64 KB on stream failure", async () => {
    const child = makeFakeChild();
    const spawn = vi.fn(() => child as any);
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: vi.fn() as any,
      spawn: spawn as any,
    });

    const { stream } = media.stream("/videos/bad.mkv", {
      plan: { mode: "remux", container: "mp4", video: "copy", audio: "copy" },
    });

    const errPromise = new Promise<Error>((resolve) => stream.on("error", resolve));
    child.stderr.write("A".repeat(80_000) + "FINAL_TAIL_ERROR");
    child.emit("close", 1, null);

    const err = await errPromise;
    expect(err.message.length).toBeLessThanOrEqual(65_536 + 64);
    expect(err.message).toContain("FINAL_TAIL_ERROR");
  });
});

describe("ffmpeg-media: extractSubtitle", () => {
  it("extracts text subtitle as WebVTT with exact args", async () => {
    const execFile = makeExecFileMock({ subtitleOutput: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHi\n" });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
    });

    const res = await media.extractSubtitle("/videos/movie.mkv", 3);
    expect(res).toEqual({ vtt: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHi\n" });
    const [bin, args, opts] = execFile.mock.calls[0]!;
    expect(bin).toBe("/bin/ffmpeg");
    expect(opts.shell).not.toBe(true);
    expect(args).toEqual([
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      EXPECTED_FORMAT_WHITELIST,
      "-i",
      `file:${path.resolve("/videos/movie.mkv")}`,
      "-map",
      "0:3",
      "-f",
      "webvtt",
      "pipe:1",
    ]);
  });

  it("refuses bitmap subtitles both via codec hint and via ffmpeg bitmap error", async () => {
    const execFile = makeExecFileMock({
      subtitleError: { stderr: "Subtitle encoding currently only possible from text to text or bitmap to bitmap" },
    });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
    });

    const byHint = await media.extractSubtitle("/videos/movie.mkv", 4, { codec: "hdmv_pgs_subtitle" });
    expect(byHint).toEqual({ error: "Picture-based subtitles are not supported yet." });
    expect(execFile).not.toHaveBeenCalled();

    const byStderr = await media.extractSubtitle("/videos/movie.mkv", 4);
    expect(byStderr).toEqual({ error: "Picture-based subtitles are not supported yet." });
  });

  it("times out subtitle extraction after 60 seconds", async () => {
    vi.useFakeTimers();
    const execFile = makeExecFileMock({ hang: true });
    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
    });

    const p = media.extractSubtitle("/videos/movie.mkv", 3);
    await vi.advanceTimersByTimeAsync(60_000);
    const res = await p;
    expect(res).toEqual({ error: expect.stringMatching(/timed out/i) });
  });
});

describe("ffmpeg-media: cover & whitelist invariant", () => {
  it("extracts cover art as a jpeg data URL with -format_whitelist before -i and binary buffer encoding", async () => {
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const execFile = vi.fn((_bin: string, _args: string[], opts: any, cb: any) => {
      expect(opts?.encoding).toBe("buffer");
      expect(opts?.maxBuffer).toBe(512 * 1024);
      expect(opts?.shell).not.toBe(true);
      queueMicrotask(() => cb(null, jpegBytes, Buffer.alloc(0)));
      return { kill: vi.fn() } as any;
    });

    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: vi.fn() as any,
    });

    const res = await (media as any).cover("/music/track.flac");
    expect(res).toEqual({ dataUrl: `data:image/jpeg;base64,${jpegBytes.toString("base64")}` });

    const [bin, args] = execFile.mock.calls[0]!;
    expect(bin).toBe("/bin/ffmpeg");
    const inputIdx = args.indexOf("-i");
    const formatWlIdx = args.indexOf("-format_whitelist");
    const protoWlIdx = args.indexOf("-protocol_whitelist");
    expect(formatWlIdx).toBeGreaterThanOrEqual(0);
    expect(formatWlIdx).toBeLessThan(inputIdx);
    expect(args[formatWlIdx + 1]).toBe(EXPECTED_FORMAT_WHITELIST);
    expect(protoWlIdx).toBeGreaterThanOrEqual(0);
    expect(protoWlIdx).toBeLessThan(inputIdx);
    expect(args[protoWlIdx + 1]).toBe("file,pipe");
    expect(args[inputIdx + 1]).toBe(`file:${path.resolve("/music/track.flac")}`);
  });

  it("enforces maxProcesses and 512 KB dataUrl cap on cover()", async () => {
    const oversized = Buffer.alloc(400_000, 0xab);
    const execFile = vi.fn((_bin: string, _args: string[], _opts: any, cb: any) => {
      queueMicrotask(() => cb(null, oversized, Buffer.alloc(0)));
      return { kill: vi.fn() } as any;
    });
    const spawn = vi.fn(() => makeFakeChild() as any);

    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: execFile as any,
      spawn: spawn as any,
      maxProcesses: 1,
    });

    const tooBig = await (media as any).cover("/music/big.flac");
    expect(tooBig).toEqual({ error: expect.stringMatching(/512|limit|size/i) });

    const stream = media.stream("/videos/a.mkv", {
      plan: { mode: "remux", container: "mp4", video: "copy", audio: "copy" },
    });
    const refused = await (media as any).cover("/music/track.flac");
    expect(refused).toEqual({ error: expect.stringMatching(/concurrent|max|too many/i) });
    stream.kill();
  });

  it("includes -format_whitelist and -protocol_whitelist before -i on every ffmpeg/ffprobe invocation that takes an input", async () => {
    const invocations: { bin: string; args: string[] }[] = [];
    const execFile = makeExecFileMock({
      ffprobe: { "clip.mkv": loadFixture("mkv-h264-ac3.json") },
      encodersOutput: "",
    });
    const spyExec = vi.fn((bin: string, args: string[], opts: any, cb: any) => {
      invocations.push({ bin, args });
      return execFile(bin, args, opts, cb);
    });
    const spySpawn = vi.fn((bin: string, args: string[]) => {
      invocations.push({ bin, args });
      return makeFakeChild() as any;
    });

    const media = createFfmpegMedia({
      ffmpegPath: "/bin/ffmpeg",
      ffprobePath: "/bin/ffprobe",
      execFile: spyExec as any,
      spawn: spySpawn as any,
    });

    await media.probe("/videos/clip.mkv");
    await media.extractSubtitle("/videos/clip.mkv", 3);
    await (media as any).cover("/music/track.flac");
    const h = media.stream("/videos/clip.mkv", {
      start: 5,
      plan: { mode: "remux", container: "mp4", video: "copy", audio: "aac" },
    });
    h.kill();

    expect(invocations.length).toBe(4);
    for (const { bin, args } of invocations) {
      const inputIdx = args.indexOf("-i");
      expect(inputIdx, `${bin} invocation missing -i`).toBeGreaterThan(-1);
      const formatWlIdx = args.indexOf("-format_whitelist");
      const protoWlIdx = args.indexOf("-protocol_whitelist");
      expect(formatWlIdx, `${bin} missing -format_whitelist`).toBeGreaterThanOrEqual(0);
      expect(formatWlIdx, `${bin} -format_whitelist must precede -i`).toBeLessThan(inputIdx);
      expect(args[formatWlIdx + 1]).toBe(EXPECTED_FORMAT_WHITELIST);
      expect(protoWlIdx, `${bin} missing -protocol_whitelist`).toBeGreaterThanOrEqual(0);
      expect(protoWlIdx, `${bin} -protocol_whitelist must precede -i`).toBeLessThan(inputIdx);
      expect(args[protoWlIdx + 1]).toBe("file,pipe");
    }
  });
});

describe.skipIf(!hasRealFfmpeg)("ffmpeg-media: real FFmpeg smoke test", () => {
  it("generates a 2s clip, probes it, remuxes it, and transcodes it", async () => {
    const workDir = fs.mkdtempSync(path.join(tmpBase(), "ffmpeg-smoke-"));
    const srcMkv = path.join(workDir, "testsrc.mkv");

    try {
      await new Promise<void>((resolve, reject) => {
        nodeExecFile(
          realFfmpegExe,
          [
            "-y",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=2:size=320x240:rate=24",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2",
            "-c:v",
            "libvpx-vp9",
            "-deadline",
            "realtime",
            "-cpu-used",
            "8",
            "-c:a",
            "aac",
            srcMkv,
          ],
          (err) => (err ? reject(err) : resolve())
        );
      });

      const media = createFfmpegMedia({
        ffmpegPath: realFfmpegExe,
        ffprobePath: realFfprobeExe,
        execFile: nodeExecFile,
        spawn: nodeSpawn,
        platform: process.platform,
      });

      const probe = await media.probe(srcMkv);
      expect("error" in probe).toBe(false);
      if ("error" in probe) return;
      expect(probe.duration).toBeGreaterThan(1.5);
      expect(probe.video[0]?.codec).toBe("vp9");
      expect(probe.audio[0]?.codec).toBe("aac");

      const encs = await media.encoders();
      expect(encs).toContain("libopenh264");
      expect(encs).toContain("libvpx-vp9");

      // Remux vp9+aac MKV into fragmented MP4
      const remuxPlan = planPlayback(probe, DEFAULT_CAPS, { encoders: encs });
      expect(remuxPlan).toEqual({
        mode: "remux",
        container: "mp4",
        video: "copy",
        audio: "copy",
      });

      const remux = media.stream(srcMkv, { plan: remuxPlan });
      const remuxChunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        remux.stream.on("data", (c: Buffer) => remuxChunks.push(c));
        remux.stream.on("end", resolve);
        remux.stream.on("error", reject);
      });
      const mp4Bytes = Buffer.concat(remuxChunks);
      expect(mp4Bytes.length).toBeGreaterThan(1000);
      expect(mp4Bytes.subarray(4, 8).toString("ascii")).toBe("ftyp");

      // Software transcode via libopenh264 into fragmented MP4 when vp9 is unsupported
      const h264TranscodePlan = planPlayback(probe, { ...DEFAULT_CAPS, vp9: false }, { encoders: ["libopenh264", "libvpx-vp9"] });
      expect(h264TranscodePlan).toEqual({
        mode: "transcode",
        container: "mp4",
        video: "libopenh264",
        audio: "copy",
      });

      const h264Trans = media.stream(srcMkv, { plan: h264TranscodePlan });
      const h264Chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        h264Trans.stream.on("data", (c: Buffer) => h264Chunks.push(c));
        h264Trans.stream.on("end", resolve);
        h264Trans.stream.on("error", reject);
      });
      const h264Mp4Bytes = Buffer.concat(h264Chunks);
      expect(h264Mp4Bytes.length).toBeGreaterThan(1000);
      expect(h264Mp4Bytes.subarray(4, 8).toString("ascii")).toBe("ftyp");

      // Transcode via libvpx-vp9 into WebM when vp9 is unsupported by renderer and only libvpx-vp9 is available
      const transcodePlan = planPlayback(probe, { ...DEFAULT_CAPS, vp9: false }, { encoders: ["libvpx-vp9"] });
      expect(transcodePlan).toMatchObject({ mode: "transcode", video: "libvpx-vp9" });

      const trans = media.stream(srcMkv, { plan: transcodePlan });
      const webmChunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        trans.stream.on("data", (c: Buffer) => webmChunks.push(c));
        trans.stream.on("end", resolve);
        trans.stream.on("error", reject);
      });
      const webmBytes = Buffer.concat(webmChunks);
      expect(webmBytes.length).toBeGreaterThan(1000);
      // EBML header magic bytes: 0x1A 0x45 0xDF 0xA3
      expect(webmBytes.subarray(0, 4)).toEqual(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));

      media.killAll();
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses temp .m3u8 and .ffconcat playlists without reading referenced local files", async () => {
    const workDir = fs.mkdtempSync(path.join(tmpBase(), "ffmpeg-playlist-smoke-"));
    const targetSrt = path.join(workDir, "secret.srt");
    const targetMkv = path.join(workDir, "target.mkv");
    const evilM3u8 = path.join(workDir, "evil.m3u8");
    const evilFfconcat = path.join(workDir, "evil.ffconcat");

    try {
      fs.writeFileSync(targetSrt, "1\n00:00:00,000 --> 00:00:01,000\nSECRET_SUBTITLE_TEXT\n");
      await new Promise<void>((resolve, reject) => {
        nodeExecFile(
          realFfmpegExe,
          [
            "-y",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=1:size=64x64:rate=10",
            "-i",
            targetSrt,
            "-c:v",
            "libvpx-vp9",
            "-deadline",
            "realtime",
            "-cpu-used",
            "8",
            "-c:s",
            "srt",
            targetMkv,
          ],
          (err) => (err ? reject(err) : resolve())
        );
      });

      // Both playlists point to the valid local target.mkv.
      // Without -format_whitelist before -i, ffprobe/ffmpeg open target.mkv and leak streams/subtitles.
      fs.writeFileSync(
        evilM3u8,
        `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n${targetMkv.replace(/\\/g, "/")}\n#EXT-X-ENDLIST\n`
      );
      fs.writeFileSync(evilFfconcat, "ffconcat version 1.0\nfile 'target.mkv'\n");

      const media = createFfmpegMedia({
        ffmpegPath: realFfmpegExe,
        ffprobePath: realFfprobeExe,
        execFile: nodeExecFile,
        spawn: nodeSpawn,
        platform: process.platform,
      });

      // Baseline: target.mkv itself works under the demuxer allowlist
      const targetProbe = await media.probe(targetMkv);
      expect("error" in targetProbe).toBe(false);
      const targetSub = await media.extractSubtitle(targetMkv, 1);
      expect("vtt" in targetSub && targetSub.vtt).toContain("SECRET_SUBTITLE_TEXT");

      const remuxPlan = {
        mode: "remux" as const,
        container: "mp4" as const,
        video: "copy" as const,
        audio: null,
      };

      for (const evilPath of [evilM3u8, evilFfconcat]) {
        const pRes = await media.probe(evilPath);
        expect(pRes).toEqual({ error: expect.stringMatching(/whitelist/i) });

        const sHandle = media.stream(evilPath, { plan: remuxPlan });
        const sChunks: Buffer[] = [];
        const sErr = await new Promise<Error | null>((resolve) => {
          sHandle.stream.on("data", (c: Buffer) => sChunks.push(c));
          sHandle.stream.on("error", (err) => resolve(err));
          sHandle.stream.on("end", () => resolve(null));
        });
        expect(sChunks).toHaveLength(0);
        expect(sErr).not.toBeNull();
        expect(sErr!.message).toMatch(/whitelist/i);

        const subRes = await media.extractSubtitle(evilPath, 1);
        expect(subRes).toEqual({ error: expect.stringMatching(/whitelist/i) });
      }

      media.killAll();
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }, 30_000);
});
