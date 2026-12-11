// Refuses to package a Windows build without the bundled LGPL FFmpeg. electron-builder copies
// vendor/ffmpeg/win-x64 into resources/ffmpeg/ (electron-builder.json, win.extraResources), and a
// missing source folder silently produces an installer whose media playback cannot work.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The file electron-builder puts at resources/ffmpeg/ffmpeg.exe in the packaged app. */
export function bundledFfmpegPath(appDir = repoRoot) {
  return join(appDir, "vendor", "ffmpeg", "win-x64", "ffmpeg.exe");
}

/** Throw when a Windows package would ship without FFmpeg. Other platforms do not bundle it. */
export function assertBundledFfmpeg(appDir = repoRoot, platform = process.platform) {
  if (platform !== "win32") return;
  const exe = bundledFfmpegPath(appDir);
  if (!existsSync(exe)) {
    throw new Error(
      `Bundled FFmpeg is missing (${exe}); the installer would have no resources/ffmpeg/ffmpeg.exe. ` +
        `Run "node scripts/fetch-ffmpeg.mjs" before packaging.`,
    );
  }
}

/** electron-builder beforePack hook (electron-builder.json): context.packager.info is the Packager. */
export default function beforePack(context) {
  assertBundledFfmpeg(
    context?.packager?.info?.appDir ?? context?.packager?.projectDir ?? repoRoot,
    context?.electronPlatformName,
  );
}
