/** Pure toolbar/grid helpers for the sheet viewer. No React, no shell. */

export interface CellPos {
  r: number;
  c: number;
}

export interface Selection {
  anchor: CellPos;
  focus: CellPos;
}

export interface CellBounds {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

/** Cell kinds carried from the parser: numbers and dates right-align, booleans and errors centre. */
export const KIND_TEXT = 0;
export const KIND_NUMBER = 1;
export const KIND_DATE = 2;
export const KIND_CENTERED = 3;

/** Default row height in CSS pixels; the file's row heights override it. */
export const DEFAULT_ROW_H = 24;

export function colName(c: number): string {
  let s = "";
  c++;
  while (c > 0) {
    const m = (c - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    c = Math.floor((c - 1) / 26);
  }
  return s;
}

export function cellRef(p: CellPos): string {
  return `${colName(p.c)}${p.r + 1}`;
}

export function selectionBounds(sel: Selection): CellBounds {
  return {
    r0: Math.min(sel.anchor.r, sel.focus.r),
    c0: Math.min(sel.anchor.c, sel.focus.c),
    r1: Math.max(sel.anchor.r, sel.focus.r),
    c1: Math.max(sel.anchor.c, sel.focus.c),
  };
}

export function selectionRef(sel: Selection): string {
  const b = selectionBounds(sel);
  const start = `${colName(b.c0)}${b.r0 + 1}`;
  if (b.r0 === b.r1 && b.c0 === b.c1) return start;
  return `${start}:${colName(b.c1)}${b.r1 + 1}`;
}

export function rangeRef(rows: number, cols: number): string {
  if (rows <= 0 || cols <= 0) return "";
  return `A1:${colName(cols - 1)}${rows}`;
}

export function parseRangeRef(text: string): Selection | undefined {
  const m = /^\s*\$?([A-Za-z]{1,3})\$?(\d+)(?:\s*:\s*\$?([A-Za-z]{1,3})\$?(\d+))?\s*$/.exec(text);
  if (!m) return undefined;
  const col = (letters: string) => {
    let n = 0;
    for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  };
  const a = { r: Number(m[2]) - 1, c: col(m[1]!) };
  const b = m[3] && m[4] ? { r: Number(m[4]) - 1, c: col(m[3]) } : a;
  if (a.r < 0 || a.c < 0 || b.r < 0 || b.c < 0) return undefined;
  return { anchor: a, focus: b };
}

/** Last index whose cumulative offset is at or before `pos`. */
export function offsetIndex(offsets: ArrayLike<number>, pos: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((offsets[mid] ?? 0) <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** First index whose cumulative offset is at or after `pos`. */
export function firstOffsetAtOrAfter(offsets: ArrayLike<number>, pos: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((offsets[mid] ?? 0) < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function tsvCell(value: string): string {
  return /[\t\n\r"]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Tab-separated values that paste into Excel; embedded tabs and newlines are quoted. */
export function selectionToTsv(
  cell: (r: number, c: number) => string,
  bounds: CellBounds,
): string {
  const rows: string[] = [];
  for (let r = bounds.r0; r <= bounds.r1; r++) {
    const cols: string[] = [];
    for (let c = bounds.c0; c <= bounds.c1; c++) cols.push(tsvCell(cell(r, c)));
    rows.push(cols.join("\t"));
  }
  return rows.join("\n");
}

/** The same selection as an HTML table, which Excel prefers when both flavours are on the clipboard. */
export function selectionToHtml(
  cell: (r: number, c: number) => string,
  bounds: CellBounds,
): string {
  const rows: string[] = [];
  for (let r = bounds.r0; r <= bounds.r1; r++) {
    const cols: string[] = [];
    for (let c = bounds.c0; c <= bounds.c1; c++) cols.push(`<td>${escapeHtml(cell(r, c))}</td>`);
    rows.push(`<tr>${cols.join("")}</tr>`);
  }
  return `<table>${rows.join("")}</table>`;
}

export function selectionStats(
  numbers: Float64Array | undefined,
  cols: number,
  bounds: CellBounds,
): { count: number; sum: number; average: number } {
  let count = 0;
  let sum = 0;
  if (numbers && cols > 0) {
    for (let r = bounds.r0; r <= bounds.r1; r++) {
      for (let c = bounds.c0; c <= bounds.c1; c++) {
        const v = numbers[r * cols + c];
        if (v !== undefined && Number.isFinite(v)) {
          count++;
          sum += v;
        }
      }
    }
  }
  return { count, sum, average: count ? sum / count : 0 };
}

/**
 * Ctrl+Arrow target: jump to the last non-empty cell of a run, or across a gap
 * to the next non-empty cell (Excel's edge of data).
 */
export function edgeOfData(
  isEmpty: (r: number, c: number) => boolean,
  rows: number,
  cols: number,
  from: CellPos,
  dr: number,
  dc: number,
): CellPos {
  const inside = (r: number, c: number) => r >= 0 && r < rows && c >= 0 && c < cols;
  let { r, c } = from;
  if (!inside(r + dr, c + dc)) return { r, c };
  if (!isEmpty(r + dr, c + dc)) {
    while (inside(r + dr, c + dc) && !isEmpty(r + dr, c + dc)) {
      r += dr;
      c += dc;
    }
    return { r, c };
  }
  while (inside(r + dr, c + dc) && isEmpty(r + dr, c + dc)) {
    r += dr;
    c += dc;
  }
  if (inside(r + dr, c + dc)) {
    r += dr;
    c += dc;
  }
  return { r, c };
}
