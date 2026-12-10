/** Subtitle parsing for SRT, WebVTT and ASS/SSA files. Pure TypeScript: no DOM, no React. */

export interface SubtitleCue {
  /** Seconds from the start of the media. */
  start: number;
  end: number;
  /** Plain text with "\n" line breaks. */
  text: string;
}

export type SubtitleFormat = "srt" | "vtt" | "ass";

export class SubtitleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubtitleError";
  }
}

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_CUES = 200_000;

/** BOM UTF-8/UTF-16, else UTF-8 when the bytes decode cleanly, else windows-1252. */
export function decodeSubtitleBytes(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  if (view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(view.subarray(3));
  }
  if (view[0] === 0xff && view[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(view.subarray(2));
  }
  if (view[0] === 0xfe && view[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(view.subarray(2));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(view);
  } catch {
    return new TextDecoder("windows-1252").decode(view);
  }
}

/** Detect by content first, then by the file extension. */
export function detectSubtitleFormat(text: string, fileName?: string): SubtitleFormat | null {
  const head = text.replace(/^\uFEFF/, "").trimStart();
  if (/^WEBVTT(?:[ \t]|\r?\n|$)/i.test(head)) return "vtt";
  if (/^\[Events\]/im.test(text) && /^Dialogue\s*:/im.test(text)) return "ass";
  if (/(?:\d+:)?\d{1,2}:\d{1,2}[.,]\d{1,3}\s*-+>/.test(text)) return "srt";

  const ext = fileName?.toLowerCase().match(/\.([a-z0-9]+)\s*$/)?.[1];
  if (ext === "srt") return "srt";
  if (ext === "vtt" || ext === "webvtt") return "vtt";
  if (ext === "ass" || ext === "ssa") return "ass";
  return null;
}

export function parseSubtitles(bytes: ArrayBuffer, fileName?: string): SubtitleCue[] {
  if (bytes.byteLength > MAX_BYTES) {
    throw new SubtitleError("This subtitle file is larger than 20 MB, the most UniView reads at once.");
  }
  const text = decodeSubtitleBytes(bytes);
  const format = detectSubtitleFormat(text, fileName);
  if (!format) {
    throw new SubtitleError("This file does not look like subtitles UniView can read.");
  }

  const parsed = format === "srt" ? parseSrt(text) : format === "vtt" ? parseVtt(text) : parseAss(text);
  const cues: SubtitleCue[] = [];
  for (const cue of parsed) {
    const plain = cue.text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join("\n");
    if (cue.end > cue.start && plain) cues.push({ start: cue.start, end: cue.end, text: plain });
  }
  if (cues.length > MAX_CUES) {
    throw new SubtitleError(
      "This subtitle file has more than 200,000 cues, the most UniView shows at once.",
    );
  }
  if (cues.length === 0) {
    throw new SubtitleError("This subtitle file has no cues UniView can show.");
  }
  // Array.prototype.sort is stable, so cues with the same start keep file order.
  cues.sort((a, b) => a.start - b.start);
  return cues;
}

/** All cues active at `time` (start <= time < end), in start order. Assumes cues sorted by start. */
export function cueAt(cues: SubtitleCue[], time: number): SubtitleCue[] {
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid]!.start <= time) lo = mid + 1;
    else hi = mid;
  }
  const active: SubtitleCue[] = [];
  for (let i = lo - 1; i >= 0; i--) {
    const cue = cues[i]!;
    if (cue.end > time) active.push(cue);
  }
  return active.reverse();
}

export function shiftCues(cues: SubtitleCue[], seconds: number): SubtitleCue[] {
  return cues.map((cue) => ({
    start: cue.start + seconds,
    end: cue.end + seconds,
    text: cue.text,
  }));
}

/** hh:mm:ss,mmm, hh:mm:ss.mmm, mm:ss.mmm, or (with one section) m:ss.mmm. */
function parseTimestamp(raw: string): number | null {
  const m = /(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})/.exec(raw);
  if (!m) return null;
  const hours = m[1] ? Number(m[1]) : 0;
  return (
    hours * 3600 +
    Number(m[2]) * 60 +
    Number(m[3]) +
    Number(m[4]!.padEnd(3, "0")) / 1000
  );
}

