import { isUtf8 } from "../../core/detect";

export interface TextEncoding {
  value: string;
  label: string;
}

/** Encodings the status bar can reopen a file with; values are TextDecoder labels. */
export const TEXT_ENCODINGS: readonly TextEncoding[] = [
  { value: "utf-8", label: "UTF-8" },
  { value: "utf-16le", label: "UTF-16 LE" },
  { value: "utf-16be", label: "UTF-16 BE" },
  { value: "windows-1252", label: "Windows-1252" },
  { value: "iso-8859-1", label: "ISO-8859-1" },
  { value: "shift_jis", label: "Shift-JIS" },
  { value: "gbk", label: "GBK" },
  { value: "big5", label: "Big5" },
  { value: "euc-jp", label: "EUC-JP" },
  { value: "euc-kr", label: "EUC-KR" },
];

export function encodingLabel(value: string): string {
  return TEXT_ENCODINGS.find((entry) => entry.value === value)?.label ?? value.toUpperCase();
}

export interface EncodingGuess {
  encoding: string;
  guessed: boolean;
}

/** Byte order mark, when present. TextDecoder strips it while decoding. */
export function sniffEncoding(head: Uint8Array): string | null {
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return "utf-8";
  if (head[0] === 0xff && head[1] === 0xfe) return "utf-16le";
  if (head[0] === 0xfe && head[1] === 0xff) return "utf-16be";
  return null;
}

export function guessEncoding(head: Uint8Array, complete: boolean): EncodingGuess {
  const bom = sniffEncoding(head);
  if (bom) return { encoding: bom, guessed: false };
  if (isUtf8(head, complete)) return { encoding: "utf-8", guessed: false };
  return { encoding: "windows-1252", guessed: true };
}

/** Character offset where each line starts; one entry per line, including a trailing empty line. */
export function buildLineStarts(text: string): Uint32Array {
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  const starts = new Uint32Array(count);
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts[line++] = i + 1;
  }
  return starts;
}

/** Zero-based line containing a character offset. */
export function lineOfOffset(starts: Uint32Array, offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** One-based line and column for a character offset. */
export function lineColOf(starts: Uint32Array, offset: number): { line: number; col: number } {
  const line = lineOfOffset(starts, offset);
  return { line: line + 1, col: offset - (starts[line] ?? 0) + 1 };
}

export type LineEnding = "CRLF" | "LF" | "CR";

/** The file's first line ending. Mixed files report the first one found. */
export function detectEol(text: string): LineEnding | null {
  const lf = text.indexOf("\n");
  const cr = text.indexOf("\r");
  if (cr === -1) return lf === -1 ? null : "LF";
  if (lf === -1) return "CR";
  return cr + 1 === lf ? "CRLF" : "LF";
}
