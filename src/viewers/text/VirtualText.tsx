import { useMemo, type CSSProperties, type ReactNode } from "react";
import { highlightLine } from "../highlight";
import { MAX_LINE_CHARS, type FindHit, type LineText } from "./text-engine";

export { MAX_LINE_CHARS } from "./text-engine";

/** Fixed row height in CSS pixels for unwrapped lines; the status bar and scroll maths share it. */
export const ROW_HEIGHT = 20;
/** Above this the scrollbar switches to a scaled model, well under Chromium's ~33M px layout limit. */
export const MAX_SCROLL_PX = 10_000_000;
const OVERSCAN = 40;
const WRAP_CHARS_ESTIMATE = 110;

interface LineHit {
  col: number;
  length: number;
  index: number;
}

export interface VirtualTextProps {
  lineCount: number;
  /** Decoded lines around the viewport, keyed by 0-based line number. */
  lines: Map<number, LineText>;
  /** Fetched long-line segments overriding `lines` for their line. */
  segments: Map<number, LineText>;
  hits: FindHit[];
  currentHit: number;
  zoom: number;
  scrollTop: number;
  /** 0-based line under the top of the viewport. */
  topLine: number;
  numbers: boolean;
  wrap: boolean;
  language?: string;
  /** Full spacer height; MAX_SCROLL_PX when the scroll model is scaled. */
  bodyHeight: number;
  scaled: boolean;
  viewportRows: number;
  /** Page a long line to the segment starting at a character offset. */
  onSegment: (line: number, offset: number) => void;
}

/**
 * Windowed rows. Only the lines near the viewport reach the DOM, each long line is rendered as
 * one MAX_LINE_CHARS segment the user can page, and wrap mode stacks estimated heights instead of
 * laying out the whole file.
 */
export function VirtualText({
  lineCount,
  lines,
  segments,
  hits,
  currentHit,
  zoom,
  scrollTop,
  topLine,
  numbers,
  wrap,
  language,
  bodyHeight,
  scaled,
  viewportRows,
  onSegment,
}: VirtualTextProps) {
  const byLine = useMemo(() => {
    const map = new Map<number, LineHit[]>();
    hits.forEach((hit, index) => {
      const list = map.get(hit.line);
      const entry = { col: hit.col, length: hit.length, index };
      if (list) list.push(entry);
      else map.set(hit.line, [entry]);
    });
    return map;
  }, [hits]);

  const first = Math.max(0, topLine - OVERSCAN);
  const windowRows = wrap ? viewportRows * 2 + OVERSCAN : viewportRows + OVERSCAN;
  const last = Math.min(lineCount, Math.max(topLine + windowRows, first + 1));
  const digits = String(lineCount).length;
  const numberWidth = `calc(${digits}ch + 22px)`;
  const itemAt = (line: number): LineText | undefined => segments.get(line) ?? lines.get(line);

  const heightOf = (line: number): number => {
    if (!wrap) return ROW_HEIGHT;
    const text = itemAt(line)?.text;
    return Math.max(1, Math.ceil((text?.length ?? 0) / WRAP_CHARS_ESTIMATE)) * ROW_HEIGHT;
  };

  let above = 0;
  if (wrap) {
    for (let line = first; line < topLine; line++) above += heightOf(line);
  }

  // Rows live in zoomed content coordinates, while scrollTop is in outer pixels.
  const localScroll = scrollTop / Math.max(zoom, 0.01);
  let top = wrap
    ? localScroll - above
    : scaled
      ? localScroll - (topLine - first) * ROW_HEIGHT
      : first * ROW_HEIGHT;

  const rows: ReactNode[] = [];
  for (let line = first; line < last; line++) {
    const item = itemAt(line);
    const text = item?.text ?? "";
    const truncated = item?.truncated ?? false;
    const offset = item?.offset ?? 0;
    const total = item?.total;
    const long = total !== undefined;
    const lineHits = byLine.get(line);

    let content: ReactNode;
    if (lineHits && lineHits.length > 0) {
      // A hit outside this segment is not marked until its segment is paged into view.
      const parts: ReactNode[] = [];
      let cursor = 0;
      for (const hit of lineHits) {
        const hitStart = hit.col - 1 - offset;
        if (hitStart + hit.length <= 0 || hitStart >= text.length) continue;
        const start = Math.max(cursor, Math.max(0, hitStart));
        const end = Math.min(text.length, hitStart + hit.length);
        if (end <= cursor) continue;
        if (start > cursor) parts.push(text.slice(cursor, start));
        parts.push(
          <mark
            key={hit.index}
            className={`uv-find-hit${hit.index === currentHit ? " uv-find-current" : ""}`}
          >
            {text.slice(start, end)}
          </mark>,
        );
        cursor = end;
      }
      if (cursor < text.length) parts.push(text.slice(cursor));
      content = parts;
    } else {
      const html = !long && !truncated && text ? highlightLine(text, language) : null;
      content = html !== null ? <span dangerouslySetInnerHTML={{ __html: html }} /> : text;
    }

    const lineHeight = heightOf(line);
    rows.push(
      <div
        className={`uv-text-row${wrap ? " wrap" : ""}`}
        key={line}
        style={{ top, height: wrap ? lineHeight : ROW_HEIGHT }}
      >
        {numbers ? (
          <span className="uv-text-ln" style={{ width: numberWidth }} aria-hidden="true">
            {line + 1}
          </span>
        ) : null}
        <span className="uv-text-line">
          {content}
          {total !== undefined ? (
            <span className="uv-text-seg">
              <span className="uv-text-more">
                {`Showing chars ${(offset + 1).toLocaleString("en-US")}\u2013${(offset + text.length).toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`}
              </span>
              <button
                type="button"
                aria-label="Previous segment"
                disabled={offset === 0}
                onClick={() => onSegment(line, Math.max(0, offset - MAX_LINE_CHARS))}
              >
                {"\u2039"}
              </button>
              <button
                type="button"
                aria-label="Next segment"
                disabled={offset + text.length >= total}
                onClick={() => onSegment(line, offset + text.length)}
              >
                {"\u203a"}
              </button>
            </span>
          ) : truncated ? (
            <span className="uv-text-more" title="Line continues beyond this segment">
              {" "}… line continues
            </span>
          ) : null}
          {!text && !truncated ? "\u00a0" : null}
        </span>
      </div>,
    );
    top += lineHeight;
  }

  return (
    <div
      className="uv-text-body"
      data-testid="text-content"
      style={{ height: bodyHeight } as CSSProperties}
    >
      {rows}
    </div>
  );
}