function parseSrt(text: string): SubtitleCue[] {
  const blocks = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n\s*\n/);
  const cues: SubtitleCue[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const timingLine = lines.findIndex((line) => line.includes("-->"));
    if (timingLine < 0) continue;
    const parts = lines[timingLine]!.split("-->");
    if (parts.length < 2) continue;
    const start = parseTimestamp(parts[0]!);
    const end = parseTimestamp(parts[1]!);
    if (start === null || end === null) continue;
    const plain = lines
      .slice(timingLine + 1)
      .join("\n")
      .replace(/<\/?(?:i|b|u|font)\b[^>]*>/gi, "")
      .replace(/\{[^}]*\}/g, "");
    cues.push({ start, end, text: plain });
  }
  return cues;
}

function parseVtt(text: string): SubtitleCue[] {
  const blocks = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n\s*\n/);
  const cues: SubtitleCue[] = [];
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", nbsp: "\u00a0" };
  for (const block of blocks) {
    if (/^(?:WEBVTT|NOTE|STYLE|REGION)\b/i.test(block.trim())) continue;
    const lines = block.split("\n");
    const timingLine = lines.findIndex((line) => line.includes("-->"));
    if (timingLine < 0) continue;
    const parts = lines[timingLine]!.split("-->");
    if (parts.length < 2) continue;
    const start = parseTimestamp(parts[0]!);
    const end = parseTimestamp(parts[1]!);
    if (start === null || end === null) continue;
    const plain = lines
      .slice(timingLine + 1)
      .join("\n")
      .replace(/<[^>]*>/g, "")
      .replace(/&(amp|lt|gt|nbsp);/g, (_, name: string) => entities[name] ?? "");
    cues.push({ start, end, text: plain });
  }
  return cues;
}

const DEFAULT_ASS_FIELDS = [
  "layer",
  "start",
  "end",
  "style",
  "name",
  "marginl",
  "marginr",
  "marginv",
  "effect",
  "text",
];

/** h:mm:ss.cc, with centiseconds. */
function parseAssTime(raw: string): number | null {
  const m = /(\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,2})/.exec(raw);
  if (!m) return null;
  return (
    Number(m[1]) * 3600 +
    Number(m[2]) * 60 +
    Number(m[3]) +
    Number(m[4]!.padEnd(2, "0")) / 100
  );
}

function parseAss(text: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  let inEvents = false;
  let fields = DEFAULT_ASS_FIELDS;
  for (const raw of text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (/^\[.*\]$/.test(line)) {
      inEvents = /^\[events\]$/i.test(line);
      continue;
    }
    if (!inEvents) continue;
    if (/^format\s*:/i.test(line)) {
      fields = line
        .slice(line.indexOf(":") + 1)
        .split(",")
        .map((field) => field.trim().toLowerCase());
      continue;
    }
    if (!/^dialogue\s*:/i.test(line)) continue;

    const startIndex = fields.indexOf("start");
    const endIndex = fields.indexOf("end");
    const textIndex = fields.indexOf("text");
    if (startIndex < 0 || endIndex < 0 || textIndex < 0) continue;

    const values = splitAssFields(line.slice(line.indexOf(":") + 1), fields.length);
    const start = parseAssTime(values[startIndex] ?? "");
    const end = parseAssTime(values[endIndex] ?? "");
    const rawText = values[textIndex] ?? "";
    if (start === null || end === null) continue;

    // Drawing mode turns the line into a vector shape, not text.
    if (/\\p[1-9]/.test(rawText)) continue;

    const plain = rawText
      .replace(/\{[^}]*\}/g, "")
      .replace(/\\N/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\\h/g, " ");
    cues.push({ start, end, text: plain });
  }
  return cues;
}

/** Split N-1 commas plus the rest, so commas inside the last field (Text) stay put. */
function splitAssFields(body: string, count: number): string[] {
  if (count < 1) return [body];
  const parts = body.split(",");
  if (parts.length > count) {
    parts.splice(count - 1, parts.length - count + 1, parts.slice(count - 1).join(","));
  }
  return parts;
}
