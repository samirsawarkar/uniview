import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type UIEvent,
} from "react";
import { describeError, formatBytes } from "../core/errors";
import {
  BYTES_PER_ROW_OPTIONS,
  HEX_ROW_HEIGHT,
  asciiChar,
  formatSelection,
  hexPair,
  parseHexNeedle,
  parseOffset,
  rowScrollTop,
  rowWindow,
  textNeedle,
  type BytesPerRow,
  type SelectionFormat,
} from "../core/hex";
import type { FileSource } from "../core/types";
import { Spacer, Toolbar, useReady } from "./common";
import { HEX_PAGE, useHexPages } from "./hex/useHexPages";
import { HexSearchBar, type SearchMode } from "./hex/HexSearchBar";
import { HexInspector } from "./hex/HexInspector";
import { MAX_HITS, searchBytes } from "./hex/hex-search";
import { ZoomWrapper } from "./ZoomWrapper";
import type { ViewerProps } from "./types";
import "./hex/hex.css";

const STORAGE_KEY = "uniview.hexstate.v1";
/** Bytes decoded by the inspector: enough for int64 and a float64. */
const INSPECT_BYTES = 8;
/** Cap on one copy, so Ctrl+A on a 4 GB file does not try to build a 4 GB string. */
const MAX_COPY_BYTES = 64 * 1024;
const COPY_FORMATS: SelectionFormat[] = ["hex", "spaced", "ascii", "c", "base64"];
const DEFAULT_VIEW_HEIGHT = 600;

interface SearchState {
  needle: number[];
  ignoreAsciiCase: boolean;
  hits: number[];
  index: number;
  progress: { scanned: number; total: number } | null;
  capped: boolean;
}

function stateKey(source: FileSource): string {
  const where = source.remote
    ? `${source.remote.hostId}/${source.remote.rootId}/${source.remote.path}`
    : (source.path ?? source.name);
  return `${where}|${source.size}`;
}

function loadOffset(key: string): number {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, { offset?: number }>;
    return all[key]?.offset ?? 0;
  } catch {
    return 0;
  }
}

function saveOffset(key: string, offset: number): void {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, { offset?: number }>;
    if (all[key]?.offset === offset) return;
    all[key] = { ...all[key], offset };
    // ponytail: one entry per file, oldest dropped by insertion order; recents-sized is enough.
    for (const stale of Object.keys(all).slice(0, Math.max(0, Object.keys(all).length - 100))) delete all[stale];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    /* private mode: the position is simply not remembered */
  }
}

/** Build the needle for a find query, or null when the query cannot be a needle. */
function needleFor(query: string, mode: SearchMode): { needle: number[]; ignoreAsciiCase: boolean } | null {
  if (mode === "hex") {
    const needle = parseHexNeedle(query);
    return needle ? { needle, ignoreAsciiCase: false } : null;
  }
  if (mode === "utf16le") return { needle: textNeedle(query, "utf-16le"), ignoreAsciiCase: false };
  // Text search ignores ASCII case, so "hello" also finds "Hello" and "HELLO".
  return { needle: textNeedle(query, "utf-8"), ignoreAsciiCase: true };
}

