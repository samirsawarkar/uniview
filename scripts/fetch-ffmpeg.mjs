import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Unzip, UnzipInflate } from "fflate";

export const TAG = "autobuild-2026-12-09-12-43";
export const ASSET = "ffmpeg-n8.1.4-6-gb017be31ff-win64-lgpl-shared-8.1.zip";
export const ARCHIVE_URL = `https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/${TAG}/${ASSET}`;
export const SHA256 = "e049b54216721009e113c226bbe8f9f851fc3110d999cfe35f9dcb8099bcf15b";
const LICENSE = "LGPL-2.1+";
const BUILD_SOURCE_URL = "https://github.com/FFmpeg-Builds/FFmpeg-Builds";
const FFMPEG_SOURCE_URL = "https://ffmpeg.org/download.html";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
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

// Streams the download through SHA-256. A file that fails the check, or a failed download, is
// deleted so it can never sit in the cache pretending to be verified.
async function downloadAndVerify(fetchImpl, url, zipPath, expectedSha256) {
  const res = await fetchImpl(url, { redirect: "follow" });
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

    const actualSha256 = hash.digest("hex");
    if (actualSha256 !== expectedSha256) {
      throw new Error(`SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`);
    }
    return { bytes, sha256: actualSha256 };
  } catch (err) {
    out.destroy();
    if (!out.closed) await new Promise((resolve) => out.once("close", resolve));
    rmSync(zipPath, { force: true });
    throw err;
  }
}

// The cache holds only the pinned archive, never extracted files. A cached archive is re-hashed
// on every run; tampering deletes it and forces a fresh download.
async function ensureArchive({ root, url, asset, sha256, fetchImpl, log }) {
  const cacheDir = join(root, "vendor", "ffmpeg-cache");
  const archivePath = join(cacheDir, asset);

  if (existsSync(archivePath)) {
    const actualSha256 = await sha256File(archivePath);
    if (actualSha256 === sha256) {
      log(`Using cached ${asset} (SHA-256 verified).`);
      return archivePath;
    }
    log(`Cached ${asset} failed SHA-256 (${actualSha256}); deleting and re-downloading.`);
    rmSync(archivePath, { force: true });
  }

  mkdirSync(cacheDir, { recursive: true });
  log(`Downloading ${asset} from ${TAG}…`);
  const { bytes } = await downloadAndVerify(fetchImpl, url, archivePath, sha256);
  log(`Verified SHA-256 ${sha256} (${bytes} bytes).`);
  return archivePath;
}

// Absolute paths, drive letters and ".." segments in either slash form are refused outright, and the
// resolved path must still sit inside the extract directory. Checked per entry, before any write.
function entryPath(root, name) {
  const target = resolve(root, name);
  const unsafe = /^(?:[a-zA-Z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/;
  if (unsafe.test(name) || (target !== root && !target.startsWith(root + sep))) {
    throw new Error(`Refusing to extract unsafe archive entry: ${name}`);
  }
  return target;
}

// In-process extraction instead of PowerShell's Expand-Archive, which behaves differently on the CI
// runner (it found no bin/ for an archive whose entries carry no directory records). The archive is
// read whole (80 MB), then each entry is inflated straight to disk, so inflating never buffers the tree.
function extractArchive(zipPath, extractDir) {
  const root = resolve(extractDir);
  const unzipper = new Unzip();
  unzipper.register(UnzipInflate);
  unzipper.onfile = (file) => {
    const name = file.name.replace(/\\/g, "/");
    if (name === "" || name.endsWith("/")) return; // directory entry, created on demand below
    const target = entryPath(root, name);
    mkdirSync(dirname(target), { recursive: true });
    const fd = openSync(target, "w");
    file.ondata = (err, chunk, final) => {
      try {
        if (err) throw err;
        // ponytail: sync writes give natural backpressure; a WriteStream would need drain handling.
        if (chunk.length) writeSync(fd, chunk);
      } finally {
        if (final || err) closeSync(fd);
      }
    };
    file.start();
  };
  unzipper.push(readFileSync(zipPath), true);
}

export async function fetchFfmpeg({
  root = repoRoot,
  url = ARCHIVE_URL,
  asset = ASSET,
  sha256 = SHA256,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  const vendorBase = join(root, "vendor", "ffmpeg");
  const destDir = join(vendorBase, "win-x64");
  const archivePath = await ensureArchive({ root, url, asset, sha256, fetchImpl, log });

  // Extracted files are never reused: drop the old folder, then unpack the verified archive.
  rmSync(vendorBase, { recursive: true, force: true });
  // The stage path is derived from the PID, so a crashed run's leftovers can sit under the same
  // name after PID reuse; clear it or a stale bin/ gets copied into the installation.
  const stageDir = join(root, "vendor", `.stage-${process.pid}`);
  rmSync(stageDir, { recursive: true, force: true });
  const extractDir = join(stageDir, "extracted");
  mkdirSync(extractDir, { recursive: true });

  try {
    log(`Extracting ${asset}…`);
    extractArchive(archivePath, extractDir);

    const binDir = findBinDir(extractDir);
    if (!existsSync(join(binDir, "ffmpeg.exe")) || !existsSync(join(binDir, "ffprobe.exe"))) {
      throw new Error("Extracted bin/ directory is missing ffmpeg.exe or ffprobe.exe.");
    }

    mkdirSync(destDir, { recursive: true });
    cpSync(binDir, destDir, { recursive: true });

    const sourceText = [
      `Asset: ${asset}`,
      `Tag: ${TAG}`,
      `URL: ${url}`,
      `SHA256: ${sha256}`,
      `License: ${LICENSE}`,
      `Build scripts: ${BUILD_SOURCE_URL}`,
      `Source code: ${FFMPEG_SOURCE_URL}`,
      "",
    ].join("\n");
    writeFileSync(join(destDir, "SOURCE.txt"), sourceText, "utf8");
    // Provenance only; never used to skip verification or extraction.
    writeFileSync(join(destDir, ".sha256"), `${sha256}\n`, "utf8");

    log(`Installed FFmpeg ${TAG} to ${destDir}`);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await fetchFfmpeg();
}
