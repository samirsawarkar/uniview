/** Hex dump helpers: classic text rows, per-byte row data, offsets, needles, the inspector and the virtual window. */

/** Row heights below are CSS pixels at zoom 1; the viewer multiplies by its zoom. */
export const HEX_ROW_HEIGHT = 20;
/** Browsers clamp scroll heights around 33.5 M px, so a bigger dump scrolls scaled instead. */
export const MAX_CONTENT_PX = 6_000_000;

export type BytesPerRow = 8 | 16 | 32;
export const BYTES_PER_ROW_OPTIONS: BytesPerRow[] = [8, 16, 32];

export interface HexRow {
  offset: number;
  bytes: number[];
}

/** Format bytes as classic hex dump rows: offset, hex bytes, ASCII. */
export function hexRows(bytes: Uint8Array, baseOffset = 0, perRow = 16): string[] {
  const rows: string[] = [];
  const gapAfter = Math.floor(perRow / 2) - 1;
  for (let i = 0; i < bytes.length; i += perRow) {
    const chunk = bytes.subarray(i, i + perRow);
    let hex = "";
    let text = "";
    for (let j = 0; j < perRow; j++) {
      if (j < chunk.length) {
        const c = chunk[j]!;
        hex += c.toString(16).padStart(2, "0") + " ";
        text += asciiChar(c);
      } else {
        hex += "   ";
      }
      if (j === gapAfter) hex += " ";
    }
    rows.push(`${(baseOffset + i).toString(16).padStart(8, "0")}  ${hex} |${text}|`);
  }
  return rows;
}

/** The same rows as data, so each byte can be its own DOM span. */
export function hexRowData(bytes: Uint8Array, baseOffset = 0, perRow = 16): HexRow[] {
  const rows: HexRow[] = [];
  for (let i = 0; i < bytes.length; i += perRow) {
    rows.push({ offset: baseOffset + i, bytes: [...bytes.subarray(i, i + perRow)] });
  }
  return rows;
}

/** Bytes 32–126 print as themselves, everything else as a dot (HxD's default, as is). */
export function asciiChar(byte: number): string {
  return byte >= 32 && byte < 127 ? String.fromCharCode(byte) : ".";
}

export function hexPair(byte: number): string {
  return byte.toString(16).padStart(2, "0");
}

export type SelectionFormat = "hex" | "spaced" | "ascii" | "c" | "base64";

/** Render selected bytes the five ways HxD offers. */
export function formatSelection(bytes: Uint8Array, format: SelectionFormat): string {
  const values = [...bytes];
  switch (format) {
    case "hex":
      return values.map(hexPair).join("");
    case "spaced":
      return values.map(hexPair).join(" ");
    case "ascii":
      return values.map(asciiChar).join("");
    case "c":
      return values.map((byte) => `0x${hexPair(byte)}`).join(", ");
    case "base64": {
      let binary = "";
      for (const byte of values) binary += String.fromCharCode(byte);
      return btoa(binary);
    }
  }
}

/** Parse a go-to offset: `0x1a`, bare hex with letters (`1A2B`), or decimal (`6699`). */
export function parseOffset(input: string): number | null {
  const text = input.trim();
  if (!text) return null;
  const digits = /^0x/i.test(text) ? text.slice(2) : /[a-f]/i.test(text) ? text : null;
  if (digits !== null) {
    if (!/^[0-9a-f]+$/i.test(digits)) return null;
    const value = parseInt(digits, 16);
    return Number.isSafeInteger(value) ? value : null;
  }
  if (!/^\d+$/.test(text)) return null;
  const value = parseInt(text, 10);
  return Number.isSafeInteger(value) ? value : null;
}

/** Parse `DE AD BE EF`, `deadbeef` or `0xde, 0xad` into bytes; null when the text is not a whole number of bytes. */
export function parseHexNeedle(input: string): number[] | null {
  const digits = input.replace(/0x/gi, "").replace(/[\s,;:_-]+/g, "");
  if (!digits || digits.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(digits)) return null;
  const out: number[] = [];
  for (let i = 0; i < digits.length; i += 2) out.push(parseInt(digits.slice(i, i + 2), 16));
  return out;
}

export function textNeedle(text: string, encoding: "utf-8" | "utf-16le"): number[] {
  if (encoding === "utf-8") return [...new TextEncoder().encode(text)];
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out.push(code & 0xff, code >>> 8);
  }
  return out;
}

function lowerAscii(byte: number): number {
  return byte >= 0x41 && byte <= 0x5a ? byte + 32 : byte;
}

