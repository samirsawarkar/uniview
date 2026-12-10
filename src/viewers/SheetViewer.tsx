import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from "react";
import type { Detection } from "../core/types";
import { CorruptFileError } from "../core/errors";
import { FindBar } from "./find/FindBar";
import { useFindShortcut } from "./find/useFindShortcut";
import { findAll, type FindOptions } from "./find/text-search";
import { Loading, Spacer, Toolbar, readAllChecked, useLoad, useReady } from "./common";
import { DEFAULT_COL_W, parseSpreadsheet, type ParsedSheet, type SheetMerge } from "./sheet-parse";
import {
  DEFAULT_ROW_H,
  KIND_CENTERED,
  KIND_DATE,
  KIND_NUMBER,
  cellRef,
  colName,
  edgeOfData,
  firstOffsetAtOrAfter,
  offsetIndex,
  parseRangeRef,
  rangeRef,
  selectionBounds,
  selectionRef,
  selectionStats,
  selectionToHtml,
  selectionToTsv,
  type CellPos,
  type Selection,
} from "./sheet/model";
import type { SheetWorkerRequest, SheetWorkerResponse } from "./sheet.worker";
import { ZoomWrapper } from "./ZoomWrapper";
import type { ViewerProps } from "./types";
import "./sheet/sheet.css";

const ROW_H = DEFAULT_ROW_H;
const HEADER_H = 24;
const ROWNUM_W = 56;
const MAX_FROZEN_ROWS = 100;
const MAX_FROZEN_COLS = 30;
const MAX_FIND_MATCHES = 10_000;

export interface Grid {
  name: string;
  rows: number;
  cols: number;
  merges?: SheetMerge[];
  cell(r: number, c: number): string;
  colWidth(c: number): number;
  rowHeight?(r: number): number;
  formula?(r: number, c: number): string;
  align?(r: number, c: number): "right" | "center" | undefined;
  freeze?: { rows: number; cols: number };
}

export function toGrid(s: ParsedSheet): Grid {
  const kinds = s.kinds;
  const formulas = s.formulas;
  const rowHeights = s.rowHeights;
  return {
    name: s.name,
    rows: s.rows,
    cols: s.cols,
    merges: s.merges,
    cell: (r, c) => s.cells[r]?.[c] ?? "",
    colWidth: (c) => s.colWidths[c] ?? DEFAULT_COL_W,
    rowHeight: rowHeights ? (r) => rowHeights[r] ?? ROW_H : undefined,
    formula: formulas ? (r, c) => formulas[r]?.[c] ?? "" : undefined,
    align: kinds
      ? (r, c) => {
          const kind = kinds[r * s.cols + c];
          return kind === KIND_NUMBER || kind === KIND_DATE ? "right" : kind === KIND_CENTERED ? "center" : undefined;
        }
      : undefined,
    freeze: s.freeze,
  };
}

/** Shown when the sheet had rows or columns dropped. */
export function SheetTruncatedNotice({ sheet }: { sheet?: ParsedSheet }) {
  if (!sheet || !sheet.truncated) return null;

  const parts: string[] = [];
  if (sheet.rowsTruncated) {
    if (sheet.totalRows !== undefined) {
      parts.push(`Showing the first ${sheet.rows.toLocaleString()} of ${sheet.totalRows.toLocaleString()} rows.`);
    } else {
      parts.push(`Showing the first ${sheet.rows.toLocaleString()} rows. The rest of the file is not shown.`);
    }
  }

  if (sheet.totalCols !== undefined) {
    parts.push(`Showing the first ${sheet.cols.toLocaleString()} of ${sheet.totalCols.toLocaleString()} columns.`);
  }

  return (
    <p className="sheet-truncated" role="status">
      {parts.join(" ")}
    </p>
  );
}

