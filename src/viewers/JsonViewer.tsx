import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type UIEvent,
} from "react";
import { decodeText } from "../core/zip";
import { formatBytes } from "../core/errors";
import type { FileSource } from "../core/types";
import { Loading, Spacer, Toolbar, readAllChecked, useLoad, useReady } from "./common";
import {
  MAX_ROWS,
  copyText,
  expandAll,
  expandToDepth,
  flattenJson,
  matchRowIndices,
  parseJsonText,
  prettyJson,
  rowsValue,
  visibleRowIndices,
  type JsonParse,
  type JsonParseError,
  type JsonRow,
} from "./json-tree";
import type { JsonWorkerRequest, JsonWorkerResponse } from "./json.worker";
import { CodeBlock } from "./TextViewer";
import { ZoomWrapper } from "./ZoomWrapper";
import type { ViewerProps } from "./types";
import "./json.css";

type Mode = "tree" | "pretty" | "raw";

/** Files at or above this size parse in a worker so the tab stays scrollable. */
const WORKER_MIN = 1024 * 1024;
/** Row height in unscaled CSS pixels; the virtual window maths multiplies it by the zoom. */
const ROW_H = 22;
/** Visible rows above which only a window is rendered. */
const VIRTUAL_MIN = 5_000;
const EXPANDED_SAVE_MAX = 5_000;
const STORAGE_KEY = "uniview.jsonstate.v1";
const NO_ROWS: JsonRow[] = [];

type Data =
  | { status: "idle" }
  | { status: "working" }
  | { status: "ok"; rows: JsonRow[]; truncated: boolean; note: string | null; offThread: boolean }
  | { status: "error"; error: JsonParseError }
  /** Too big to parse in-page and no worker to hand it to: only the raw text is shown. */
  | { status: "unparsed"; note: string };

interface SavedState {
  mode?: Mode;
  expanded?: string[];
  scroll?: number;
}

function storageKey(source: FileSource): string {
  const where = source.remote
    ? `${source.remote.hostId}/${source.remote.rootId}/${source.remote.path}`
    : (source.path ?? source.name);
  return `${where}|${source.size}|${source.remote?.mtime ?? 0}`;
}

function loadState(key: string): SavedState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const all = JSON.parse(raw) as Record<string, SavedState>;
    return all[key] ?? null;
  } catch {
    return null;
  }
}

function saveState(key: string, patch: SavedState): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const all = raw ? (JSON.parse(raw) as Record<string, SavedState>) : {};
    all[key] = { ...all[key], ...patch };
    const keys = Object.keys(all);
    // ponytail: one entry per file path, oldest dropped by insertion order; enough for a recents-sized list.
    for (const stale of keys.slice(0, Math.max(0, keys.length - 200))) delete all[stale];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    /* private mode: state is simply not remembered */
  }
}

/** Parse and flatten off the main thread for large files; inline parse for small ones. */
function useJsonData(text: string | undefined): Data {
  const [data, setData] = useState<Data>({ status: "idle" });

  useEffect(() => {
    if (text === undefined) {
      setData({ status: "idle" });
      return;
    }
    let cancelled = false;
    const apply = (parse: JsonParse, offThread: boolean) => {
      if (cancelled) return;
      if (!parse.ok) {
        setData({ status: "error", error: parse.error });
        return;
      }
      const flat = flattenJson(parse.value);
      setData({ status: "ok", rows: flat.rows, truncated: flat.truncated, note: parse.note, offThread });
    };
    // Above 1 MB a main-thread parse freezes the tab for seconds, so when no worker can take the
    // file the raw text is the honest answer; below 1 MB the inline parse is imperceptible.
    const inline = () => {
      if (cancelled) return;
      if (text.length >= WORKER_MIN) {
        setData({
          status: "unparsed",
          note: `${formatBytes(text.length)} is too large to parse on the main thread and the background parser is unavailable. Showing the raw text.`,
        });
        return;
      }
      apply(parseJsonText(text), false);
    };
    if (typeof Worker === "undefined") {
      inline();
      return;
    }
    let worker: Worker;
    try {
      worker = new Worker(new URL("./json.worker.ts", import.meta.url), { type: "module" });
    } catch {
      inline();
      return;
    }
    // One answer per worker: stop it as soon as it has spoken so it does not sit on its copy.
    const stop = () => worker.terminate();
    setData({ status: "working" });
    worker.onmessage = (e: MessageEvent<JsonWorkerResponse>) => {
      const msg = e.data;
      if (!msg || msg.id !== 1) return;
      stop();
      if (cancelled) return;
      if (msg.ok) {
        setData({ status: "ok", rows: msg.rows, truncated: msg.truncated, note: msg.note, offThread: true });
      } else {
        setData({ status: "error", error: msg.error });
      }
    };
    worker.onerror = () => {
      stop();
      inline();
    };
    const request: JsonWorkerRequest = { id: 1, text };
    worker.postMessage(request);
    return () => {
      cancelled = true;
      stop();
    };
  }, [text]);

  return data;
}

