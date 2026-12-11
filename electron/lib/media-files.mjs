// Folder playlists and sidecar subtitle discovery for the media viewer.
// Node standard library only, with fs and path injected so the rules are unit-testable.

import defaultPath from "node:path";
import defaultFs from "node:fs/promises";

export const VIDEO_EXTS = Object.freeze([
  "mp4", "m4v", "mov", "webm", "mkv", "avi", "wmv", "flv", "mpg", "mpeg",
  "ts", "m2ts", "mts", "3gp", "ogv",
]);

export const AUDIO_EXTS = Object.freeze([
  "mp3", "m4a", "aac", "wav", "flac", "ogg", "oga", "opus", "wma", "aiff",
  "aif", "ape", "alac", "mka",
]);

export const SUBTITLE_EXTS = Object.freeze(["srt", "vtt", "ass", "ssa"]);

// TIFF (own viewer) and HEIC (no decoder) stay out: this image viewer cannot show them.
// Everything else detect.ts routes to the image viewer belongs here, or the playlist skips it.
export const IMAGE_EXTS = Object.freeze([
  "jpg", "jpeg", "jfif", "pjpeg", "png", "apng", "gif", "webp", "avif", "bmp", "ico", "svg",
]);

const VIDEO_SET = new Set(VIDEO_EXTS);
const AUDIO_SET = new Set(AUDIO_EXTS);
const SUBTITLE_SET = new Set(SUBTITLE_EXTS);
const IMAGE_SET = new Set(IMAGE_EXTS);

const MAX_SIBLINGS = 2000;
const SORT = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const byName = (a, b) => SORT.compare(a, b);

// ISO 639 codes (2- and 3-letter) and English names, as they appear in subtitle file names.
const LANGUAGE_ROWS = [
  ["en", "eng", "English"],
  ["es", "spa", "Spanish"],
  ["fr", "fre", "fra", "French"],
  ["de", "ger", "deu", "German"],
  ["hi", "hin", "Hindi"],
  ["mr", "mar", "Marathi"],
  ["ja", "jpn", "Japanese"],
  ["it", "ita", "Italian"],
  ["pt", "por", "Portuguese"],
  ["ru", "rus", "Russian"],
  ["zh", "chi", "zho", "Chinese"],
  ["ko", "kor", "Korean"],
  ["ar", "ara", "Arabic"],
  ["nl", "dut", "nld", "Dutch"],
  ["pl", "pol", "Polish"],
  ["tr", "tur", "Turkish"],
  ["sv", "swe", "Swedish"],
  ["no", "nor", "Norwegian"],
  ["da", "dan", "Danish"],
  ["fi", "fin", "Finnish"],
  ["el", "gre", "ell", "Greek"],
  ["he", "heb", "Hebrew"],
  ["th", "tha", "Thai"],
  ["vi", "vie", "Vietnamese"],
  ["id", "ind", "Indonesian"],
  ["ms", "may", "msa", "Malay"],
  ["cs", "cze", "ces", "Czech"],
  ["hu", "hun", "Hungarian"],
  ["ro", "rum", "ron", "Romanian"],
  ["uk", "ukr", "Ukrainian"],
  ["bn", "ben", "Bengali"],
  ["ta", "tam", "Tamil"],
  ["te", "tel", "Telugu"],
  ["ur", "urd", "Urdu"],
  ["fa", "per", "fas", "Persian"],
  ["sr", "srp", "Serbian"],
  ["hr", "hrv", "Croatian"],
  ["bg", "bul", "Bulgarian"],
];

const LANGUAGES = new Map();
for (const row of LANGUAGE_ROWS) {
  const name = row[row.length - 1];
  const language = { code: row[0], name };
  LANGUAGES.set(name.toLowerCase(), language);
  for (let i = 0; i < row.length - 1; i += 1) LANGUAGES.set(row[i], language);
}

const SUB_FOLDER_NAMES = new Set(["subs", "subtitles", "sub"]);