/** Longest needle a search accepts; a longer one costs more than it can ever find. */
export const MAX_NEEDLE_BYTES = 1024;

/** The one message findBytes, searchBytes and the find bar give when a query is over the limit. */
export function needleTooLongMessage(size: number): string {
  return `Search needle is ${size} bytes; the limit is ${MAX_NEEDLE_BYTES} bytes`;
}

/**
 * Offsets of `needle` inside `haystack`, found with KMP so the scan stays linear:
 * a long needle over a large chunk can no longer degrade into billions of byte comparisons.
 */
export function findBytes(
  haystack: Uint8Array,
  needle: ArrayLike<number>,
  opts: { from?: number; limit?: number; ignoreAsciiCase?: boolean } = {},
): number[] {
  const { from = 0, limit = Infinity, ignoreAsciiCase = false } = opts;
  const size = needle.length;
  const hits: number[] = [];
  if (size === 0) return hits;
  if (size > MAX_NEEDLE_BYTES) throw new RangeError(needleTooLongMessage(size));
  if (haystack.length < size) return hits;
  const at = ignoreAsciiCase ? lowerAscii : (byte: number) => byte;
  // fail[i] is the longest proper prefix of needle[0..i] that is also a suffix of it.
  const fail = new Array<number>(size).fill(0);
  for (let i = 1, k = 0; i < size; i++) {
    while (k > 0 && at(needle[i]!) !== at(needle[k]!)) k = fail[k - 1]!;
    if (at(needle[i]!) === at(needle[k]!)) k++;
    fail[i] = k;
  }
  for (let i = Math.max(0, from), k = 0; i < haystack.length; i++) {
    while (k > 0 && at(haystack[i]!) !== at(needle[k]!)) k = fail[k - 1]!;
    if (at(haystack[i]!) === at(needle[k]!)) k++;
    if (k !== size) continue;
    hits.push(i - size + 1);
    if (hits.length >= limit) break;
    k = fail[k - 1]!;
  }
  return hits;
}

export interface InspectRow {
  group: string;
  label: string;
  value: string;
}

const NONE = "—";

function showFloat(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
  return String(value);
}

/** Decode the bytes at the caret (or the start of the selection): ints, floats, a character and times. */
export function inspectBytes(bytes: Uint8Array): InspectRow[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const has = (width: number) => bytes.byteLength >= width;
  const rows: InspectRow[] = [];
  const add = (group: string, label: string, value: string) => rows.push({ group, label, value });
  const int = (width: number, signed: boolean, little: boolean) => {
    if (!has(width)) return NONE;
    if (width === 8) {
      const value = signed
        ? little
          ? view.getBigInt64(0, true)
          : view.getBigInt64(0, false)
        : little
          ? view.getBigUint64(0, true)
          : view.getBigUint64(0, false);
      return String(value);
    }
    const read = () => {
      if (width === 1) return signed ? view.getInt8(0) : view.getUint8(0);
      if (width === 2) return signed ? (little ? view.getInt16(0, true) : view.getInt16(0)) : little ? view.getUint16(0, true) : view.getUint16(0);
      return signed ? (little ? view.getInt32(0, true) : view.getInt32(0)) : little ? view.getUint32(0, true) : view.getUint32(0);
    };
    return String(read());
  };

  add("Integers", "int8", int(1, true, true));
  add("Integers", "uint8", int(1, false, true));
  for (const little of [true, false]) {
    const end = little ? "LE" : "BE";
    add("Integers", `int16 ${end}`, int(2, true, little));
    add("Integers", `uint16 ${end}`, int(2, false, little));
    add("Integers", `int32 ${end}`, int(4, true, little));
    add("Integers", `uint32 ${end}`, int(4, false, little));
    add("Integers", `int64 ${end}`, int(8, true, little));
    add("Integers", `uint64 ${end}`, int(8, false, little));
  }

  add("Floats", "float32 LE", has(4) ? showFloat(view.getFloat32(0, true)) : NONE);
  add("Floats", "float32 BE", has(4) ? showFloat(view.getFloat32(0, false)) : NONE);
  add("Floats", "float64 LE", has(8) ? showFloat(view.getFloat64(0, true)) : NONE);
  add("Floats", "float64 BE", has(8) ? showFloat(view.getFloat64(0, false)) : NONE);

  const char = decodeFirstChar(bytes);
  add("Text", "UTF-8 char", char ? (char.code >= 32 && char.code !== 127 ? char.text : "·") : NONE);
  add("Text", "Code point", char ? `U+${char.code.toString(16).toUpperCase().padStart(4, "0")}` : NONE);

  if (has(4)) {
    const seconds = view.getUint32(0, true);
    add("Time", "Unix time", new Date(seconds * 1000).toISOString());
  } else {
    add("Time", "Unix time", NONE);
  }
  if (has(8)) {
    const ticks = view.getBigUint64(0, true);
    const unixMs = Number(ticks / 10_000n) - 11_644_473_600_000;
    add("Time", "Windows FILETIME", Number.isFinite(unixMs) ? new Date(unixMs).toISOString() : NONE);
  } else {
    add("Time", "Windows FILETIME", NONE);
  }
  return rows;
}

