// Generates the Explorer fallback icons in build/filetypes/<family>.ico: a document page with a
// family colour band and a short label. Electron-builder copies build/filetypes to
// resources/filetypes, where build/installer.nsh points DefaultIcon when no previous handler
// supplies an icon.
//
//   node scripts/gen-filetype-icons.mjs
//
// Rendering reuses the Chromium canvas backend from scripts/generate-icons.mjs (Playwright,
// falling back to the project's Electron), and that script's PNG/ICO helpers. No new dependency.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { DEFAULT_PLAYWRIGHT_BROWSERS_PATH, createIco } from "./generate-icons.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(__filename), "..");
const OUT_DIR = join(ROOT, "build", "filetypes");
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const ICON_SIZES = [16, 24, 32, 48, 64, 256];

export const FILETYPE_FAMILIES = [
  { family: "pdf", label: "PDF", color: "#c62828" },
  { family: "word", label: "DOC", color: "#1a53a3" },
  { family: "sheet", label: "XLS", color: "#1e7b34" },
  { family: "slides", label: "PPT", color: "#d35400" },
  { family: "ebook", label: "EPUB", color: "#6a3d9a" },
  { family: "image", label: "IMG", color: "#00838f" },
  { family: "video", label: "VID", color: "#ad1457" },
  { family: "audio", label: "AUD", color: "#3949ab" },
  { family: "text", label: "TXT", color: "#546e7a" },
  { family: "code", label: "CODE", color: "#00796b" },
  { family: "markdown", label: "MD", color: "#283593" },
  { family: "json", label: "JSON", color: "#b26a00" },
  { family: "archive", label: "ZIP", color: "#795548" },
  { family: "font", label: "FONT", color: "#6d4c41" },
  { family: "generic", label: "FILE", color: "#607d8b" },
];

// Runs inside Chromium, so it can only use browser globals. Returns a PNG data URL.
/* eslint-disable */
export function renderFiletypeIcon(job) {
  const { size, label, color } = job;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  const pad = Math.max(1, Math.round(size * 0.04));
  const top = Math.max(1, Math.round(size * 0.02));
  const left = pad;
  const right = size - 1 - pad;
  const bottom = size - 1 - Math.max(1, Math.round(size * 0.04));
  const width = right - left;
  const height = bottom - top;
  const fold = Math.max(2, Math.round(size * 0.18));
  const border = Math.max(1, Math.round(size / 48));

  const page = () => {
    ctx.beginPath();
    ctx.moveTo(left, top);
    ctx.lineTo(right - fold, top);
    ctx.lineTo(right, top + fold);
    ctx.lineTo(right, bottom);
    ctx.lineTo(left, bottom);
    ctx.closePath();
  };

  page();
  ctx.fillStyle = "#ffffff";
  ctx.fill();

  const band = Math.max(3, Math.round(size * 0.26));
  ctx.save();
  page();
  ctx.clip();
  ctx.fillStyle = color;
  ctx.fillRect(left, top, width + 1, band);
  ctx.restore();

  ctx.beginPath();
  ctx.moveTo(right - fold, top);
  ctx.lineTo(right, top + fold);
  ctx.lineTo(right - fold, top + fold);
  ctx.closePath();
  ctx.fillStyle = "#e4e8ee";
  ctx.fill();

  page();
  ctx.lineWidth = border;
  ctx.strokeStyle = "#3b414c";
  ctx.stroke();

  const fontOf = (px) => "700 " + px + 'px "Segoe UI", Arial, sans-serif';
  let fontPx = Math.max(4, Math.round(size * 0.34));
  ctx.font = fontOf(fontPx);
  while (fontPx > 3 && ctx.measureText(label).width > width * 0.84) {
    fontPx -= 1;
    ctx.font = fontOf(fontPx);
  }
  ctx.fillStyle = "#23272f";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, (left + right) / 2, top + band + (height - band) / 2);

  return canvas.toDataURL("image/png");
}
/* eslint-enable */

function decodePng(dataUrl) {
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

function pngSize(buffer) {
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("renderer did not return a PNG");
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function renderWithPlaywright() {
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH || !existsSync(process.env.PLAYWRIGHT_BROWSERS_PATH)) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = DEFAULT_PLAYWRIGHT_BROWSERS_PATH;
  }
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><html><body></body></html>");
    const out = new Map();
    for (const { family, label, color } of FILETYPE_FAMILIES) {
      for (const size of ICON_SIZES) {
        const url = await page.evaluate(
          `(${renderFiletypeIcon.toString()})(${JSON.stringify({ size, label, color })})`
        );
        out.set(`${family}-${size}`, decodePng(url));
      }
    }
    return out;
  } finally {
    await browser.close();
  }
}

async function renderWithElectron() {
  const electronPath = (await import("electron")).default;
  const work = mkdtempSync(join(tmpdir(), "uniview-filetype-icons-"));
  try {
    const request = join(work, "request.json");
    writeFileSync(request, JSON.stringify({ outDir: work }));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(electronPath, [__filename, "--electron-worker", request], {
      stdio: "inherit",
      env,
    });
    if (result.status !== 0) throw new Error(`Electron icon worker failed (exit ${result.status})`);
    const out = new Map();
    for (const { family } of FILETYPE_FAMILIES) {
      for (const size of ICON_SIZES) out.set(`${family}-${size}`, readFileSync(join(work, `${family}-${size}.png`)));
    }
    return out;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Runs inside the Electron main process. */
async function electronWorker(requestPath) {
  const { app, BrowserWindow } = await import("electron");
  const { outDir } = JSON.parse(readFileSync(requestPath, "utf8"));
  await app.whenReady();
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL("data:text/html,<!doctype html><html><body></body></html>");
  for (const { family, label, color } of FILETYPE_FAMILIES) {
    for (const size of ICON_SIZES) {
      const url = await win.webContents.executeJavaScript(
        `(${renderFiletypeIcon.toString()})(${JSON.stringify({ size, label, color })})`
      );
      writeFileSync(join(outDir, `${family}-${size}.png`), decodePng(url));
    }
  }
  app.exit(0);
}

async function renderAll() {
  try {
    const out = await renderWithPlaywright();
    console.log("Backend: headless Chromium (Playwright)");
    return out;
  } catch (err) {
    console.warn(`Playwright Chromium unavailable (${String(err.message).split("\n")[0]}); falling back to Electron.`);
    const out = await renderWithElectron();
    console.log("Backend: Electron (Chromium canvas)");
    return out;
  }
}

export async function generateFiletypeIcons(outDir = OUT_DIR) {
  const renders = await renderAll();
  mkdirSync(outDir, { recursive: true });
  for (const { family } of FILETYPE_FAMILIES) {
    const images = ICON_SIZES.map((size) => {
      const buffer = renders.get(`${family}-${size}`);
      if (!buffer) throw new Error(`missing render ${family} ${size}`);
      return { ...pngSize(buffer), buffer };
    });
    writeFileSync(join(outDir, `${family}.ico`), createIco(images));
    console.log(`Generated: build/filetypes/${family}.ico`);
  }
}

if (process.versions.electron && process.argv.includes("--electron-worker")) {
  electronWorker(process.argv[process.argv.indexOf("--electron-worker") + 1]).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  generateFiletypeIcons().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