/** Extension without the dot, lower-case; "" for dotfiles and extensionless names. */
function extOf(filePath, path) {
  const name = path.basename(filePath);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function familyOf(ext) {
  if (VIDEO_SET.has(ext)) return VIDEO_SET;
  if (AUDIO_SET.has(ext)) return AUDIO_SET;
  if (IMAGE_SET.has(ext)) return IMAGE_SET;
  return null;
}

function isHidden(name) {
  return name.startsWith(".") || name.startsWith("~$");
}

/** Either the exact base name, or a "<base>.<tag>" stem; null for other videos' subtitles. */
function matchSubtitle(name, base) {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  if (!SUBTITLE_SET.has(name.slice(dot + 1).toLowerCase())) return null;
  const stem = name.slice(0, dot).toLowerCase();
  const baseLower = base.toLowerCase();
  if (stem === baseLower) return { exact: true, tag: "" };
  const prefix = `${baseLower}.`;
  if (stem.startsWith(prefix)) return { exact: false, tag: name.slice(base.length + 1, dot) };
  return null;
}

/** "<tag>" or "<tag>.forced" -> label, language, forced. */
function describeTag(tag) {
  const parts = tag.split(".");
  let forced = false;
  const last = parts.length > 0 ? parts[parts.length - 1].toLowerCase() : "";
  if (last === "forced") {
    forced = true;
    parts.pop();
  }
  const raw = parts.join(".");
  const language = raw ? LANGUAGES.get(raw.toLowerCase()) : undefined;
  const name = language ? language.name : raw;
  return {
    label: name ? (forced ? `${name} (forced)` : name) : "Forced",
    language: language ? language.code : undefined,
    forced,
  };
}

/**
 * @param {{ fs?: any, path?: any }} [options] - injectable node:fs/promises and node:path
 * @returns {{ siblings: (filePath: string) => Promise<Array<{path: string, name: string, size: number}>>, sidecarSubtitles: (videoPath: string) => Promise<Array<{path: string, label: string, language?: string, forced: boolean}>> }}
 */
export function createMediaFiles({ fs = defaultFs, path = defaultPath } = {}) {
  /** Directory entries, or null when the folder cannot be read. */
  async function readDir(dir) {
    try {
      return await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
  }

  async function siblings(filePath) {
    try {
      const family = familyOf(extOf(filePath, path));
      if (!family) return [];
      const dir = path.dirname(filePath);
      const anchor = path.basename(filePath);
      const anchorLower = anchor.toLowerCase();

      const entries = await readDir(dir);
      if (!entries) return [];
      const names = entries
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .filter((name) => name.toLowerCase() === anchorLower || !isHidden(name))
        .filter((name) => family.has(extOf(name, path)))
        .sort(byName);

      let index = names.findIndex((name) => name.toLowerCase() === anchorLower);
      if (index === -1) {
        // The anchor was not listed (odd folder entries): still include the file being played.
        names.push(anchor);
        names.sort(byName);
        index = names.findIndex((name) => name.toLowerCase() === anchorLower);
      }

      const start =
        names.length > MAX_SIBLINGS
          ? Math.min(Math.max(index - MAX_SIBLINGS / 2, 0), names.length - MAX_SIBLINGS)
          : 0;

      const windowed = await Promise.all(
        names.slice(start, start + MAX_SIBLINGS).map(async (name) => {
          const full = path.join(dir, name);
          try {
            const stat = await fs.stat(full);
            return { path: full, name, size: stat.size };
          } catch {
            return null;
          }
        }),
      );
      return windowed.filter(Boolean);
    } catch {
      return [];
    }
  }

  async function sidecarSubtitles(videoPath) {
    try {
      const dir = path.dirname(videoPath);
      const base = path.basename(videoPath, path.extname(videoPath));
      const dirs = [dir];

      const top = await readDir(dir);
      if (!top) return [];
      for (const entry of top) {
        if (!entry.isDirectory() || !SUB_FOLDER_NAMES.has(entry.name.toLowerCase())) continue;
        const sub = path.join(dir, entry.name);
        dirs.push(sub);
        for (const child of (await readDir(sub)) ?? []) {
          if (child.isDirectory() && child.name.toLowerCase() === base.toLowerCase()) {
            dirs.push(path.join(sub, child.name));
          }
        }
      }

      const found = [];
      for (const folder of dirs) {
        for (const entry of (await readDir(folder)) ?? []) {
          if (!entry.isFile()) continue;
          const match = matchSubtitle(entry.name, base);
          if (!match) continue;
          const file = path.join(folder, entry.name);
          found.push({
            path: file,
            ...(match.exact
              ? { label: "Subtitles", forced: false }
              : describeTag(match.tag)),
            exact: match.exact,
          });
        }
      }

      found.sort(
        (a, b) =>
          Number(b.exact) - Number(a.exact) ||
          SORT.compare(a.label, b.label) ||
          SORT.compare(a.path, b.path),
      );
      return found.map(({ exact: _exact, ...sidecar }) => sidecar);
    } catch {
      return [];
    }
  }

  return { siblings, sidecarSubtitles };
}
