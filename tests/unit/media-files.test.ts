import { describe, it, expect } from "vitest";
import path from "node:path";
import { readFileSync } from "node:fs";
import {
  VIDEO_EXTS,
  AUDIO_EXTS,
  SUBTITLE_EXTS,
  IMAGE_EXTS,
  createMediaFiles,
} from "../../electron/lib/media-files.mjs";

type FakeEntry = { name: string; dir?: boolean; size?: number };
type Tree = Record<string, FakeEntry[]>;

// In-memory stand-in for node:fs/promises; only the calls createMediaFiles makes.
function fakeFs(tree: Tree, opts: { fail?: string[] } = {}) {
  const fail = new Set(opts.fail ?? []);
  const entriesOf = (dir: string): FakeEntry[] => tree[dir] ?? [];
  return {
    async readdir(dir: string) {
      if (fail.has(dir) || !(dir in tree)) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return entriesOf(dir).map((e) => ({
        name: e.name,
        isFile: () => !e.dir,
        isDirectory: () => !!e.dir,
      }));
    },
    async stat(file: string) {
      const dir = path.posix.dirname(file);
      const name = path.posix.basename(file);
      const entry = entriesOf(dir).find((e) => e.name.toLowerCase() === name.toLowerCase());
      if (!entry) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { size: entry.size ?? 0 };
    },
  };
}

const make = (tree: Tree, opts?: { fail?: string[] }) =>
  createMediaFiles({ fs: fakeFs(tree, opts), path: path.posix });

describe("media-files: extension families", () => {
  it("exports lower-case extensions without a dot", () => {
    expect(VIDEO_EXTS).toContain("mp4");
    expect(VIDEO_EXTS).toContain("mkv");
    expect(AUDIO_EXTS).toContain("flac");
    expect(SUBTITLE_EXTS).toEqual(["srt", "vtt", "ass", "ssa"]);
    for (const ext of [...VIDEO_EXTS, ...AUDIO_EXTS, ...SUBTITLE_EXTS, ...IMAGE_EXTS]) {
      expect(ext).toBe(ext.toLowerCase());
      expect(ext.startsWith(".")).toBe(false);
    }
  });

  it("lists exactly the extensions detect.ts sends to the image viewer", () => {
    const src = readFileSync(path.join(process.cwd(), "src/core/detect.ts"), "utf8");
    const decl = /const IMAGE_EXTS = new Set\(\[([^\]]*)\]\)/.exec(src);
    expect(decl).not.toBeNull();
    const detected = [...decl![1]!.matchAll(/"([a-z0-9]+)"/g)].map((m) => m[1]!);
    expect(detected.length).toBeGreaterThan(5);
    // TIFF has its own viewer and HEIC has no decoder, so both stay out of the image playlist.
    const routed = detected.filter((ext) => !["tif", "tiff", "heic"].includes(ext));
    expect([...IMAGE_EXTS].sort()).toEqual(routed.sort());
  });
});

describe("media-files: siblings", () => {
  it("returns regular files of the same family in explorer (natural) order", async () => {
    const files = make({
      videos: [
        { name: "ep10.mp4", size: 10 },
        { name: "ep2.mkv", size: 2 },
        { name: "ep1.mp4", size: 1 },
      ],
    });
    const out = await files.siblings("videos/ep2.mkv");
    expect(out).toEqual([
      { path: "videos/ep1.mp4", name: "ep1.mp4", size: 1 },
      { path: "videos/ep2.mkv", name: "ep2.mkv", size: 2 },
      { path: "videos/ep10.mp4", name: "ep10.mp4", size: 10 },
    ]);
  });

  it("keeps only the anchor's family (video anchor, audio anchor, non-media anchor)", async () => {
    const tree: Tree = {
      media: [
        { name: "clip.mp4" },
        { name: "Clip.MP4" },
        { name: "song.mp3" },
        { name: "notes.txt" },
      ],
    };
    expect((await make(tree).siblings("media/clip.mp4")).map((s) => s.name)).toEqual([
      "clip.mp4",
      "Clip.MP4",
    ]);
    expect((await make(tree).siblings("media/song.mp3")).map((s) => s.name)).toEqual(["song.mp3"]);
    expect(await make(tree).siblings("media/notes.txt")).toEqual([]);
  });

  it("supports image family siblings but leaves TIFF and HEIC out of the list", async () => {
    const tree: Tree = {
      photos: [
        { name: "a.jpg" },
        { name: "b.png" },
        { name: "c.webp" },
        { name: "d.svg" },
        { name: "e.tif" },
        { name: "f.tiff" },
        { name: "g.heic" },
        { name: "h.jfif" },
        { name: "i.pjpeg" },
        { name: "j.apng" },
        { name: "clip.mp4" },
      ],
    };
    expect((await make(tree).siblings("photos/a.jpg")).map((s) => s.name)).toEqual([
      "a.jpg",
      "b.png",
      "c.webp",
      "d.svg",
      "h.jfif",
      "i.pjpeg",
      "j.apng",
    ]);
  });

  it("skips hidden and system files, but never the anchor itself", async () => {
    const files = make({
      videos: [
        { name: ".hidden.mp4" },
        { name: "~$lock.mp4" },
        { name: "keep.mp4" },
        { name: "~$clip.mp4" },
      ],
    });
    expect((await files.siblings("videos/keep.mp4")).map((s) => s.name)).toEqual(["keep.mp4"]);
    const aroundHidden = (await files.siblings("videos/~$clip.mp4")).map((s) => s.name);
    expect(aroundHidden).toContain("~$clip.mp4");
    expect(aroundHidden).toContain("keep.mp4");
    expect(aroundHidden).not.toContain("~$lock.mp4");
    expect(aroundHidden).not.toContain(".hidden.mp4");
  });

  it("keeps the 2,000 entries nearest the anchor in sort order", async () => {
    const files: FakeEntry[] = [];
    for (let i = 1; i <= 2500; i++) files.push({ name: `a${i}.mp4` });
    const out = await make({ videos: files }).siblings("videos/a1250.mp4");
    expect(out).toHaveLength(2000);
    expect(out[0]?.name).toBe("a250.mp4");
    expect(out[1999]?.name).toBe("a2249.mp4");
    expect(out.some((s) => s.name === "a1250.mp4")).toBe(true);
  });

  it("returns [] when the folder cannot be read", async () => {
    const files = make({ videos: [{ name: "a.mp4" }] }, { fail: ["videos"] });
    expect(await files.siblings("videos/a.mp4")).toEqual([]);
  });
});

