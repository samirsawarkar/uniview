import { useMemo, type CSSProperties, type ReactNode } from "react";
import type { TextRange } from "../find/text-search";
import { lineOfOffset } from "./lines";

/** Fixed row height in CSS pixels; the status bar and scroll maths share it. */
export const ROW_HEIGHT = 20;
const WINDOW_ROWS = 400;
// ponytail: one layout pixel per row; a 50 MB file of under-25-character lines can pass Chrome's
// ~33M px layout limit. Scale the spacer proportionally if such logs become common.


export interface VirtualTextProps {
  text: string;
  starts: Uint32Array;
  hits: TextRange[];
  currentHit: number;
  zoom: number;
  scrollTop: number;
  numbers: boolean;
}

interface HitAtLine {
  start: number;
  end: number;
  index: number;
}

/** Windowed plain-text rows: a spacer of the full height plus the rows near the viewport. */
export function VirtualText({ text, starts, hits, currentHit, zoom, scrollTop, numbers }: VirtualTextProps) {
  const lineCount = starts.length;
  const rowPx = ROW_HEIGHT * Math.max(zoom, 0.01);
  const first = Math.max(0, Math.floor(scrollTop / rowPx) - 100);
  const last = Math.min(lineCount, first + WINDOW_ROWS);

  const byLine = useMemo(() => {
    const map = new Map<number, HitAtLine[]>();
    hits.forEach((hit, index) => {
      const lastChar = hit.end > hit.start ? hit.end - 1 : hit.start;
      const from = lineOfOffset(starts, hit.start);
      const to = lineOfOffset(starts, lastChar);
      for (let line = from; line <= to; line++) {
        const list = map.get(line) ?? [];
        list.push({ start: hit.start, end: hit.end, index });
        map.set(line, list);
      }
    });
    return map;
  }, [hits, starts]);

  const digits = String(lineCount).length;
  const numberWidth = `calc(${digits}ch + 22px)`;

  const rows: ReactNode[] = [];
  for (let line = first; line < last; line++) {
    const start = starts[line] ?? 0;
    const nextStart = line + 1 < lineCount ? (starts[line + 1] ?? text.length) : text.length;
    let end = nextStart;
    if (end > start && text.charCodeAt(end - 1) === 10) end--;
    if (end > start && text.charCodeAt(end - 1) === 13) end--;

    const lineHits = byLine.get(line) ?? [];
    const parts: ReactNode[] = [];
    let cursor = start;
    for (const hit of lineHits) {
      const hitStart = Math.max(hit.start, start);
      const hitEnd = Math.min(hit.end, end);
      if (hitEnd <= cursor) continue;
      if (hitStart > cursor) parts.push(text.slice(cursor, hitStart));
      parts.push(
        <mark
          key={hit.index}
          className={`uv-find-hit${hit.index === currentHit ? " uv-find-current" : ""}`}
        >
          {text.slice(hitStart, hitEnd)}
        </mark>,
      );
      cursor = hitEnd;
    }
    if (cursor < end) parts.push(text.slice(cursor, end));

    rows.push(
      <div
        className="uv-text-row"
        key={line}
        style={{ top: line * ROW_HEIGHT, height: ROW_HEIGHT }}
      >
        {numbers ? (
          <span className="uv-text-ln" style={{ width: numberWidth }} aria-hidden="true">
            {line + 1}
          </span>
        ) : null}
        <span className="uv-text-line">{parts.length > 0 ? parts : "\u00a0"}</span>
      </div>,
    );
  }

  return (
    <div
      className="uv-text-body"
      data-testid="text-content"
      style={{ height: lineCount * ROW_HEIGHT } as CSSProperties}
    >
      {rows}
    </div>
  );
}
