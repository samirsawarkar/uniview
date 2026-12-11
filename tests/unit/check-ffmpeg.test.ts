import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM module without types
import beforePack, { assertBundledFfmpeg, bundledFfmpegPath } from "../../scripts/check-ffmpeg.mjs";
import { tmpBase } from "./helpers/tmp-base";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function appDir(withFfmpeg: boolean): string {
  const dir = mkdtempSync(join(tmpBase(), "uniview-check-ffmpeg-"));
  dirs.push(dir);
  if (withFfmpeg) {
    mkdirSync(join(dir, "vendor", "ffmpeg", "win-x64"), { recursive: true });
    writeFileSync(join(dir, "vendor", "ffmpeg", "win-x64", "ffmpeg.exe"), "stub");
  }
  return dir;
}

describe("bundled FFmpeg packaging guard", () => {
  it("fails a Windows package when resources/ffmpeg/ffmpeg.exe would be missing", () => {
    expect(() => assertBundledFfmpeg(appDir(false), "win32")).toThrow(/fetch-ffmpeg/);
  });

  it("allows a Windows package when the bundled exe is present", () => {
    const dir = appDir(true);
    expect(() => assertBundledFfmpeg(dir, "win32")).not.toThrow();
    expect(bundledFfmpegPath(dir)).toBe(join(dir, "vendor", "ffmpeg", "win-x64", "ffmpeg.exe"));
  });

  it("does not block non-Windows packaging, which does not bundle FFmpeg", () => {
    expect(() => assertBundledFfmpeg(appDir(false), "darwin")).not.toThrow();
  });

  it("beforePack reads the app directory from the electron-builder context", () => {
    const dir = appDir(false);
    const context = { packager: { info: { appDir: dir } }, electronPlatformName: "win32" };
    expect(() => beforePack(context)).toThrow(/fetch-ffmpeg/);
  });
});