export default function JsonViewer({ source, onReady, active = true }: ViewerProps) {
  const text = useLoad(
    async (signal) => decodeText(new Uint8Array(await readAllChecked(source, signal, 64 * 1024 * 1024))),
    [source],
  );
  const data = useJsonData(text);
  const rows = data.status === "ok" ? data.rows : NO_ROWS;
  const key = storageKey(source);
  const [restored] = useState(() => loadState(key));
  const savedScrollRef = useRef(restored?.scroll ?? 0);
  const [mode, setMode] = useState<Mode>(restored?.mode ?? "tree");
  const [expanded, setExpanded] = useState<Set<string> | null>(
    restored?.expanded?.length ? new Set(restored.expanded) : null,
  );
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState(2);
  const [focused, setFocused] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number; row: number } | null>(null);
  const [copied, setCopied] = useState("");
  const [scrollTop, setScrollTop] = useState(0);
  const scrollTopRef = useRef(0);
  const [viewHeight, setViewHeight] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef(1);

  // A tab can be reused for another file: reload remembered state for the new key.
  const keyRef = useRef(key);
  useEffect(() => {
    if (keyRef.current === key) return;
    keyRef.current = key;
    const saved = loadState(key);
    setMode(saved?.mode ?? "tree");
    setExpanded(saved?.expanded?.length ? new Set(saved.expanded) : null);
    savedScrollRef.current = saved?.scroll ?? 0;
    setQuery("");
    setFocused(0);
    setScrollTop(0);
  }, [key]);

  const defaultExpanded = useMemo(() => (rows.length > 0 ? expandToDepth(rows, 2) : new Set<string>()), [rows]);
  const openPaths = expanded ?? defaultExpanded;
  const needle = query.trim();
  const matches = useMemo(
    () => (rows.length > 0 && needle !== "" ? matchRowIndices(rows, needle) : null),
    [rows, needle],
  );
  const visible = useMemo(
    () => (rows.length > 0 ? visibleRowIndices(rows, openPaths, matches) : []),
    [rows, openPaths, matches],
  );
  const visiblePosition = useMemo(() => {
    const map = new Map<number, number>();
    visible.forEach((rowIndex, position) => map.set(rowIndex, position));
    return map;
  }, [visible]);

  useEffect(() => {
    if (data.status !== "ok") return;
    saveState(key, {
      mode,
      expanded: expanded ? [...expanded].slice(0, EXPANDED_SAVE_MAX) : undefined,
    });
    // Scroll is written on the way out: saving on every scroll frame would hammer localStorage.
    return () => saveState(key, { scroll: scrollTopRef.current });
  }, [key, mode, expanded, data.status]);

  useEffect(() => {
    if (data.status !== "ok") return;
    const el = scrollRef.current;
    const want = savedScrollRef.current;
    savedScrollRef.current = 0;
    if (!el || !want) return;
    el.scrollTop = want;
    setScrollTop(el.scrollTop);
  }, [data.status, key]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", close);
    };
  }, [menu]);

  const focusIndex = visible.length === 0 ? 0 : Math.min(focused, visible.length - 1);
  const focusedRowIndex = visible[focusIndex];
  const focusedRow = focusedRowIndex === undefined ? null : (rows[focusedRowIndex] ?? null);

  // The match the filter is on: the focused row when it is a hit, else the first hit.
  const focusedMatch = matches && focusedRowIndex !== undefined ? matches.indexOf(focusedRowIndex) : -1;
  const currentMatch = matches && matches.length > 0 ? Math.max(0, focusedMatch) : -1;
  const currentMatchRow = matches && currentMatch >= 0 ? matches[currentMatch] : undefined;

  const setOpen = (path: string, open: boolean) => {
    const next = new Set(openPaths);
    if (open) next.add(path);
    else next.delete(path);
    setExpanded(next);
  };

  const focusRow = (position: number) => {
    const clamped = Math.max(0, Math.min(position, Math.max(0, visible.length - 1)));
    setFocused(clamped);
    setCopied("");
    treeRef.current?.focus({ preventScroll: true });
    const el = scrollRef.current;
    if (!el) return;
    const rowHeight = ROW_H * zoomRef.current;
    const top = clamped * rowHeight;
    const height = el.clientHeight || 600;
    if (top < el.scrollTop || top + rowHeight > el.scrollTop + height) {
      el.scrollTop = Math.max(0, top - Math.floor(height / rowHeight / 2) * rowHeight);
      setScrollTop(el.scrollTop);
    }
  };

  /** Jump to the next/previous filter match, opening its ancestors and scrolling it into view. */
  const goToMatch = (step: 1 | -1) => {
    if (!matches || matches.length === 0) return;
    const count = matches.length;
    const next = focusedMatch < 0 ? (step === 1 ? 0 : count - 1) : (focusedMatch + step + count) % count;
    const rowIndex = matches[next]!;
    // Keeping the path expanded means clearing the filter leaves the user where they were.
    const open = new Set(openPaths);
    for (let i = rows[rowIndex]?.parent ?? -1; i >= 0; i = rows[i]?.parent ?? -1) {
      const row = rows[i];
      if (!row) break;
      if (row.childCount > 0) open.add(row.path);
    }
    setExpanded(open);
    const position = visiblePosition.get(rowIndex);
    if (position !== undefined) focusRow(position);
  };

  const copy = async (label: string, value: string | null) => {
    if (value === null) return;
    try {
      await navigator.clipboard?.writeText(value);
      setCopied(label);
    } catch {
      setCopied("");
    }
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!active) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
    const rowIndex = visible[focusIndex];
    const row = rowIndex === undefined ? undefined : rows[rowIndex];
    if (!row) return;
    const isOpen = row.childCount > 0 && openPaths.has(row.path);
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        focusRow(focusIndex + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        focusRow(focusIndex - 1);
        break;
      case "ArrowRight":
        e.preventDefault();
        if (row.childCount === 0) break;
        if (!isOpen) setOpen(row.path, true);
        else focusRow(focusIndex + 1);
        break;
      case "ArrowLeft": {
        e.preventDefault();
        if (isOpen) {
          setOpen(row.path, false);
          break;
        }
        const parent = visiblePosition.get(row.parent);
        if (parent !== undefined) focusRow(parent);
        break;
      }
      case "Enter":
      case "F3": {
        if (matches && matches.length > 0) {
          e.preventDefault();
          goToMatch(e.shiftKey ? -1 : 1);
          break;
        }
        if (e.key !== "Enter") break;
        e.preventDefault();
        if (row.childCount > 0) setOpen(row.path, !isOpen);
        else if (rowIndex !== undefined) void copy("value", copyText(rows, rowIndex));
        break;
      }
      case " ":
        e.preventDefault();
        if (row.childCount > 0) setOpen(row.path, !isOpen);
        else if (rowIndex !== undefined) void copy("value", copyText(rows, rowIndex));
        break;
      case "Home":
        e.preventDefault();
        focusRow(0);
        break;
      case "End":
        e.preventDefault();
        focusRow(visible.length - 1);
        break;
      case "PageDown":
        e.preventDefault();
        focusRow(focusIndex + 20);
        break;
      case "PageUp":
        e.preventDefault();
        focusRow(focusIndex - 20);
        break;
      case "Escape":
        setMenu(null);
        break;
      default:
        break;
    }
  };

  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    scrollTopRef.current = e.currentTarget.scrollTop;
    setScrollTop(e.currentTarget.scrollTop);
    setViewHeight(e.currentTarget.clientHeight);
  };

  const openMenu = (e: ReactMouseEvent, row: number) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, row });
  };

  const pretty = useMemo(() => {
    if (mode !== "pretty" || data.status !== "ok" || data.rows.length === 0) return "";
    return prettyJson(rowsValue(data.rows, 0));
  }, [mode, data]);

  useReady(data.status === "ok" || data.status === "error" || data.status === "unparsed", onReady);

  if (text === undefined || data.status === "idle" || data.status === "working") return <Loading />;

  if (data.status === "unparsed") {
    return (
      <div className="viewer json-viewer">
        <Toolbar>
          <span className="muted small">Raw data</span>
          <Spacer />
          <span className="warn small" data-testid="json-unparsed-note" role="status">
            {data.note}
          </span>
          <button onClick={() => void copy("all", text)}>Copy all</button>
        </Toolbar>
        <ZoomWrapper active={active}>
          <CodeBlock text={text} language="json" wrap={false} />
        </ZoomWrapper>
      </div>
    );
  }

  if (data.status === "error") {
    return (
      <div className="viewer json-viewer">
        <Toolbar>
          <span className="muted small">Raw data</span>
          <Spacer />
          <span className="warn small">{data.error.message}</span>
        </Toolbar>
        <ZoomWrapper active={active}>
          <ErrorBanner error={data.error} />
          <CodeBlock text={text} wrap={false} />
        </ZoomWrapper>
      </div>
    );
  }

  const rowCount = rows.length;
  const rowLabel = `${rowCount.toLocaleString()} row${rowCount === 1 ? "" : "s"}`;

  return (
    <div className="viewer json-viewer">
      <Toolbar>
        <button className={mode === "tree" ? "active" : ""} onClick={() => setMode("tree")}>
          Tree
        </button>
        <button
          className={mode === "pretty" ? "active" : ""}
          onClick={() => setMode("pretty")}
          disabled={data.truncated}
          title={data.truncated ? "Too large to pretty-print; use Raw" : "Re-serialised with 2-space indent"}
        >
          Raw (pretty)
        </button>
        <button className={mode === "raw" ? "active" : ""} onClick={() => setMode("raw")}>
          Raw
        </button>
        {mode === "tree" && (
          <>
            <input
              type="search"
              aria-label="Filter JSON"
              placeholder="Filter keys and values"
              title="Enter or F3: next match · Shift+Enter / Shift+F3: previous match"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setQuery("");
                  return;
                }
                if ((e.key === "Enter" || e.key === "F3") && matches && matches.length > 0) {
                  e.preventDefault();
                  e.stopPropagation();
                  goToMatch(e.shiftKey ? -1 : 1);
                }
              }}
            />
            <button onClick={() => setExpanded(expandAll(rows))}>Expand all</button>
            <button onClick={() => setExpanded(new Set())}>Collapse all</button>
            <label className="small muted json-level">
              Collapse to level{" "}
              <select
                aria-label="Collapse to level"
                value={level}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setLevel(next);
                  setExpanded(expandToDepth(rows, next));
                }}
              >
                {[0, 1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        {mode !== "tree" && (
          <button onClick={() => void copy("all", mode === "pretty" ? pretty : text)}>Copy all</button>
        )}
        <Spacer />
        {matches && mode === "tree" && (
          <span className="muted small" data-testid="json-match-count" aria-live="polite">
            {matches.length === 0 ? "0 of 0" : `${currentMatch + 1} of ${matches.length}`}
          </span>
        )}
        {data.note && <span className="muted small json-note">{data.note}</span>}
        {data.offThread && <span className="muted small">Parsed off-thread</span>}
        {data.truncated && (
          <span className="warn small">
            Showing the first {MAX_ROWS.toLocaleString()} nodes
          </span>
        )}
      </Toolbar>

      {mode === "tree" ? (
        <ZoomWrapper active={active} containerRef={scrollRef} onScroll={onScroll} dataTestId="json-scroll">
          {(zoom) => {
            zoomRef.current = zoom;
            const zoomedRow = ROW_H * zoom;
            const height = viewHeight || 600;
            const virtual = visible.length > VIRTUAL_MIN;
            const start = virtual
              ? Math.min(Math.max(0, Math.floor(scrollTop / zoomedRow) - 5), Math.max(0, visible.length - 1))
              : 0;
            const end = virtual
              ? Math.min(visible.length, start + Math.ceil(height / zoomedRow) + 10)
              : visible.length;
            return (
              <div
                ref={treeRef}
                className="json-tree"
                role="tree"
                aria-label="JSON tree"
                aria-activedescendant={focusedRowIndex === undefined ? undefined : `json-row-${focusedRowIndex}`}
                tabIndex={0}
                onKeyDown={onKeyDown}
              >
                <div
                  className="json-rows"
                  role="none"
                  style={{ paddingTop: start * ROW_H, paddingBottom: (visible.length - end) * ROW_H }}
                >
                  {visible.slice(start, end).map((rowIndex, offset) => {
                    const position = start + offset;
                    const row = rows[rowIndex];
                    if (!row) return null;
                    const open = row.childCount > 0 && openPaths.has(row.path);
                    const rowStyle: CSSProperties = { paddingLeft: 8 + row.depth * 16 };
                    return (
                      <div
                        key={rowIndex}
                        id={`json-row-${rowIndex}`}
                        data-path={row.path}
                        data-row-index={rowIndex}
                        role="treeitem"
                        aria-level={row.depth + 1}
                        aria-expanded={row.childCount > 0 ? open : undefined}
                        aria-selected={position === focusIndex}
                        className={`json-row${position === focusIndex ? " focused" : ""}${
                          rowIndex === currentMatchRow ? " current" : ""
                        }`}
                        title={row.path}
                        style={rowStyle}
                        onClick={() => focusRow(position)}
                        onDoubleClick={() => {
                          if (row.childCount > 0) setOpen(row.path, !open);
                          else void copy("value", copyText(rows, rowIndex));
                        }}
                        onContextMenu={(e) => openMenu(e, rowIndex)}
                      >
                        <button
                          className="json-caret"
                          tabIndex={-1}
                          aria-label={open ? "Collapse" : "Expand"}
                          disabled={row.childCount === 0}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (row.childCount === 0) return;
                            focusRow(position);
                            setOpen(row.path, !open);
                          }}
                        >
                          {row.childCount > 0 ? (open ? "▾" : "▸") : ""}
                        </button>
                        {row.key !== null && <span className="json-key">{row.key}</span>}
                        {row.key !== null && <span className="json-colon">: </span>}
                        {row.index >= 0 && <span className="json-index">{row.index}</span>}
                        {row.kind === "object" || row.kind === "array" ? (
                          <>
                            <span className="json-brace">{row.kind === "object" ? "{" : "["}</span>
                            {!open && (
                              <>
                                <span className="json-summary">
                                  {" "}
                                  {row.childCount} {row.kind === "object" ? "keys" : "items"}{" "}
                                </span>
                                <span className="json-brace">{row.kind === "object" ? "}" : "]"}</span>
                              </>
                            )}
                          </>
                        ) : (
                          <span className={`json-value json-${row.kind}`}>
                            {row.text.length > 200 ? `${row.text.slice(0, 200)}…` : row.text}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
                {matches && matches.length === 0 && (
                  <div className="json-empty muted">No matches for “{needle}”</div>
                )}
              </div>
            );
          }}
        </ZoomWrapper>
      ) : (
        <ZoomWrapper active={active}>
          <CodeBlock text={mode === "pretty" ? pretty : text} language="json" wrap={false} />
        </ZoomWrapper>
      )}

      {mode === "tree" && (
        <div className="json-footer">
          {focusedRow ? (
            <>
              <span className="json-footer-path" title={focusedRow.path}>
                Path: {focusedRow.path}
              </span>
              <span className="muted small">{describe(focusedRow)}</span>
              <button
                disabled={focusedRow.truncated}
                title={copyRefused(focusedRow)}
                onClick={() => focusedRowIndex !== undefined && void copy("value", copyText(rows, focusedRowIndex))}
              >
                Copy value
              </button>
              <button onClick={() => void copy("path", focusedRow.path)}>Copy path</button>
            </>
          ) : (
            <span className="muted small">No rows</span>
          )}
          <Spacer />
          {copied && <span className="muted small">Copied {copied}</span>}
          <span className="muted small">{rowLabel}</span>
        </div>
      )}

      {menu && rows[menu.row] && (
        <div className="json-menu" role="menu" data-escape-layer style={{ left: menu.x, top: menu.y }}>
          <button
            role="menuitem"
            disabled={rows[menu.row]!.truncated}
            title={copyRefused(rows[menu.row]!)}
            onClick={() => {
              void copy("value", copyText(rows, menu.row));
              setMenu(null);
            }}
          >
            Copy value
          </button>
          <button
            role="menuitem"
            onClick={() => {
              void copy("path", rows[menu.row]!.path);
              setMenu(null);
            }}
          >
            Copy path
          </button>
          {rows[menu.row]!.key !== null && (
            <button
              role="menuitem"
              onClick={() => {
                void copy("key", rows[menu.row]!.key ?? "");
                setMenu(null);
              }}
            >
              Copy key
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Tooltip for a disabled Copy value: the row index is missing the children of this container. */
function copyRefused(row: JsonRow): string | undefined {
  if (!row.truncated) return undefined;
  return `Subtree truncated at ${MAX_ROWS.toLocaleString()} rows — copy it from Raw instead`;
}

function describe(row: JsonRow): string {
  switch (row.kind) {
    case "object":
      return `${row.childCount} key${row.childCount === 1 ? "" : "s"}`;
    case "array":
      return `${row.childCount} item${row.childCount === 1 ? "" : "s"}`;
    case "string":
      return `string · ${String(row.value).length} chars`;
    default:
      return row.kind;
  }
}

function ErrorBanner({ error }: { error: JsonParseError }) {
  const caret = `${" ".repeat(Math.max(0, error.column - 1))}^`;
  return (
    <div className="json-error" role="alert">
      <div>
        <strong>Invalid JSON</strong> — {error.message}
      </div>
      <div className="muted small">
        Line {error.line}, column {error.column}. The raw text is shown below.
      </div>
      {error.excerpt[0] !== undefined && (
        <pre className="json-error-line" aria-hidden>
          {`${error.excerpt[0]}\n${caret}`}
        </pre>
      )}
    </div>
  );
}