function decodeFirstChar(bytes: Uint8Array): { text: string; code: number } | null {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let width = 1; width <= Math.min(4, bytes.byteLength); width++) {
    try {
      const text = decoder.decode(bytes.subarray(0, width));
      const chars = [...text];
      if (chars.length === 1) return { text, code: chars[0]!.codePointAt(0)! };
    } catch {
      // An incomplete multi-byte sequence: try one byte longer.
    }
  }
  return null;
}

export interface RowWindowInput {
  totalRows: number;
  scrollTop: number;
  viewHeight: number;
  zoom?: number;
  rowHeight?: number;
  maxContentPx?: number;
  overscan?: number;
}

export interface RowWindow {
  /** First row to render. */
  firstRow: number;
  /** How many rows to render. */
  count: number;
  /** Height of the spacer that gives the scrollbar its size, in unscaled px. */
  spacerPx: number;
  /** Where the rendered window starts inside the spacer, in unscaled px. */
  padPx: number;
}

function spatial(totalRows: number, rowHeight: number, maxContentPx: number) {
  const naturalPx = totalRows * rowHeight;
  return { naturalPx, spacerPx: Math.min(naturalPx, maxContentPx), scaled: naturalPx > maxContentPx };
}

/** Map a scroll position onto the rows to render: one-to-one while the file fits the scroll height, proportional beyond it. */
export function rowWindow({
  totalRows,
  scrollTop,
  viewHeight,
  zoom = 1,
  rowHeight = HEX_ROW_HEIGHT,
  maxContentPx = MAX_CONTENT_PX,
  overscan = 2,
}: RowWindowInput): RowWindow {
  if (totalRows <= 0) return { firstRow: 0, count: 0, spacerPx: 0, padPx: 0 };
  const scaledRow = Math.max(1, rowHeight * zoom);
  const viewRows = Math.max(1, Math.ceil(viewHeight / scaledRow));
  const { spacerPx, scaled } = spatial(totalRows, rowHeight, maxContentPx);
  let topRow: number;
  if (!scaled) {
    topRow = Math.floor(scrollTop / scaledRow);
  } else {
    const maxScroll = Math.max(1, spacerPx * zoom - viewHeight);
    const fraction = Math.min(1, Math.max(0, scrollTop / maxScroll));
    topRow = Math.round(fraction * Math.max(0, totalRows - viewRows));
  }
  const firstRow = Math.max(0, Math.min(topRow - overscan, totalRows - 1));
  const count = Math.max(1, Math.min(totalRows - firstRow, viewRows + overscan * 2));
  return { firstRow, count, spacerPx, padPx: (firstRow / totalRows) * spacerPx };
}

/** Inverse of `rowWindow`: the scroll position that puts a row in the middle of the viewport. */
export function rowScrollTop({
  rowIndex,
  totalRows,
  viewHeight,
  zoom = 1,
  rowHeight = HEX_ROW_HEIGHT,
  maxContentPx = MAX_CONTENT_PX,
}: Omit<RowWindowInput, "scrollTop" | "overscan"> & { rowIndex: number }): number {
  if (totalRows <= 0) return 0;
  const scaledRow = Math.max(1, rowHeight * zoom);
  const { spacerPx, scaled } = spatial(totalRows, rowHeight, maxContentPx);
  const maxScroll = Math.max(0, spacerPx * zoom - viewHeight);
  if (!scaled) return Math.max(0, Math.min(rowIndex * scaledRow - viewHeight / 2, maxScroll));
  // rowWindow maps the scroll fraction onto (totalRows - viewRows); invert that so the row is centred.
  const viewRows = Math.max(1, Math.ceil(viewHeight / scaledRow));
  if (totalRows <= viewRows) return 0;
  const fraction = (rowIndex - Math.floor(viewRows / 2)) / (totalRows - viewRows);
  return Math.max(0, Math.min(fraction * maxScroll, maxScroll));
}
