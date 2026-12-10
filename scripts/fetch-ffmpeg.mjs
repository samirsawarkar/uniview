import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TAG = "autobuild-2026-12-09-12-43";
const ASSET = "ffmpeg-n8.1.4-6-gb017be31ff-win64-lgpl-shared-8.1.zip";
const URL = `https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/${TAG}/${ASSET}`;
const SHA256 = "e049b54216721009e113c226bbe8f9f851fc3110d999cfe35f9dcb8099bcf15b";
const LICENSE = "LGPL-2.1+";
const BUILD_SOURCE_URL = "https://github.com/FFmpeg-Builds/FFmpeg-Builds";
const FFMPEG_SOURCE_URL = "https://ffmpeg.org/download.html";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const vendorBase = join(root, "vendor", "ffmpeg");
const destDir = join(vendorBase, "win-x64");
const hashFile = join(destDir, ".sha256");
const sourceFile = join(destDir, "SOURCE.txt");

function isAlreadyInstalled() {
  if (
    !existsSync(join(destDir, "ffmpeg.exe")) ||
    !existsSync(join(destDir, "ffprobe.exe")) ||
    !existsSync(hashFile)
  ) {
    return false;
  }
  return readFileSync(hashFile, "utf8").trim() === SHA256;
}

function findBinDir(extractDir) {
  const directBin = join(extractDir, "bin");
  if (existsSync(directBin) && statSync(directBin).isDirectory()) return directBin;
  for (const entry of readdirSync(extractDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = join(extractDir, entry.name, "bin");
    if (existsSync(nested) && statSync(nested).isDirectory()) return nested;
  }
  throw new Error("Could not locate bin/ directory inside FFmpeg archive.");
}

async function downloadAndVerify(url, zipPath, expectedSha256) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download FFmpeg (${res.status} ${res.statusText}).`);
  }

  const hash = createHash("sha256");
  const out = createWriteStream(zipPath);
  let bytes = 0;

  try {
    for await (const chunk of res.body) {
      hash.update(chunk);
      bytes += chunk.byteLength;
      if (!out.write(chunk)) {
        await new Promise((resolve) => out.once("drain", resolve));
      }
    }
    await new Promise((resolve, reject) => {
      out.end(resolve);
      out.on("error", reject);
    });
  } catch (err) {
    out.destroy();
    throw err;
  }

  const actualSha256 = hash.digest("hex");
  if (actualSha256 !== expectedSha256) {
    throw new Error(`SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`);
  }
  return { bytes, sha256: actualSha256 };
}

async function main() {
  if (isAlreadyInstalled()) {
    console.log(`FFmpeg ${TAG} (${ASSET}) already installed and verified (${SHA256}).`);
    return;
  }

  const stageDir = join(vendorBase, `.stage-${process.pid}`);
  const zipPath = join(stageDir, ASSET);
  const extractDir = join(stageDir, "extracted");
  mkdirSync(extractDir, { recursive: true });

  try {
    console.log(`Downloading ${ASSET} from ${TAG}…`);
    const { bytes } = await downloadAndVerify(URL, zipPath, SHA256);
    console.log(`Verified SHA-256 ${SHA256} (${bytes} bytes). Extracting bin/…`);

    await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Expand-Archive -LiteralPath $env:FFMPEG_ZIP -DestinationPath $env:FFMPEG_EXTRACT -Force",
      ],
      {
        env: { ...process.env, FFMPEG_ZIP: zipPath, FFMPEG_EXTRACT: extractDir },
        windowsHide: true,
      }
    );

    const binDir = findBinDir(extractDir);
    if (!existsSync(join(binDir, "ffmpeg.exe")) || !existsSync(join(binDir, "ffprobe.exe"))) {
      throw new Error("Extracted bin/ directory is missing ffmpeg.exe or ffprobe.exe.");
    }

    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    cpSync(binDir, destDir, { recursive: true });

    const sourceText = [
      `Asset: ${ASSET}`,
      `Tag: ${TAG}`,
      `URL: ${URL}`,
      `SHA256: ${SHA256}`,
      `License: ${LICENSE}`,
      `Build scripts: ${BUILD_SOURCE_URL}`,
      `Source code: ${FFMPEG_SOURCE_URL}`,
      "",
    ].join("\n");
    writeFileSync(sourceFile, sourceText, "utf8");
    writeFileSync(hashFile, `${SHA256}\n`, "utf8");

    console.log(`Installed FFmpeg ${TAG} to ${destDir}`);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

await main();