export default function HexViewer({ source, detection, onReady, active = true }: ViewerProps) {
  const [perRow, setPerRow] = useState<BytesPerRow>(16);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewHeight, setViewHeight] = useState(0);
  const [caret, setCaret] = useState<number | null>(null);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [gotoOpen, setGotoOpen] = useState(false);
  const [gotoValue, setGotoValue] = useState("");
  const [gotoError, setGotoError] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState<SearchState | null>(null);
  const [searchError, setSearchError] = useState("");
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [copyFormat, setCopyFormat] = useState<SelectionFormat>("hex");
  const [copyNote, setCopyNote] = useState("");
  // Bumped when the zoom changes, so the page window is computed again for the new zoom.
  const [, setZoomTick] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const dumpRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef(1);
  const searchCtl = useRef<AbortController | null>(null);
  const dragging = useRef(false);
  const dragged = useRef(false);
  const dragAnchor = useRef<number | null>(null);
  const key = stateKey(source);

  const viewH = viewHeight || DEFAULT_VIEW_HEIGHT;
  const rowCount = perRow > 0 ? Math.ceil(source.size / perRow) : 0;

  // Only the rows on screen now: rowWindow maps scrollTop proportionally once the file outgrows the
  // 6 M px scrollbar, and one window at the current zoom is all the fetcher should read.
  const fetchWin = rowWindow({ totalRows: rowCount, scrollTop, viewHeight: viewH, zoom: zoomRef.current });
  const visibleWin = rowWindow({ totalRows: rowCount, scrollTop, viewHeight: viewH, zoom: zoomRef.current, overscan: 0 });
  const pageCount = Math.max(1, Math.ceil(source.size / HEX_PAGE));
  const pageOf = (row: number) => Math.max(0, Math.min(pageCount - 1, Math.floor((row * perRow) / HEX_PAGE)));
  const firstPage = pageOf(fetchWin.firstRow);
  const lastPage = Math.max(firstPage, pageOf(fetchWin.firstRow + fetchWin.count - 1));
  const pages = useHexPages(
    source,
    firstPage,
    lastPage,
    pageOf(visibleWin.firstRow),
    pageOf(visibleWin.firstRow + visibleWin.count - 1),
  );

  useEffect(() => {
    setViewHeight(scrollRef.current?.clientHeight ?? 0);
  }, []);

  // On mount, and again if the tab is reused for another file: clear the old caret and reopen where that file was left.
  const keyRef = useRef<string | null>(null);
  useEffect(() => {
    if (keyRef.current === key) return;
    keyRef.current = key;
    searchCtl.current?.abort();
    setCaret(null);
    setAnchor(null);
    setSearch(null);
    setSearchOpen(false);
    setCopyNote("");
    setScrollTop(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    const saved = loadOffset(key);
    if (saved > 0) scrollToRow(Math.floor(saved / perRow));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const byteAt = (offset: number): number | undefined => {
    const pageIndex = Math.floor(offset / HEX_PAGE);
    const page = pages.get(pageIndex);
    if (!page) return undefined;
    const index = offset - pageIndex * HEX_PAGE;
    return index < page.length ? page[index] : undefined;
  };

  const scrollToRow = (rowIndex: number) => {
    const top = rowScrollTop({ rowIndex, totalRows: rowCount, viewHeight: viewH, zoom: zoomRef.current });
    if (scrollRef.current) scrollRef.current.scrollTop = top;
    setScrollTop(top);
    const topRow = rowWindow({ totalRows: rowCount, scrollTop: top, viewHeight: viewH, zoom: zoomRef.current, overscan: 0 }).firstRow;
    saveOffset(key, topRow * perRow);
  };

  const jumpTo = (offset: number) => {
    const clamped = Math.max(0, Math.min(offset, Math.max(0, source.size - 1)));
    setCaret(clamped);
    setAnchor(null);
    setCopyNote("");
    scrollToRow(Math.floor(clamped / perRow));
  };

  // Save the top offset while scrolling too, so reopening lands where the user left off.
  useEffect(() => {
    if (rowCount === 0) return;
    const timer = setTimeout(() => {
      const topRow = rowWindow({ totalRows: rowCount, scrollTop, viewHeight: viewH, zoom: zoomRef.current, overscan: 0 }).firstRow;
      saveOffset(key, topRow * perRow);
    }, 250);
    return () => clearTimeout(timer);
  }, [key, rowCount, scrollTop, viewH, perRow]);

  const applyGoto = () => {
    const value = parseOffset(gotoValue);
    if (value === null) {
      setGotoError("Enter a hex (0x1A2B, 1A2B) or decimal offset");
      return;
    }
    setGotoError("");
    setGotoValue("");
    setGotoOpen(false);
    jumpTo(value);
  };

  const runSearch = (query: string, mode: SearchMode) => {
    const parsed = needleFor(query, mode);
    if (!parsed || parsed.needle.length === 0) {
      setSearchError(mode === "hex" ? "Hex bytes need an even number of hex digits" : "Enter something to find");
      return;
    }
    setSearchError("");
    searchCtl.current?.abort();
    const ctrl = new AbortController();
    searchCtl.current = ctrl;
    const base: SearchState = {
      needle: parsed.needle,
      ignoreAsciiCase: parsed.ignoreAsciiCase,
      hits: [],
      index: 0,
      progress: { scanned: 0, total: source.size },
      capped: false,
    };
    setSearch(base);
    void (async () => {
      try {
        const result = await searchBytes(source, parsed.needle, {
          ignoreAsciiCase: parsed.ignoreAsciiCase,
          signal: ctrl.signal,
          onProgress: (scanned, total) => {
            if (ctrl.signal.aborted) return;
            setSearch((current) => (current ? { ...current, progress: { scanned, total } } : current));
          },
        });
        if (ctrl.signal.aborted) return;
        const hits = result.hits;
        setSearch({ ...base, hits, progress: null, capped: hits.length >= MAX_HITS });
        if (hits.length === 0) setSearchError("Not found");
        else jumpTo(hits[0]!);
      } catch (error) {
        if (ctrl.signal.aborted) return;
        setSearch(null);
        setSearchError(describeError(error));
      }
    })();
  };

  const stepSearch = (step: 1 | -1) => {
    if (!search || search.hits.length === 0) return;
    const total = search.hits.length;
    const index = (search.index + step + total) % total;
    setSearch({ ...search, index });
    jumpTo(search.hits[index]!);
  };

  const cancelSearch = () => {
    searchCtl.current?.abort();
    searchCtl.current = null;
    setSearch((current) => (current ? { ...current, progress: null } : current));
  };

  const selectionStart = anchor !== null && caret !== null && anchor !== caret ? Math.min(anchor, caret) : null;
  const selectionEnd = selectionStart !== null ? Math.max(anchor!, caret!) : null;

  const copySelection = async () => {
    if (selectionStart === null || selectionEnd === null) return;
    const end = Math.min(selectionEnd + 1, selectionStart + MAX_COPY_BYTES);
    try {
      const bytes = new Uint8Array(await source.readRange(selectionStart, end));
      await navigator.clipboard?.writeText(formatSelection(bytes, copyFormat));
      setCopyNote(bytes.length < selectionEnd - selectionStart + 1 ? `Copied the first ${bytes.length} bytes` : `Copied ${bytes.length} bytes`);
    } catch (error) {
      setCopyNote(`Cannot copy: ${describeError(error)}`);
    }
  };

  // Click or drag picks the byte; the caret and the selection feed the status bar and the inspector.
  const offsetOf = (target: EventTarget | null): number | null => {
    const element = (target as HTMLElement | null)?.closest(".hex-byte, .hex-char") as HTMLElement | null;
    const offset = Number(element?.dataset.offset);
    return Number.isFinite(offset) ? offset : null;
  };

  const selectTo = (offset: number, anchorValue: number | null) => {
    setAnchor(anchorValue);
    setCaret(offset);
    setCopyNote("");
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    const editing =
      !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
    const command = (event.ctrlKey || event.metaKey) && !event.altKey;

    if (event.key === "F3") {
      event.preventDefault();
      stepSearch(event.shiftKey ? -1 : 1);
      return;
    }
    if (editing) return;

    if (command && !event.shiftKey) {
      const keyName = event.key.toLowerCase();
      if (keyName === "g") {
        event.preventDefault();
        setGotoOpen(true);
        setGotoValue("");
        setGotoError("");
        return;
      }
      if (keyName === "f") {
        event.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (keyName === "c" && selectionStart !== null) {
        event.preventDefault();
        void copySelection();
        return;
      }
      if (keyName === "a" && source.size > 0) {
        event.preventDefault();
        setAnchor(0);
        setCaret(source.size - 1);
        return;
      }
      if (keyName === "home" || keyName === "end") {
        event.preventDefault();
        jumpTo(keyName === "home" ? 0 : source.size - 1);
        return;
      }
      return;
    }

    if (event.key === "Escape") {
      setSearchOpen(false);
      setGotoOpen(false);
      setSearchError("");
      return;
    }
    if (caret === null) return;
    const stepKeys: Record<string, number> = {
      ArrowRight: 1,
      ArrowLeft: -1,
      ArrowDown: perRow,
      ArrowUp: -perRow,
      PageDown: perRow * Math.max(1, Math.floor(viewH / HEX_ROW_HEIGHT)),
      PageUp: -perRow * Math.max(1, Math.floor(viewH / HEX_ROW_HEIGHT)),
      Home: -caret,
      End: source.size - 1 - caret,
    };
    const step = stepKeys[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(caret + step, Math.max(0, source.size - 1)));
    setAnchor(event.shiftKey ? (anchor ?? caret) : next);
    setCaret(next);
    // Past the 6 M px scroll cap scrollTop is not rowHeight-scaled, so ask rowWindow where the view really is.
    const win = rowWindow({ totalRows: rowCount, scrollTop, viewHeight: viewH, zoom: zoomRef.current });
    const row = Math.floor(next / perRow);
    if (row < win.firstRow || row >= win.firstRow + win.count) scrollToRow(row);
  };

  const keyHandler = useRef(onKeyDown);
  keyHandler.current = onKeyDown;
  useEffect(() => {
    if (!active) return;
    const handler = (event: KeyboardEvent) => keyHandler.current(event);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [active]);

  // Unmounting the viewer must stop a running scan, or it keeps reading the rest of the file for nobody.
  useEffect(() => () => searchCtl.current?.abort(), []);

  // Linked hover: a byte and its ASCII twin light up together, without a re-render per mouse move.
  const onHover = (event: ReactMouseEvent<HTMLDivElement>) => {
    const element = (event.target as HTMLElement).closest(".hex-byte, .hex-char") as HTMLElement | null;
    const dump = dumpRef.current;
    if (!dump) return;
    for (const node of dump.querySelectorAll(".is-hover")) node.classList.remove("is-hover");
    if (!element) return;
    const offset = element.dataset.offset;
    if (offset === undefined) return;
    for (const node of dump.querySelectorAll(`.hex-byte[data-offset="${offset}"], .hex-char[data-offset="${offset}"]`)) {
      node.classList.add("is-hover");
    }
  };

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const top = event.currentTarget.scrollTop;
    setScrollTop(top);
    setViewHeight(event.currentTarget.clientHeight);
  };

  const inspectBytes = (): Uint8Array => {
    if (caret === null) return new Uint8Array(0);
    const out: number[] = [];
    for (let i = 0; i < INSPECT_BYTES; i++) {
      const byte = byteAt(caret + i);
      if (byte === undefined) break;
      out.push(byte);
    }
    return new Uint8Array(out);
  };

  const windowPagesReady =
    source.size === 0 ||
    Array.from({ length: lastPage - firstPage + 1 }, (_, index) => firstPage + index).every((page) => pages.has(page));
  useReady(windowPagesReady, onReady);

  if (source.size === 0) {
    return (
      <div className="viewer hex-viewer">
        <Toolbar>
          <span className="muted small">
            {detection.label} · {formatBytes(source.size)}
          </span>
        </Toolbar>
        <div className="center-msg hex-empty" data-testid="hex-empty">
          This file is empty (0 bytes)
        </div>
      </div>
    );
  }

  return (
    <div className="viewer hex-viewer">
      <Toolbar>
        <span className="muted small">
          {detection.label} · {formatBytes(source.size)}
        </span>
        <label className="muted small">
          Bytes/row{" "}
          <select
            aria-label="Bytes per row"
            value={perRow}
            onChange={(event) => {
              const next = Number(event.target.value) as BytesPerRow;
              // Keep the same byte at the top instead of the same scroll offset.
              const topRow = rowWindow({ totalRows: rowCount, scrollTop, viewHeight: viewH, zoom: zoomRef.current, overscan: 0 }).firstRow;
              const top = rowScrollTop({
                rowIndex: Math.floor((topRow * perRow) / next),
                totalRows: Math.ceil(source.size / next),
                viewHeight: viewH,
                zoom: zoomRef.current,
              });
              setPerRow(next);
              setCaret(null);
              setAnchor(null);
              if (scrollRef.current) scrollRef.current.scrollTop = top;
              setScrollTop(top);
            }}
          >
            {BYTES_PER_ROW_OPTIONS.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
        {gotoOpen ? (
          <span className="hex-goto">
            <input
              aria-label="Go to offset"
              placeholder="1A2B or 6699"
              autoFocus
              value={gotoValue}
              onChange={(event) => setGotoValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  applyGoto();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setGotoOpen(false);
                  setGotoError("");
                }
              }}
              style={{ width: "9rem" }}
            />
          </span>
        ) : (
          <button onClick={() => setGotoOpen(true)} title="Ctrl+G">
            Go to…
          </button>
        )}
        <button onClick={() => setSearchOpen(true)} title="Ctrl+F">
          Find
        </button>
        <button
          aria-label="Data inspector"
          className={inspectorOpen ? "active" : ""}
          onClick={() => setInspectorOpen((open) => !open)}
        >
          Inspector
        </button>
        <Spacer />
        {gotoError && <span className="warn small">{gotoError}</span>}
        {searchError && <span className="warn small">{searchError}</span>}
      </Toolbar>

      <HexSearchBar
        open={searchOpen}
        progress={search?.progress ?? null}
        hits={search?.hits.length ?? 0}
        index={search?.index ?? 0}
        capped={search?.capped ?? false}
        onSearch={runSearch}
        onCancel={cancelSearch}
        onNext={() => stepSearch(1)}
        onPrev={() => stepSearch(-1)}
        onClose={() => {
          setSearchOpen(false);
          cancelSearch();
          setSearchError("");
        }}
      />

      <div className="hex-body">
        <ZoomWrapper active={active} containerRef={scrollRef} onScroll={onScroll} dataTestId="hex-scroll" className="scroll hex-scroll">
          {(zoom) => {
            if (zoomRef.current !== zoom) {
              zoomRef.current = zoom;
              // The fetch window above was computed for the old zoom; recompute it once this render commits.
              queueMicrotask(() => setZoomTick((tick) => tick + 1));
            }
            const win = rowWindow({ totalRows: rowCount, scrollTop, viewHeight: viewH, zoom });
            const nodes: ReactNode[] = [];
            let noticePage = -1;
            for (let index = 0; index < win.count; index++) {
              const rowIndex = win.firstRow + index;
              const offset = rowIndex * perRow;
              if (offset >= source.size) break;
              const pageIndex = Math.floor(offset / HEX_PAGE);
              if (pages.get(pageIndex) === null) {
                if (noticePage !== pageIndex) {
                  noticePage = pageIndex;
                  const start = pageIndex * HEX_PAGE;
                  const end = Math.min(source.size, start + HEX_PAGE) - 1;
                  nodes.push(
                    <div className="hex-unreadable" key={`bad-${pageIndex}`} role="status">
                      Cannot read bytes 0x{start.toString(16)}–0x{end.toString(16)}
                    </div>,
                  );
                }
                continue;
              }
              nodes.push(
                <div className="hex-row" data-offset={offset} key={offset}>
                  <span className="hex-off">{offset.toString(16).padStart(8, "0")}</span>
                  <span className="hex-bytes">
                    {Array.from({ length: Math.min(perRow, source.size - offset) }, (_, i) => {
                      const target = offset + i;
                      const byte = byteAt(target);
                      const classes = ["hex-byte"];
                      if (i === Math.floor(perRow / 2) - 1) classes.push("half");
                      if (caret === target) classes.push("is-caret");
                      if (selectionStart !== null && target >= selectionStart && target <= selectionEnd!) classes.push("is-selection");
                      if (search?.hits[search.index] === target) classes.push("is-hit");
                      return (
                        <span className={classes.join(" ")} data-offset={target} key={i}>
                          {byte === undefined ? "??" : hexPair(byte)}
                        </span>
                      );
                    })}
                  </span>
                  <span className="hex-ascii">
                    {Array.from({ length: Math.min(perRow, source.size - offset) }, (_, i) => {
                      const target = offset + i;
                      const byte = byteAt(target);
                      const classes = ["hex-char"];
                      if (caret === target) classes.push("is-caret");
                      if (selectionStart !== null && target >= selectionStart && target <= selectionEnd!) classes.push("is-selection");
                      return (
                        <span className={classes.join(" ")} data-offset={target} key={i}>
                          {byte === undefined ? "." : asciiChar(byte)}
                        </span>
                      );
                    })}
                  </span>
                </div>,
              );
            }
            return (
              <div
                className="hex-dump"
                data-testid="hex"
                ref={dumpRef}
                style={{ height: win.spacerPx }}
                onMouseOver={onHover}
                onMouseLeave={() => {
                  for (const node of dumpRef.current?.querySelectorAll(".is-hover") ?? []) node.classList.remove("is-hover");
                }}
                onClick={(event) => {
                  // The click that closes a drag keeps the dragged range.
                  if (dragged.current) {
                    dragged.current = false;
                    return;
                  }
                  const offset = offsetOf(event.target);
                  if (offset === null) return;
                  selectTo(offset, event.shiftKey && caret !== null ? caret : null);
                }}
                onMouseDown={(event) => {
                  const offset = offsetOf(event.target);
                  dragging.current = offset !== null;
                  dragged.current = false;
                  if (offset === null) return;
                  const from = event.shiftKey && caret !== null ? caret : offset;
                  dragAnchor.current = from;
                  selectTo(offset, from === offset ? null : from);
                }}
                onMouseMove={(event) => {
                  if (!dragging.current || event.buttons !== 1) return;
                  const offset = offsetOf(event.target);
                  if (offset === null || offset === caret) return;
                  dragged.current = true;
                  selectTo(offset, dragAnchor.current);
                }}
                onMouseUp={() => {
                  dragging.current = false;
                }}
              >
                <div className="hex-window" style={{ top: win.padPx }}>
                  {nodes}
                </div>
              </div>
            );
          }}
        </ZoomWrapper>
        {inspectorOpen && <HexInspector offset={caret} bytes={inspectBytes()} />}
      </div>

      <div className="hex-status" data-testid="hex-status">
        <span>{source.size.toLocaleString()} bytes</span>
        <span>{caret === null ? "No byte selected" : `Offset 0x${caret.toString(16)} (${caret})`}</span>
        {caret !== null && byteAt(caret) !== undefined && (
          <span>
            Byte {byteAt(caret)} · 0x{hexPair(byteAt(caret)!)} · {asciiChar(byteAt(caret)!)}
          </span>
        )}
        {selectionStart !== null && selectionEnd !== null && (
          <span>
            Selected {selectionEnd - selectionStart + 1} bytes ({(selectionEnd - selectionStart + 1) * 8} bits)
          </span>
        )}
        {copyNote && <span>{copyNote}</span>}
        {selectionStart !== null && (
          <span className="hex-copy">
            <select aria-label="Copy format" value={copyFormat} onChange={(event) => setCopyFormat(event.target.value as SelectionFormat)}>
              {COPY_FORMATS.map((format) => (
                <option key={format} value={format}>
                  {format}
                </option>
              ))}
            </select>
            <button aria-label="Copy selection" onClick={() => void copySelection()}>
              Copy
            </button>
          </span>
        )}
      </div>
    </div>
  );
}