export function parseWorkbook(
  buf: ArrayBuffer,
  detection: Detection,
  signal: AbortSignal,
): Promise<ParsedSheet[]> {
  if (typeof Worker === "undefined") {
    return Promise.resolve().then(() => {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      return parseSpreadsheet(buf, detection);
    });
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL("./sheet.worker.ts", import.meta.url), { type: "module" });
  } catch {
    if (signal.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    try {
      return Promise.resolve(parseSpreadsheet(buf, detection));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  return new Promise<ParsedSheet[]>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      settled = true;
      signal.removeEventListener("abort", onAbort);
      worker.terminate();
    };

    const onAbort = () => {
      if (settled) return;
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };

    if (signal.aborted) {
      worker.terminate();
      return reject(new DOMException("Aborted", "AbortError"));
    }

    signal.addEventListener("abort", onAbort, { once: true });

    worker.onmessage = (e: MessageEvent<SheetWorkerResponse>) => {
      if (settled) return;
      const data = e.data;
      cleanup();
      if (data.ok) {
        resolve(data.sheets);
      } else {
        reject(new CorruptFileError(data.error));
      }
    };

    worker.onerror = (e) => {
      if (settled) return;
      cleanup();
      reject(new CorruptFileError(e.message || "Failed to parse spreadsheet in worker"));
    };

    const req: SheetWorkerRequest = {
      id: 1,
      buffer: buf,
      options: { ext: detection.ext, by: detection.by },
    };
    worker.postMessage(req, [buf]);
  });
}

interface FindMatch {
  sheet: number;
  r: number;
  c: number;
}

interface FindState {
  query: string;
  opts: FindOptions;
  allSheets: boolean;
  matches: FindMatch[];
  index: number;
}

interface FindMarks {
  hits: Set<string>;
  current?: string;
}

// ponytail: the find scan runs on the main thread over the in-memory model;
// move it to the sheet worker if typing stutters on a 500k-cell workbook.
function computeMatches(
  sheets: ParsedSheet[],
  sheetIndex: number,
  query: string,
  opts: FindOptions,
  allSheets: boolean,
): FindMatch[] {
  if (!query) return [];
  const out: FindMatch[] = [];
  const first = allSheets ? 0 : sheetIndex;
  const last = allSheets ? sheets.length - 1 : sheetIndex;
  for (let s = first; s <= last; s++) {
    const sheet = sheets[s];
    if (!sheet) continue;
    for (let r = 0; r < sheet.rows; r++) {
      const row = sheet.cells[r];
      for (let c = 0; c < sheet.cols; c++) {
        const value = row?.[c] ?? "";
        const formula = sheet.formulas?.[r]?.[c];
        if (!value && !formula) continue;
        if ((value && findAll(value, query, opts).length > 0) || (formula && findAll(formula, query, opts).length > 0)) {
          out.push({ sheet: s, r, c });
          if (out.length >= MAX_FIND_MATCHES) return out;
        }
      }
    }
  }
  return out;
}

function aggregate(n: number): string {
  return n.toLocaleString(undefined, { maximumFractionDigits: 6 });
}

