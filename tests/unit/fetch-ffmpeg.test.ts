import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain ESM module without types
import { SHA256, fetchFfmpeg } from "../../scripts/fetch-ffmpeg.mjs";
import { tmpBase } from "./helpers/tmp-base";

const ASSET = "test-ffmpeg.zip";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpBase(), "uniview-fetch-ffmpeg-"));
  dirs.push(dir);
  return dir;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function testZip() {
  const bytes = Buffer.from(
    zipSync({
      "ffmpeg-build/bin/ffmpeg.exe": new TextEncoder().encode("fresh-ffmpeg"),
      "ffmpeg-build/bin/ffprobe.exe": new TextEncoder().encode("fresh-ffprobe"),
    })
  );
  return { bytes, hash: sha256(bytes) };
}

function zipOf(entries: Record<string, string>) {
  const bytes = Buffer.from(
    zipSync(Object.fromEntries(Object.entries(entries).map(([name, text]) => [name, new TextEncoder().encode(text)])))
  );
  return { bytes, hash: sha256(bytes) };
}

function mockFetch(bytes: Buffer) {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
        controller.close();
      },
    }),
  }));
}

function cacheArchive(root: string, bytes: Buffer): string {
  mkdirSync(join(root, "vendor", "ffmpeg-cache"), { recursive: true });
  const archivePath = join(root, "vendor", "ffmpeg-cache", ASSET);
  writeFileSync(archivePath, bytes);
  return archivePath;
}

const exePath = (root: string) => join(root, "vendor", "ffmpeg", "win-x64", "ffmpeg.exe");

describe("fetch-ffmpeg archive verification", () => {
  it("rejects a corrupted cached archive and re-downloads it", async () => {
    const root = tempRoot();
    cacheArchive(root, Buffer.from("corrupted"));
    const { bytes, hash } = testZip();
    const fetchImpl = mockFetch(bytes);

    await fetchFfmpeg({ root, asset: ASSET, url: "https://example.invalid/ffmpeg.zip", sha256: hash, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sha256(readFileSync(join(root, "vendor", "ffmpeg-cache", ASSET)))).toBe(hash);
    expect(readFileSync(exePath(root), "utf8")).toBe("fresh-ffmpeg");
  });

  it("replaces a tampered extracted ffmpeg.exe even when the marker is intact", async () => {
    const root = tempRoot();
    const { bytes, hash } = testZip();
    cacheArchive(root, bytes);
    const destDir = join(root, "vendor", "ffmpeg", "win-x64");
    mkdirSync(destDir, { recursive: true });
    writeFileSync(join(destDir, "ffmpeg.exe"), "tampered");
    writeFileSync(join(destDir, ".sha256"), `${SHA256}\n`);
    const fetchImpl = mockFetch(bytes);

    await fetchFfmpeg({ root, asset: ASSET, sha256: hash, fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(readFileSync(exePath(root), "utf8")).toBe("fresh-ffmpeg");
    expect(readFileSync(join(destDir, ".sha256"), "utf8")).toBe(`${hash}\n`);
  });

  it("extracts once on the happy path, replacing stale files and keeping the verified archive", async () => {
    const root = tempRoot();
    const { bytes, hash } = testZip();
    const archivePath = cacheArchive(root, bytes);
    const destDir = join(root, "vendor", "ffmpeg", "win-x64");
    mkdirSync(destDir, { recursive: true });
    writeFileSync(join(destDir, "stale.dll"), "old");
    const fetchImpl = mockFetch(bytes);

    await fetchFfmpeg({ root, asset: ASSET, sha256: hash, fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(join(destDir, "stale.dll"))).toBe(false);
    expect(readFileSync(exePath(root), "utf8")).toBe("fresh-ffmpeg");
    expect(readFileSync(join(destDir, "ffprobe.exe"), "utf8")).toBe("fresh-ffprobe");
    expect(sha256(readFileSync(archivePath))).toBe(hash);
  });

  it("discards a stale file left in the PID stage directory by an interrupted run", async () => {
    const root = tempRoot();
    const { bytes, hash } = testZip();
    cacheArchive(root, bytes);
    // Same stage path the script derives from process.pid; a leftover bin/ makes findBinDir pick it.
    const staleBin = join(root, "vendor", `.stage-${process.pid}`, "extracted", "bin");
    mkdirSync(staleBin, { recursive: true });
    writeFileSync(join(staleBin, "evil.dll"), "pwned");

    await fetchFfmpeg({ root, asset: ASSET, sha256: hash, fetchImpl: mockFetch(bytes) });

    const destDir = join(root, "vendor", "ffmpeg", "win-x64");
    expect(existsSync(join(destDir, "evil.dll"))).toBe(false);
    expect(readFileSync(exePath(root), "utf8")).toBe("fresh-ffmpeg");
    expect(existsSync(join(root, "vendor", `.stage-${process.pid}`))).toBe(false);
  });

  it.each(["../escaped.txt", "ffmpeg-build/../../escaped.txt", "..\\\\escaped.txt", "C:/escaped.txt", "/escaped.txt"])(
    "refuses archive entry %s that escapes the extract directory",
    async (evil) => {
      const root = tempRoot();
      const { bytes, hash } = zipOf({
        "ffmpeg-build/bin/ffmpeg.exe": "fresh-ffmpeg",
        "ffmpeg-build/bin/ffprobe.exe": "fresh-ffprobe",
        [evil]: "pwned",
      });
      cacheArchive(root, bytes);

      await expect(fetchFfmpeg({ root, asset: ASSET, sha256: hash, fetchImpl: mockFetch(bytes) })).rejects.toThrow(
        /unsafe archive entry/
      );

      expect(existsSync(join(root, "vendor", "ffmpeg", "escaped.txt"))).toBe(false);
      expect(existsSync(exePath(root))).toBe(false);
      expect(readdirSync(join(root, "vendor"))).toEqual(["ffmpeg-cache"]);
    }
  );
});