describe("media-files: sidecarSubtitles", () => {
  const tree: Tree = {
    media: [
      { name: "Movie.mkv" },
      { name: "Movie.srt" },
      { name: "Movie.en.srt" },
      { name: "Movie.ENG.forced.srt" },
      { name: "movie.es.vtt" },
      { name: "Movie.english.ass" },
      { name: "Movie.tag.ssa" },
      { name: "Other.srt" },
      { name: "Subs", dir: true },
      { name: "Subtitles", dir: true },
    ],
    "media/Subs": [
      { name: "Movie.fr.srt" },
      { name: "Other.srt" },
      { name: "Movie", dir: true },
    ],
    "media/Subtitles": [{ name: "movie.de.srt" }],
    "media/Subs/Movie": [{ name: "Movie.ja.srt" }],
  };

  it("finds folder, Subs, Subtitles and Subs/<base> sidecars, exact base first", async () => {
    const out = await make(tree).sidecarSubtitles("media/Movie.mkv");
    expect(out.map((s) => s.label)).toEqual([
      "Subtitles",
      "English",
      "English",
      "English (forced)",
      "French",
      "German",
      "Japanese",
      "Spanish",
      "tag",
    ]);
    expect(out.map((s) => s.path).sort()).toEqual(
      [
        "media/Movie.en.srt",
        "media/Movie.english.ass",
        "media/Movie.srt",
        "media/Movie.tag.ssa",
        "media/Movie.ENG.forced.srt",
        "media/Subs/Movie.fr.srt",
        "media/Subtitles/movie.de.srt",
        "media/Subs/Movie/Movie.ja.srt",
        "media/movie.es.vtt",
      ].sort(),
    );
  });

  it("maps language tags and marks forced tracks", async () => {
    const out = await make(tree).sidecarSubtitles("media/Movie.mkv");
    const byPath = new Map(out.map((s) => [s.path, s]));
    expect(byPath.get("media/Movie.en.srt")).toMatchObject({ language: "en", forced: false });
    expect(byPath.get("media/Movie.ENG.forced.srt")).toMatchObject({
      label: "English (forced)",
      language: "en",
      forced: true,
    });
    expect(byPath.get("media/movie.es.vtt")).toMatchObject({ label: "Spanish", language: "es" });
    expect(byPath.get("media/Movie.english.ass")).toMatchObject({
      label: "English",
      language: "en",
    });
    expect(byPath.get("media/Movie.tag.ssa")).toMatchObject({ label: "tag", forced: false });
    expect(byPath.get("media/Movie.tag.ssa")?.language).toBeUndefined();
    expect(byPath.get("media/Movie.srt")).toMatchObject({ label: "Subtitles", forced: false });
    expect(byPath.get("media/Movie.srt")?.language).toBeUndefined();
  });

  it("matches a base name that contains dots", async () => {
    const out = await make({
      media: [
        { name: "My.Movie.2020.1080p.mkv" },
        { name: "My.Movie.2020.1080p.en.srt" },
        { name: "My.Movie.2020.1080p.forced.srt" },
      ],
    }).sidecarSubtitles("media/My.Movie.2020.1080p.mkv");
    expect(out.map((s) => [s.path, s.label])).toEqual([
      ["media/My.Movie.2020.1080p.en.srt", "English"],
      ["media/My.Movie.2020.1080p.forced.srt", "Forced"],
    ]);
  });

  it("returns [] when the folder cannot be read", async () => {
    const files = make(tree, { fail: ["media"] });
    expect(await files.sidecarSubtitles("media/Movie.mkv")).toEqual([]);
  });
});