/** Renders only the visible window of cells, so million-row sheets scroll smoothly. */
export function VirtualGrid({
  grid,
  active = true,
  selection,
  onSelect,
  reveal,
  findMarks,
  onSheetStep,
}: {
  grid: Grid;
  active?: boolean;
  selection?: Selection;
  onSelect?: (selection: Selection) => void;
  reveal?: { r: number; c: number; seq: number };
  findMarks?: FindMarks;
  onSheetStep?: (delta: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, left: 0, w: 800, h: 600 });
  const [localSel, setLocalSel] = useState<Selection>(() => ({ anchor: { r: 0, c: 0 }, focus: { r: 0, c: 0 } }));
  const sel = selection ?? localSel;
  const zoomRef = useRef(1);
  const dragging = useRef(false);
  const dragAnchor = useRef<CellPos>({ r: 0, c: 0 });

  const colOffsets = useMemo(() => {
    const o = new Float64Array(grid.cols + 1);
    for (let c = 0; c < grid.cols; c++) o[c + 1] = o[c]! + grid.colWidth(c);
    return o;
  }, [grid]);

  const rowOffsets = useMemo(() => {
    const o = new Float64Array(grid.rows + 1);
    for (let r = 0; r < grid.rows; r++) {
      const h = grid.rowHeight?.(r) ?? ROW_H;
      o[r + 1] = o[r]! + (Number.isFinite(h) ? Math.max(0, h) : ROW_H);
    }
    return o;
  }, [grid]);

  const totalW = colOffsets[grid.cols] ?? 0;
  const totalH = rowOffsets[grid.rows] ?? 0;
  const declaredFreezeRows = Math.min(Math.max(0, grid.freeze?.rows ?? 0), grid.rows);
  const declaredFreezeCols = Math.min(Math.max(0, grid.freeze?.cols ?? 0), grid.cols);
  // Excel shows at most the visible part of a frozen pane; keep the pinned strips small too.
  const fitFreeze = (h: number, w: number, scale: number) => ({
    rows: Math.min(declaredFreezeRows, MAX_FROZEN_ROWS, firstOffsetAtOrAfter(rowOffsets, h / scale)),
    cols: Math.min(declaredFreezeCols, MAX_FROZEN_COLS, firstOffsetAtOrAfter(colOffsets, w / scale)),
  });
  const fittedFreeze = fitFreeze(view.h, view.w, zoomRef.current || 1);
  const freezeRows = fittedFreeze.rows;
  const freezeCols = fittedFreeze.cols;
  const frozenTopH = rowOffsets[freezeRows] ?? 0;
  const frozenLeftW = colOffsets[freezeCols] ?? 0;

  const select = (next: Selection) => {
    setLocalSel(next);
    onSelect?.(next);
  };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () =>
      setView({ top: el.scrollTop, left: el.scrollLeft, w: el.clientWidth || 800, h: el.clientHeight || 600 });
    update();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, []);

  useEffect(() => {
    const up = () => {
      dragging.current = false;
    };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, []);

  useEffect(() => {
    if (!reveal) return;
    const el = ref.current;
    if (!el) return;
    const z = zoomRef.current;
    el.scrollTop = Math.max(0, ((rowOffsets[reveal.r] ?? 0) - frozenTopH - ROW_H) * z);
    el.scrollLeft = Math.max(0, ((colOffsets[reveal.c] ?? 0) - frozenLeftW - 40) * z);
    setView({ top: el.scrollTop, left: el.scrollLeft, w: el.clientWidth || 800, h: el.clientHeight || 600 });
  }, [reveal, rowOffsets, colOffsets, frozenTopH, frozenLeftW]);

  const ensureVisible = (r: number, c: number) => {
    const el = ref.current;
    if (!el) return;
    const zoom = zoomRef.current;
    const top = view.top / zoom;
    const left = view.left / zoom;
    const h = (grid.rowHeight?.(r) ?? ROW_H) || ROW_H;
    const w = grid.colWidth(c);
    const y = rowOffsets[r] ?? 0;
    const x = colOffsets[c] ?? 0;
    if (y < top + frozenTopH) el.scrollTop = Math.max(0, (y - frozenTopH) * zoom);
    else if (y + h > top + view.h / zoom) el.scrollTop = Math.max(0, (y + h - view.h / zoom) * zoom);
    if (x < left + frozenLeftW) el.scrollLeft = Math.max(0, (x - frozenLeftW) * zoom);
    else if (x + w > left + view.w / zoom) el.scrollLeft = Math.max(0, (x + w - view.w / zoom) * zoom);
    setView((v) => ({ ...v, top: el.scrollTop, left: el.scrollLeft }));
  };

  const moveTo = (next: CellPos, extend: boolean) => {
    const focus = {
      r: Math.max(0, Math.min(grid.rows - 1, next.r)),
      c: Math.max(0, Math.min(grid.cols - 1, next.c)),
    };
    select(extend ? { anchor: sel.anchor, focus } : { anchor: focus, focus });
    ensureVisible(focus.r, focus.c);
  };

  const copySelection = async () => {
    const bounds = selectionBounds(sel);
    const value = (r: number, c: number) => grid.cell(r, c);
    const tsv = selectionToTsv(value, bounds);
    const html = selectionToHtml(value, bounds);
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    try {
      if (clipboard?.write && typeof ClipboardItem !== "undefined") {
        await clipboard.write([
          new ClipboardItem({
            "text/plain": new Blob([tsv], { type: "text/plain" }),
            "text/html": new Blob([html], { type: "text/html" }),
          }),
        ]);
        return;
      }
    } catch {
      // Fall through to plain text when this platform refuses HTML clipboard items.
    }
    try {
      await clipboard?.writeText(tsv);
    } catch {
      // Clipboard permission can be denied; the selection is untouched.
    }
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!active) return;
    const target = e.target as HTMLElement;
    if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) return;
    const mod = e.ctrlKey || e.metaKey;
    const focus = sel.focus;
    const pageRows = Math.max(1, Math.floor(view.h / (ROW_H * zoomRef.current)) - 1);
    const isEmpty = (r: number, c: number) => !grid.cell(r, c) && !grid.formula?.(r, c);
    let handled = true;

    if (mod && e.key.toLowerCase() === "c") {
      void copySelection();
    } else if (mod && e.key.toLowerCase() === "a") {
      select({ anchor: { r: 0, c: 0 }, focus: { r: grid.rows - 1, c: grid.cols - 1 } });
    } else if (mod && e.key === "Home") {
      moveTo({ r: 0, c: 0 }, e.shiftKey);
    } else if (mod && e.key === "End") {
      moveTo({ r: grid.rows - 1, c: grid.cols - 1 }, e.shiftKey);
    } else if (mod && e.key === "PageDown") {
      onSheetStep?.(1);
    } else if (mod && e.key === "PageUp") {
      onSheetStep?.(-1);
    } else if (mod && e.key.startsWith("Arrow")) {
      const dr = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      const dc = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      moveTo(edgeOfData(isEmpty, grid.rows, grid.cols, focus, dr, dc), e.shiftKey);
    } else if (e.key === "ArrowDown") {
      moveTo({ r: focus.r + 1, c: focus.c }, e.shiftKey);
    } else if (e.key === "ArrowUp") {
      moveTo({ r: focus.r - 1, c: focus.c }, e.shiftKey);
    } else if (e.key === "ArrowRight") {
      moveTo({ r: focus.r, c: focus.c + 1 }, e.shiftKey);
    } else if (e.key === "ArrowLeft") {
      moveTo({ r: focus.r, c: focus.c - 1 }, e.shiftKey);
    } else if (e.key === "Home") {
      moveTo({ r: focus.r, c: 0 }, e.shiftKey);
    } else if (e.key === "PageDown") {
      moveTo({ r: focus.r + pageRows, c: focus.c }, e.shiftKey);
    } else if (e.key === "PageUp") {
      moveTo({ r: focus.r - pageRows, c: focus.c }, e.shiftKey);
    } else {
      handled = false;
    }

    if (handled) e.preventDefault();
  };

  const posFromTarget = (target: EventTarget | null) => {
    const el = target instanceof HTMLElement ? target.closest<HTMLElement>(".cell") : null;
    if (!el) return undefined;
    const r = Number(el.dataset.r);
    const c = Number(el.dataset.c);
    if (!Number.isFinite(r) || !Number.isFinite(c)) return undefined;
    return {
      pos: { r, c },
      end: {
        r: el.dataset.r2 !== undefined ? Number(el.dataset.r2) : r,
        c: el.dataset.c2 !== undefined ? Number(el.dataset.c2) : c,
      },
    };
  };

  const onMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!active) return;
    const hit = posFromTarget(e.target);
    if (!hit) return;
    e.preventDefault();
    wrapRef.current?.focus();
    dragAnchor.current = e.shiftKey ? sel.anchor : hit.pos;
    select({ anchor: dragAnchor.current, focus: hit.end });
    dragging.current = true;
  };

  const onMouseMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    const hit = posFromTarget(e.target);
    if (!hit) return;
    select({ anchor: dragAnchor.current, focus: hit.end });
  };

  const bounds = selectionBounds(sel);
  const overlapsSelection = (r: number, c: number, r2: number, c2: number) =>
    r <= bounds.r1 && r2 >= bounds.r0 && c <= bounds.c1 && c2 >= bounds.c0;

  const classFor = (r: number, c: number, r2: number, c2: number, value: string) => {
    const key = `${r}:${c}`;
    const align = grid.align ? grid.align(r, c) : /^-?[\d,.]+%?$/.test(value) ? "right" : undefined;
    const activeCell = sel.focus.r >= r && sel.focus.r <= r2 && sel.focus.c >= c && sel.focus.c <= c2;
    // shortcut: wrap only rows with a file height (or explicit newlines); no scrollHeight
    // autofit for rows without a height. Add measurement if files need auto-growing rows.
    const tall = (grid.rowHeight?.(r) ?? ROW_H) > ROW_H || value.includes("\n");
    return [
      "cell",
      align === "right" ? "num" : align === "center" ? "center" : "",
      r % 2 === 1 ? "zebra" : "",
      overlapsSelection(r, c, r2, c2) ? "selected" : "",
      activeCell ? "active" : "",
      findMarks?.hits.has(key) ? "find-hit" : "",
      findMarks?.current === key ? "find-current" : "",
      tall ? "wrap" : "",
    ]
      .filter(Boolean)
      .join(" ");
  };

  const buildCells = (startR: number, endR: number, startC: number, endC: number): ReactElement[] => {
    const out: ReactElement[] = [];
    const covered = new Set<string>();
    const merges = grid.merges ?? [];

    for (const m of merges) {
      const mr0 = Math.min(m.s.r, m.e.r);
      const mr1 = Math.max(m.s.r, m.e.r);
      const mc0 = Math.min(m.s.c, m.e.c);
      const mc1 = Math.max(m.s.c, m.e.c);
      if (mr0 >= endR || mr1 < startR || mc0 >= endC || mc1 < startC) continue;
      const value = grid.cell(mr0, mc0);
      const top = rowOffsets[mr0] ?? 0;
      const left = colOffsets[mc0] ?? 0;
      const width = (colOffsets[Math.min(grid.cols, mc1 + 1)] ?? totalW) - left;
      const height = (rowOffsets[Math.min(grid.rows, mr1 + 1)] ?? totalH) - top;
      const activeCell = sel.focus.r >= mr0 && sel.focus.r <= mr1 && sel.focus.c >= mc0 && sel.focus.c <= mc1;
      out.push(
        <div
          key={`m:${mr0}:${mc0}`}
          className={classFor(mr0, mc0, mr1, mc1, value)}
          style={{ top, left, width, height }}
          data-r={mr0}
          data-c={mc0}
          data-r2={mr1}
          data-c2={mc1}
          role="gridcell"
          aria-rowindex={mr0 + 1}
          aria-colindex={mc0 + 1}
          aria-rowspan={mr1 - mr0 + 1}
          aria-colspan={mc1 - mc0 + 1}
          aria-selected={activeCell || undefined}
          title={value.length > 30 ? value : undefined}
        >
          {value}
        </div>,
      );
      for (let r = Math.max(startR, mr0); r <= Math.min(endR - 1, mr1); r++) {
        for (let c = Math.max(startC, mc0); c <= Math.min(endC - 1, mc1); c++) {
          covered.add(`${r}:${c}`);
        }
      }
    }

    for (let r = startR; r < endR; r++) {
      const top = rowOffsets[r] ?? 0;
      const height = (rowOffsets[r + 1] ?? top) - top;
      if (height <= 0) continue;
      for (let c = startC; c < endC; c++) {
        if (covered.has(`${r}:${c}`)) continue;
        const value = grid.cell(r, c);
        const activeCell = sel.focus.r === r && sel.focus.c === c;
        out.push(
          <div
            key={`${r}:${c}`}
            className={classFor(r, c, r, c, value)}
            style={{ top, left: colOffsets[c] ?? 0, width: grid.colWidth(c), height }}
            data-r={r}
            data-c={c}
            role="gridcell"
            aria-rowindex={r + 1}
            aria-colindex={c + 1}
            aria-selected={activeCell || undefined}
            title={value.length > 30 ? value : undefined}
          >
            {value}
          </div>,
        );
      }
    }
    return out;
  };

  const inCols = (c: number) => c >= bounds.c0 && c <= bounds.c1;
  const inRows = (r: number) => r >= bounds.r0 && r <= bounds.r1;

  return (
    <div
      className="sheet-grid-wrap"
      role="grid"
      aria-label={`${grid.name} spreadsheet`}
      aria-rowcount={grid.rows}
      aria-colcount={grid.cols}
      aria-readonly="true"
      tabIndex={0}
      ref={wrapRef}
      onKeyDown={onKeyDown}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={() => {
        dragging.current = false;
      }}
    >
      <ZoomWrapper
        className="grid-scroll"
        containerRef={ref}
        onScroll={(e) => {
          const { scrollTop, scrollLeft } = e.currentTarget;
          setView((v) => ({ ...v, top: scrollTop, left: scrollLeft }));
        }}
        dataTestId="sheet-grid"
        active={active}
      >
        {(zoom) => {
          const scale = zoom || 1;
          zoomRef.current = scale;
          const fit = fitFreeze(view.h, view.w, scale);
          const frozenRows = fit.rows;
          const frozenCols = fit.cols;
          const frozenTop = rowOffsets[frozenRows] ?? 0;
          const frozenLeft = colOffsets[frozenCols] ?? 0;
          const stickyTop = view.top / scale;
          const stickyLeft = view.left / scale;
          const r0 = Math.max(frozenRows, offsetIndex(rowOffsets, stickyTop) - 5);
          const r1 = Math.min(grid.rows, firstOffsetAtOrAfter(rowOffsets, stickyTop + view.h / scale) + 5);
          const c0 = Math.max(frozenCols, offsetIndex(colOffsets, stickyLeft) - 2);
          const c1 = Math.min(grid.cols, firstOffsetAtOrAfter(colOffsets, stickyLeft + view.w / scale) + 2);
          const colHeads: ReactElement[] = [];
          for (let c = c0; c < c1; c++) {
            colHeads.push(
              <div key={c} className={`col-head${inCols(c) ? " hl" : ""}`} style={{ left: colOffsets[c], width: grid.colWidth(c) }}>
                {colName(c)}
              </div>,
            );
          }
          const rowHeads: ReactElement[] = [];
          for (let r = r0; r < r1; r++) {
            const top = rowOffsets[r] ?? 0;
            const height = (rowOffsets[r + 1] ?? top) - top;
            if (height <= 0) continue;
            rowHeads.push(
              <div key={r} className={`row-head${inRows(r) ? " hl" : ""}`} style={{ top, height, lineHeight: `${height}px` }}>
                {r + 1}
              </div>,
            );
          }
          const frozenColHeads: ReactElement[] = [];
          for (let c = 0; c < frozenCols; c++) {
            frozenColHeads.push(
              <div key={c} className={`col-head${inCols(c) ? " hl" : ""}`} style={{ left: colOffsets[c], width: grid.colWidth(c) }}>
                {colName(c)}
              </div>,
            );
          }
          const frozenRowHeads: ReactElement[] = [];
          for (let r = 0; r < frozenRows; r++) {
            const top = rowOffsets[r] ?? 0;
            const height = (rowOffsets[r + 1] ?? top) - top;
            if (height <= 0) continue;
            frozenRowHeads.push(
              <div key={r} className={`row-head${inRows(r) ? " hl" : ""}`} style={{ top, height, lineHeight: `${height}px` }}>
                {r + 1}
              </div>,
            );
          }

          return (
            <div className="grid-canvas" style={{ width: totalW + ROWNUM_W, height: totalH + HEADER_H }}>
              <div className="grid-cols" style={{ top: stickyTop, left: ROWNUM_W, width: totalW }}>
                {colHeads}
              </div>
              {frozenCols > 0 && (
                <div
                  className="grid-cols-frozen"
                  style={{ top: stickyTop, left: stickyLeft + ROWNUM_W, width: frozenLeft, height: HEADER_H }}
                >
                  {frozenColHeads}
                </div>
              )}
              <div className="grid-rows" style={{ left: stickyLeft, top: HEADER_H, height: totalH }}>
                {rowHeads}
              </div>
              {frozenRows > 0 && (
                <div
                  className="grid-rows-frozen"
                  style={{ left: stickyLeft, top: stickyTop + HEADER_H, width: ROWNUM_W, height: frozenTop }}
                >
                  {frozenRowHeads}
                </div>
              )}
              <div className="grid-corner" style={{ top: stickyTop, left: stickyLeft }} />
              <div className="grid-cells" style={{ top: HEADER_H, left: ROWNUM_W, width: totalW, height: totalH }}>
                {buildCells(r0, r1, c0, c1)}
              </div>
              {frozenRows > 0 && (
                <div
                  className="grid-frozen grid-frozen-top"
                  style={{ top: stickyTop + HEADER_H, left: ROWNUM_W, width: totalW, height: frozenTop }}
                >
                  {buildCells(0, frozenRows, c0, c1)}
                </div>
              )}
              {frozenCols > 0 && (
                <div
                  className="grid-frozen grid-frozen-left"
                  style={{ top: HEADER_H, left: stickyLeft + ROWNUM_W, width: frozenLeft, height: totalH }}
                >
                  {buildCells(r0, r1, 0, frozenCols)}
                </div>
              )}
              {frozenRows > 0 && frozenCols > 0 && (
                <div
                  className="grid-frozen grid-frozen-corner"
                  style={{
                    top: stickyTop + HEADER_H,
                    left: stickyLeft + ROWNUM_W,
                    width: frozenLeft,
                    height: frozenTop,
                  }}
                >
                  {buildCells(0, frozenRows, 0, frozenCols)}
                </div>
              )}
            </div>
          );
        }}
      </ZoomWrapper>
    </div>
  );
}

export default function SheetViewer({ source, detection, onReady, active = true }: ViewerProps) {
  const sheets = useLoad(async (signal) => {
    const buf = await readAllChecked(source, signal, 256 * 1024 * 1024);
    return parseWorkbook(buf, detection, signal);
  }, [source]);
  const [activeTab, setActiveTab] = useState(0);
  const [sel, setSel] = useState<Selection>(() => ({ anchor: { r: 0, c: 0 }, focus: { r: 0, c: 0 } }));
  const [reveal, setReveal] = useState<{ r: number; c: number; seq: number }>();
  const [findOpen, setFindOpen] = useState(false);
  const [find, setFind] = useState<FindState>({
    query: "",
    opts: { caseSensitive: false, wholeWord: false },
    allSheets: false,
    matches: [],
    index: 0,
  });
  const [nameDraft, setNameDraft] = useState("A1");
  const tabsRef = useRef<HTMLDivElement>(null);
  const findRef = useRef(find);
  findRef.current = find;
  const grids = useMemo(() => (sheets ? sheets.map(toGrid) : []), [sheets]);
  const index = sheets && sheets.length ? Math.min(activeTab, sheets.length - 1) : 0;
  const activeSheet = sheets?.[index];
  const grid = grids[index];
  const focus = {
    r: grid && grid.rows > 0 ? Math.min(sel.focus.r, grid.rows - 1) : sel.focus.r,
    c: grid && grid.cols > 0 ? Math.min(sel.focus.c, grid.cols - 1) : sel.focus.c,
  };
  const selectedBounds = selectionBounds(sel);
  const stats = useMemo(
    () =>
      activeSheet
        ? selectionStats(activeSheet.numbers, activeSheet.cols, {
            r0: selectedBounds.r0,
            c0: selectedBounds.c0,
            r1: selectedBounds.r1,
            c1: selectedBounds.c1,
          })
        : { count: 0, sum: 0, average: 0 },
    [activeSheet, selectedBounds.r0, selectedBounds.c0, selectedBounds.r1, selectedBounds.c1],
  );

  useReady(!!sheets, onReady);

  useEffect(() => {
    setNameDraft(selectionRef(sel));
  }, [sel]);

  useEffect(() => {
    const activeTabEl = tabsRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    activeTabEl?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [index]);

  const showMatch = useCallback((match: FindMatch) => {
    setActiveTab(match.sheet);
    setSel({ anchor: { r: match.r, c: match.c }, focus: { r: match.r, c: match.c } });
    setReveal((prev) => ({ r: match.r, c: match.c, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const openFind = useCallback(() => setFindOpen(true), []);

  const stepFind = useCallback(
    (delta: number) => {
      const current = findRef.current;
      if (!current.matches.length) return;
      const nextIndex = (current.index + delta + current.matches.length) % current.matches.length;
      setFind({ ...current, index: nextIndex });
      const match = current.matches[nextIndex];
      if (match) showMatch(match);
    },
    [showMatch],
  );

  const nextFind = useCallback(() => stepFind(1), [stepFind]);
  const prevFind = useCallback(() => stepFind(-1), [stepFind]);

  useFindShortcut(active, openFind, nextFind, prevFind);

  const handleFindQuery = useCallback(
    (query: string, opts: FindOptions) => {
      const matches = sheets ? computeMatches(sheets, index, query, opts, find.allSheets) : [];
      setFind({ query, opts, allSheets: find.allSheets, matches, index: 0 });
      if (matches[0]) showMatch(matches[0]);
    },
    [sheets, index, find.allSheets, showMatch],
  );

  const toggleAllSheets = (checked: boolean) => {
    const matches = sheets && find.query ? computeMatches(sheets, index, find.query, find.opts, checked) : [];
    setFind((prev) => ({ ...prev, allSheets: checked, matches, index: 0 }));
    if (matches[0]) showMatch(matches[0]);
  };

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFind((prev) => ({ ...prev, query: "", matches: [], index: 0 }));
  }, []);

  const selectTab = useCallback(
    (next: number) => {
      if (!sheets?.length) return;
      const n = ((next % sheets.length) + sheets.length) % sheets.length;
      setActiveTab(n);
      setSel({ anchor: { r: 0, c: 0 }, focus: { r: 0, c: 0 } });
      setReveal(undefined);
      setFind((prev) =>
        prev.query && !prev.allSheets
          ? { ...prev, matches: computeMatches(sheets, n, prev.query, prev.opts, false), index: 0 }
          : prev,
      );
    },
    [sheets],
  );

  if (!sheets) return <Loading label="Reading workbook…" />;

  const formula = grid?.formula?.(focus.r, focus.c) ?? activeSheet?.formulas?.[focus.r]?.[focus.c] ?? "";
  const value = grid?.cell(focus.r, focus.c) ?? "";
  const formulaText = formula ? `=${formula}${value ? "" : " (no cached value)"}` : value;
  const findMarks: FindMarks | undefined = find.query && find.matches.length
    ? (() => {
        const hits = new Set<string>();
        for (const match of find.matches) if (match.sheet === index) hits.add(`${match.r}:${match.c}`);
        const current = find.matches[Math.min(find.index, find.matches.length - 1)];
        return { hits, current: current && current.sheet === index ? `${current.r}:${current.c}` : undefined };
      })()
    : undefined;

  return (
    <div className="viewer sheet-viewer">
      <Toolbar>
        <input
          className="sheet-namebox"
          aria-label="Name box"
          name="sheet-cell-ref"
          autoComplete="off"
          title="Go to a cell or range (B7 or A1:C9)"
          value={nameDraft}
          spellCheck={false}
          onChange={(e) => setNameDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              const parsed = grid ? parseRangeRef(nameDraft) : undefined;
              if (parsed && grid) {
                const clamp = (p: CellPos) => ({
                  r: Math.max(0, Math.min(grid.rows - 1, p.r)),
                  c: Math.max(0, Math.min(grid.cols - 1, p.c)),
                });
                const next = { anchor: clamp(parsed.anchor), focus: clamp(parsed.focus) };
                setSel(next);
                setReveal((prev) => ({ r: next.focus.r, c: next.focus.c, seq: (prev?.seq ?? 0) + 1 }));
                setNameDraft(selectionRef(next));
              } else {
                setNameDraft(selectionRef(sel));
              }
            } else if (e.key === "Escape") {
              e.preventDefault();
              setNameDraft(selectionRef(sel));
            }
          }}
          onBlur={() => setNameDraft(selectionRef(sel))}
        />
        <span className="sheet-fx-mark" aria-hidden="true">
          fx
        </span>
        <input
          className="sheet-formula"
          aria-label="Formula bar"
          name="sheet-formula"
          autoComplete="off"
          value={formulaText}
          readOnly
          spellCheck={false}
        />
        {findOpen && (
          <label className="sheet-find-all">
            <input type="checkbox" checked={find.allSheets} onChange={(e) => toggleAllSheets(e.currentTarget.checked)} />
            All sheets
          </label>
        )}
        <Spacer />
        <span className="muted small">
          {grid ? `${grid.rows.toLocaleString()} rows × ${grid.cols.toLocaleString()} columns` : "Empty workbook"}
        </span>
        <span className="muted small">{detection.label}</span>
      </Toolbar>
      <SheetTruncatedNotice sheet={activeSheet} />
      {grid && grid.rows > 0 ? (
        <VirtualGrid
          key={activeTab}
          grid={grid}
          active={active}
          selection={sel}
          onSelect={setSel}
          reveal={reveal}
          findMarks={findMarks}
          onSheetStep={(delta) => selectTab(index + delta)}
        />
      ) : (
        <div className="center-msg">This sheet is empty.</div>
      )}
      {grids.length > 1 && (
        <div className="sheet-tabs" role="tablist" ref={tabsRef}>
          {grids.map((g, i) => (
            <button
              key={g.name}
              type="button"
              role="tab"
              aria-selected={i === index}
              className={i === index ? "active" : ""}
              title={`${g.name} — used range ${rangeRef(g.rows, g.cols) || "none"}`}
              onClick={() => selectTab(i)}
            >
              {g.name}
            </button>
          ))}
        </div>
      )}
      <div className="sheet-status">
        <span aria-live="polite" className="sheet-status-agg">
          {selectionRef(sel)}
          {stats.count > 0
            ? ` · Count ${stats.count} · Sum ${aggregate(stats.sum)} · Average ${aggregate(stats.average)}`
            : ""}
        </span>
        {findOpen && find.query && find.matches.length === 0 && (
          <span className="warn" role="status">
            No matches
          </span>
        )}
        <Spacer />
        <span>Used range {grid ? rangeRef(grid.rows, grid.cols) || "none" : "none"}</span>
      </div>
      <FindBar
        open={findOpen}
        total={find.query ? find.matches.length : 0}
        index={find.query ? Math.min(find.index, Math.max(0, find.matches.length - 1)) : 0}
        onQuery={handleFindQuery}
        onNext={nextFind}
        onPrev={prevFind}
        onClose={closeFind}
      />
    </div>
  );
}
