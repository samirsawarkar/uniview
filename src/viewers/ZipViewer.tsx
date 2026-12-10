import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { formatBytes, TooLargeError } from "../core/errors";
import {
  formatZipDate,
  MAX_PACKAGE_BYTES,
  readZipEntries,
  readZipEntriesFromSource,
  readZipListing,
  readZipListingFromSource,
  type ZipEntry,
  type ZipListing,
} from "../core/zip";
import { memorySource } from "../shells/sources";
import type { FileSource } from "../core/types";
import { Loading, Spacer, Toolbar, useLoad, useReady, useViewerBack } from "./common";
import type { ViewerProps } from "./types";
import "./zip.css";

type SortKey = "name" | "size" | "packed" | "modified" | "crc";
type SortDir = 1 | -1;

const MAX_IN_MEMORY = 512 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Read a whole source in bounded chunks, aborting as soon as more than `limit` bytes have been
 * read so an unknown-size (`size < 0`) source cannot exhaust memory.
 */
export async function readBoundedFromSource(
  source: FileSource,
  signal: AbortSignal,
  limit = MAX_IN_MEMORY,
): Promise<Uint8Array> {
  if (source.size > limit) throw new TooLargeError(limit);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const buf = await source.readRange(total, total + CHUNK_BYTES, signal);
    if (buf.byteLength === 0) break;
    total += buf.byteLength;
    if (total > limit) throw new TooLargeError(limit);
    chunks.push(new Uint8Array(buf));
    if (buf.byteLength < CHUNK_BYTES) break;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface Sort {
  key: SortKey;
  dir: SortDir;
}

interface Row {
  key: string;
  /** Leaf name, or the full internal path while filtering. */
  name: string;
  path: string;
  isDir: boolean;
  entry?: ZipEntry;
  size: number;
  packed: number;
  modified: number;
  crc: number;
}

interface SavedState {
  sort?: Sort;
  dir?: string;
}

const SORT_KEYS: readonly SortKey[] = ["name", "size", "packed", "modified", "crc"];
const ROW_HEIGHT = 30;
const OVERSCAN = 12;
const FALLBACK_HEIGHT = 600;
const PAGE_ROWS = 10;

function segmentsOf(path: string): string[] {
  return path.split("/").filter(Boolean);
}

function leafOf(path: string): string {
  const parts = segmentsOf(path);
  return parts[parts.length - 1] ?? path;
}

function parentOf(path: string): string {
  const parts = segmentsOf(path);
  parts.pop();
  return parts.join("/");
}

function prefixes(path: string): string[] {
  const out: string[] = [];
  let p = "";
  for (const part of segmentsOf(path)) {
    p = p ? `${p}/${part}` : part;
    out.push(p);
  }
  return out;
}

function stateKeyFor(source: ViewerProps["source"]): string {
  return `uniview.zipstate.v1:${source.path ?? source.name}`;
}

/** Read the remembered sort and folder for one archive, ignoring anything malformed. */
function loadState(key: string): SavedState {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedState;
    const sort =
      parsed.sort && SORT_KEYS.includes(parsed.sort.key) && (parsed.sort.dir === 1 || parsed.sort.dir === -1)
        ? parsed.sort
        : undefined;
    return { sort, dir: typeof parsed.dir === "string" ? parsed.dir : undefined };
  } catch {
    return {};
  }
}

function fileRow(entry: ZipEntry, fullPath: boolean): Row {
  return {
    key: `f:${entry.name}`,
    name: fullPath ? entry.name : leafOf(entry.name),
    path: entry.name,
    isDir: false,
    entry,
    size: entry.size,
    packed: entry.compressedSize,
    modified: entry.modified,
    crc: entry.crc,
  };
}

function dirRow(path: string): Row {
  return { key: `d:${path}`, name: leafOf(path), path, isDir: true, size: 0, packed: 0, modified: 0, crc: 0 };
}

function compareRows(a: Row, b: Row, sort: Sort): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  let r = 0;
  if (sort.key === "name") r = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  else if (sort.key === "size") r = a.size - b.size;
  else if (sort.key === "packed") r = a.packed - b.packed;
  else if (sort.key === "modified") r = a.modified - b.modified;
  else r = a.crc - b.crc;
  if (r === 0) r = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  return r * sort.dir;
}

function formatCrc(crc: number): string {
  return crc.toString(16).toUpperCase().padStart(8, "0");
}

function download(name: string, bytes: Uint8Array): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart]));
  const a = document.createElement("a");
  a.href = url;
  a.download = name || "file";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

type IconKind = "folder" | "image" | "video" | "audio" | "archive" | "code" | "text" | "doc" | "file";

const ICON_GROUPS: Array<[IconKind, string]> = [
  ["image", "png jpg jpeg gif webp avif bmp ico svg tif tiff heic"],
  ["video", "mp4 m4v mov mkv webm avi wmv ogv"],
  ["audio", "mp3 m4a aac wav flac ogg oga opus weba"],
  ["archive", "zip jar apk aar whl nupkg vsix xpi cbz 7z rar gz tar bz2 xz"],
  ["code", "js mjs cjs ts tsx jsx json html htm css scss py java c h cpp cs go rs rb php sh ps1 bat xml yml yaml toml sql"],
  ["text", "txt md markdown csv tsv log ini cfg conf"],
  ["doc", "pdf doc docx xls xlsx ppt pptx odt ods odp epub"],
];

const EXT_ICON = new Map<string, IconKind>();
for (const [kind, list] of ICON_GROUPS) for (const ext of list.split(" ")) EXT_ICON.set(ext, kind);

function iconKind(name: string, isDir: boolean): IconKind {
  if (isDir) return "folder";
  const dot = name.lastIndexOf(".");
  return EXT_ICON.get(dot >= 0 ? name.slice(dot + 1).toLowerCase() : "") ?? "file";
}

function EntryIcon({ kind }: { kind: IconKind }) {
  return (
    <svg className={`uv-zip-icon kind-${kind}`} width="14" height="14" viewBox="0 0 16 16" aria-hidden focusable="false">
      {kind === "folder" && <path d="M1.5 4h4.4l1.5 2h7v8h-12.9z" />}
      {kind === "image" && (
        <>
          <rect x="2" y="2.5" width="12" height="11" rx="1" />
          <circle cx="5.6" cy="5.9" r="1" />
          <path d="M3 12l3.5-4 2.5 2.6 1.8-2 2.2 3.4" />
        </>
      )}
      {kind === "video" && (
        <>
          <rect x="2" y="3" width="12" height="10" rx="1" />
          <path d="M6.5 5.8l4 2.2-4 2.2z" />
        </>
      )}
      {kind === "audio" && (
        <>
          <path d="M5 11V4.5l6-1.5V10" />
          <circle cx="4" cy="11.2" r="1.6" />
          <circle cx="10" cy="9.7" r="1.6" />
        </>
      )}
      {kind === "archive" && (
        <>
          <rect x="2" y="2.5" width="12" height="11" rx="1" />
          <path d="M7 2.5v11M9 4.5h.1M9 6.5h.1M9 8.5h.1M9 10.5h.1" />
        </>
      )}
      {kind === "code" && <path d="M5.5 4.5L2.5 8l3 3.5M10.5 4.5L13.5 8l-3 3.5" />}
      {kind === "text" && <path d="M3 3.5h10M3 6.5h10M3 9.5h7M3 12.5h5" />}
      {kind === "doc" && (
        <>
          <path d="M4 1.8h5.2L12 4.6v9.6H4z" />
          <path d="M9.2 1.8v2.9H12" />
        </>
      )}
      {kind === "file" && <path d="M4 1.8h5.2L12 4.6v9.6H4z" />}
    </svg>
  );
}

export default function ZipViewer({ source, onReady, onOpen, active }: ViewerProps) {
  const stateKey = stateKeyFor(source);
  const [saved] = useState(() => loadState(stateKey));
  const [sort, setSort] = useState<Sort>(saved.sort ?? { key: "name", dir: 1 });
  const [dir, setDir] = useState(saved.dir ?? "");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [focused, setFocused] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(prefixes(saved.dir ?? "")));
  const [showInfo, setShowInfo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_HEIGHT);
  const filterRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const anchor = useRef(0);

  const data = useLoad<{ listing: ZipListing; bytes?: Uint8Array }>(async (signal) => {
    if (source.size >= 0) return { listing: await readZipListingFromSource(source, signal) };
    const bytes = await readBoundedFromSource(source, signal);
    return { listing: readZipListing(bytes), bytes };
  }, [source]);
  useReady(!!data, onReady);

  // Measure the table once it is laid out (and when the tab becomes visible) so the window covers the viewport.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setViewportHeight(el.clientHeight || FALLBACK_HEIGHT);
    measure();
    window.addEventListener("resize", measure, { passive: true });
    return () => window.removeEventListener("resize", measure);
  }, [data, active]);

  const entries = data?.listing.entries;
  const fileCount = useMemo(() => entries?.filter((e) => !e.isDirectory).length ?? 0, [entries]);

  /** Every folder in the archive, including implicit ones such as "docs" in "docs/a.txt". */
  const folders = useMemo(() => {
    const set = new Set<string>();
    for (const entry of entries ?? []) {
      const parts = segmentsOf(entry.name);
      if (!entry.isDirectory) parts.pop();
      let p = "";
      for (const part of parts) {
        p = p ? `${p}/${part}` : part;
        set.add(p);
      }
    }
    return set;
  }, [entries]);

  // A remembered folder can belong to a file that has since changed: fall back to the root.
  const currentDir = dir && data && !folders.has(dir) ? "" : dir;

  const childFolders = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const folder of folders) {
      const parent = parentOf(folder);
      const list = map.get(parent);
      if (list) list.push(folder);
      else map.set(parent, [folder]);
    }
    for (const list of map.values()) list.sort((a, b) => leafOf(a).localeCompare(leafOf(b), undefined, { numeric: true, sensitivity: "base" }));
    return map;
  }, [folders]);

  /** Files at or under each folder, for the tree's counts. */
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of entries ?? []) {
      if (entry.isDirectory) continue;
      for (const p of prefixes(parentOf(entry.name))) map.set(p, (map.get(p) ?? 0) + 1);
    }
    map.set("", fileCount);
    return map;
  }, [entries, fileCount]);

  const totals = useMemo(() => {
    let size = 0;
    let packed = 0;
    for (const entry of entries ?? []) {
      if (entry.isDirectory) continue;
      size += entry.size;
      packed += entry.compressedSize;
    }
    return { size, packed };
  }, [entries]);

  const rows = useMemo<Row[]>(() => {
    if (!entries) return [];
    const q = filter.trim().toLowerCase();
    const out: Row[] = [];
    if (q) {
      // Matching the full internal path lets a filter find a file in any folder.
      for (const entry of entries) {
        if (!entry.isDirectory && entry.name.toLowerCase().includes(q)) out.push(fileRow(entry, true));
      }
    } else {
      for (const folder of childFolders.get(currentDir) ?? []) out.push(dirRow(folder));
      for (const entry of entries) {
        if (!entry.isDirectory && parentOf(entry.name) === currentDir) out.push(fileRow(entry, false));
      }
    }
    out.sort((a, b) => compareRows(a, b, sort));
    return out;
  }, [entries, childFolders, currentDir, filter, sort]);

  const focusIndex = Math.min(focused, Math.max(0, rows.length - 1));
  const focusedRow = rows[focusIndex];

  useEffect(() => {
    try {
      localStorage.setItem(stateKey, JSON.stringify({ sort, dir: currentDir }));
    } catch {
      // Private mode or a full quota: remembering the view is a convenience, not a requirement.
    }
  }, [stateKey, sort, currentDir]);

  const go = (next: string) => {
    setDir(next);
    setFilter("");
    setSelected(new Set());
    setFocused(0);
    setScrollTop(0);
    setExpanded((prev) => {
      const grown = new Set(prev);
      for (const p of prefixes(next)) grown.add(p);
      return grown;
    });
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  const up = () => go(parentOf(currentDir));

  useViewerBack(active !== false && !!currentDir, up);

  const scrollIntoView = (index: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const height = el.clientHeight || FALLBACK_HEIGHT;
    const top = index * ROW_HEIGHT;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_HEIGHT > el.scrollTop + height) el.scrollTop = top + ROW_HEIGHT - height;
    setScrollTop(el.scrollTop);
  };

  const showRow = (index: number) => {
    const row = rows[index];
    if (!row) return;
    setFocused(index);
    setSelected(new Set([row.key]));
    scrollIntoView(index);
  };

  const step = (delta: number) => {
    if (!rows.length) return;
    if (!selected.size) return showRow(delta > 0 ? 0 : rows.length - 1);
    showRow(Math.max(0, Math.min(rows.length - 1, focusIndex + delta)));
  };

  const openRows = async (targets: Row[]) => {
    const files = targets.flatMap((row) => (row.entry && !row.isDir ? [row.entry] : []));
    if (!files.length) {
      const folder = targets.find((row) => row.isDir);
      if (folder) go(folder.path);
      return;
    }
    setError(null);
    try {
      const names = new Set(files.map((file) => file.name));
      const found = data?.bytes
        ? readZipEntries(data.bytes, (name) => names.has(name))
        : await readZipEntriesFromSource(source, files, MAX_PACKAGE_BYTES);
      const out = files.map((entry) => {
        const bytes = found.get(entry.name);
        if (!bytes) throw new Error(`"${entry.name}" was not found in this archive.`);
        return memorySource(bytes, leafOf(entry.name));
      });
      onOpen(out);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const openSelection = async () => {
    const keys = selected.size ? selected : new Set(focusedRow ? [focusedRow.key] : []);
    await openRows(rows.filter((row) => keys.has(row.key)));
  };

  const saveSelected = async () => {
    const targets = rows.filter(
      (row) => !row.isDir && (selected.size ? selected.has(row.key) : row.key === focusedRow?.key),
    );
    if (!targets.length) return;
    setError(null);
    try {
      const files = targets.map((row) => row.entry!);
      const names = new Set(files.map((file) => file.name));
      const found = data?.bytes
        ? readZipEntries(data.bytes, (name) => names.has(name))
        : await readZipEntriesFromSource(source, files, MAX_PACKAGE_BYTES);
      for (const entry of files) {
        const bytes = found.get(entry.name);
        if (!bytes) throw new Error(`"${entry.name}" was not found in this archive.`);
        download(leafOf(entry.name), bytes);
      }
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const onRowClick = (index: number, event: MouseEvent) => {
    const row = rows[index];
    if (!row) return;
    scrollRef.current?.focus({ preventScroll: true });
    setFocused(index);
    if (event.shiftKey) {
      const from = Math.min(anchor.current, index);
      const to = Math.max(anchor.current, index);
      setSelected(new Set(rows.slice(from, to + 1).map((r) => r.key)));
    } else if (event.ctrlKey || event.metaKey) {
      anchor.current = index;
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(row.key)) next.delete(row.key);
        else next.add(row.key);
        return next;
      });
    } else {
      anchor.current = index;
      setSelected(new Set([row.key]));
    }
  };

  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (active === false) return;
    if (event.ctrlKey || event.metaKey) {
      const k = event.key.toLowerCase();
      if (k === "a") {
        event.preventDefault();
        setSelected(new Set(rows.map((row) => row.key)));
        return;
      }
      if (k === "f") {
        event.preventDefault();
        filterRef.current?.focus();
        filterRef.current?.select();
        return;
      }
    }
    if (event.key === "ArrowUp" && event.altKey) {
      event.preventDefault();
      up();
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        step(1);
        break;
      case "ArrowUp":
        event.preventDefault();
        step(-1);
        break;
      case "Home":
        event.preventDefault();
        if (rows.length) showRow(0);
        break;
      case "End":
        event.preventDefault();
        if (rows.length) showRow(rows.length - 1);
        break;
      case "PageDown":
        event.preventDefault();
        step(PAGE_ROWS);
        break;
      case "PageUp":
        event.preventDefault();
        step(-PAGE_ROWS);
        break;
      case "Enter": {
        // Enter on a sort-header button belongs to the button, not to the row under the cursor.
        const target = event.target as HTMLElement;
        if (target !== event.currentTarget && !target.closest('[role="row"][aria-rowindex]')) break;
        event.preventDefault();
        void openSelection();
        break;
      }
      case "Backspace":
        event.preventDefault();
        up();
        break;
      case "Escape":
        if (filter) {
          event.preventDefault();
          setFilter("");
        } else if (selected.size) {
          event.preventDefault();
          setSelected(new Set());
        }
        break;
      default:
        break;
    }
  };

  const resetView = () => {
    setSelected(new Set());
    setFocused(0);
    setScrollTop(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: 1 }));

  const toggleExpanded = (path: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  if (!data) return <Loading label="Reading archive…" />;

  const ratio = totals.size ? Math.round((totals.packed / totals.size) * 100) : 0;
  const methods = new Map<number, number>();
  for (const entry of entries ?? []) {
    if (!entry.isDirectory) methods.set(entry.method, (methods.get(entry.method) ?? 0) + 1);
  }
  const methodText =
    [...methods.entries()]
      .map(([method, n]) => `${method === 0 ? "Stored" : method === 8 ? "Deflate" : `Method ${method}`} (${n})`)
      .join(", ") || "—";
  const crumbSegments = segmentsOf(currentDir);
  const canSave = rows.some(
    (row) => !row.isDir && (selected.size ? selected.has(row.key) : row.key === focusedRow?.key),
  );

  const viewport = viewportHeight;
  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(rows.length, start + Math.ceil(viewport / ROW_HEIGHT) + OVERSCAN * 2);
  const visible = rows.slice(start, end);

  const headerCell = (key: SortKey, label: string, numeric = false, extra = "") => (
    <div
      role="columnheader"
      aria-sort={sort.key === key ? (sort.dir === 1 ? "ascending" : "descending") : "none"}
      className={`uv-zip-head-cell${numeric ? " is-num" : ""} ${extra}`.trim()}
    >
      <button type="button" className="uv-zip-sort" data-sort={key} onClick={() => toggleSort(key)}>
        {label}
        {sort.key === key && (
          <span className="uv-zip-arrow" aria-hidden>
            {sort.dir === 1 ? "▲" : "▼"}
          </span>
        )}
      </button>
    </div>
  );

  const renderTree = (parent: string, depth: number): ReactNode =>
    (childFolders.get(parent) ?? []).map((path) => {
      const open = expanded.has(path);
      const hasChildren = (childFolders.get(path)?.length ?? 0) > 0;
      return (
        <div key={path} role="none">
          <div
            role="treeitem"
            aria-level={depth + 1}
            aria-expanded={hasChildren ? open : undefined}
            aria-selected={currentDir === path}
            className="uv-zip-tree-row"
            style={{ paddingLeft: 4 + depth * 14 }}
          >
            {hasChildren ? (
              <button
                type="button"
                className="uv-zip-chev"
                aria-label={open ? "Collapse folder" : "Expand folder"}
                onClick={() => toggleExpanded(path)}
              >
                {open ? "▾" : "▸"}
              </button>
            ) : (
              <span className="uv-zip-chev" aria-hidden />
            )}
            <button type="button" className="uv-zip-tree-label" onClick={() => go(path)}>
              <span className="uv-zip-tree-name">{leafOf(path)}</span>
              <span className="uv-zip-tree-count">{counts.get(path) ?? 0}</span>
            </button>
          </div>
          {open && renderTree(path, depth + 1)}
        </div>
      );
    });

  return (
    <div className="viewer zip-viewer">
      <Toolbar>
        <button type="button" className="uv-zip-up" onClick={up} disabled={!currentDir} title="Up one folder (Backspace)">
          Up
        </button>
        <input
          ref={filterRef}
          type="search"
          placeholder="Filter by path"
          value={filter}
          aria-label="Filter files"
          onChange={(e) => {
            setFilter(e.target.value);
            resetView();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              setFilter("");
              resetView();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              scrollRef.current?.focus();
              if (rows.length) showRow(0);
            } else if (e.key === "Enter" && rows.length === 1) {
              e.preventDefault();
              void openRows([rows[0]!]);
            }
          }}
        />
        <Spacer />
        <span className="muted small uv-zip-matches">
          {filter.trim() ? `${rows.length} of ${fileCount} matches` : ""}
        </span>
        <button type="button" className="uv-zip-save" onClick={() => void saveSelected()} disabled={!canSave} title="Save the selected files">
          Save
        </button>
        <button type="button" aria-pressed={showInfo} onClick={() => setShowInfo((v) => !v)}>
          Details
        </button>
      </Toolbar>
      <div className="uv-zip-body">
        <div className="uv-zip-tree" role="tree" aria-label="Folders">
          <div
            role="treeitem"
            aria-level={1}
            aria-expanded={true}
            aria-selected={currentDir === ""}
            className="uv-zip-tree-row"
            style={{ paddingLeft: 4 }}
          >
            <span className="uv-zip-chev" aria-hidden />
            <button type="button" className="uv-zip-tree-label" onClick={() => go("")}>
              <span className="uv-zip-tree-name">{source.name}</span>
              <span className="uv-zip-tree-count">{fileCount}</span>
            </button>
          </div>
          {renderTree("", 1)}
        </div>
        <div className="uv-zip-main">
          <nav className="uv-zip-crumbs" aria-label="Folder path">
            <button type="button" onClick={() => go("")}>
              {source.name}
            </button>
            {crumbSegments.map((segment, i) => (
              <span key={`${segment}-${i}`} className="uv-zip-crumb">
                <span className="uv-zip-sep" aria-hidden>
                  ›
                </span>
                <button
                  type="button"
                  aria-current={i === crumbSegments.length - 1 ? "page" : undefined}
                  onClick={() => go(crumbSegments.slice(0, i + 1).join("/"))}
                >
                  {segment}
                </button>
              </span>
            ))}
          </nav>
          {error && (
            <div className="banner warn" role="alert">
              {error}
            </div>
          )}
          {data.listing.totalEntries !== undefined && (
            <div className="banner" role="status">
              Showing the first {(entries?.length ?? 0).toLocaleString()} of {data.listing.totalEntries.toLocaleString()} entries.
            </div>
          )}
          {showInfo && (
            <div className="uv-zip-info" data-testid="zip-info">
              <span>Entries</span>
              <span>
                {entries?.length ?? 0} ({fileCount} files, {folders.size} folders)
              </span>
              <span>Size</span>
              <span>{formatBytes(totals.size)}</span>
              <span>Compressed</span>
              <span>
                {formatBytes(totals.packed)} · ratio {ratio}%
              </span>
              <span>Methods</span>
              <span>{methodText}</span>
              {data.listing.comment && (
                <>
                  <span>Comment</span>
                  <span>{data.listing.comment}</span>
                </>
              )}
            </div>
          )}
          <div
            ref={scrollRef}
            className="uv-zip-scroll"
            tabIndex={0}
            role="grid"
            aria-label="Archive contents"
            aria-rowcount={rows.length + 1}
            aria-colcount={5}
            aria-multiselectable="true"
            aria-activedescendant={focusIndex >= start && focusIndex < end ? `zip-row-${focusIndex}` : undefined}
            data-testid="zip-table"
            onKeyDown={onGridKeyDown}
            onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          >
            <div role="rowgroup">
              <div role="row" className="uv-zip-head">
                {headerCell("name", "Name")}
                {headerCell("size", "Size", true)}
                {headerCell("packed", "Packed", true, "uv-zip-col-packed")}
                {headerCell("modified", "Modified", true)}
                {headerCell("crc", "CRC", true, "uv-zip-col-crc")}
              </div>
            </div>
            <div role="rowgroup">
              {start > 0 && <div style={{ height: start * ROW_HEIGHT }} aria-hidden />}
              {visible.map((row, offset) => {
                const index = start + offset;
                return (
                  <div
                    key={row.key}
                    id={`zip-row-${index}`}
                    role="row"
                    aria-rowindex={index + 2}
                    aria-selected={selected.has(row.key)}
                    className={`uv-zip-row${row.isDir ? " is-dir" : ""}${index % 2 ? " is-alt" : ""}${index === focusIndex ? " is-focused" : ""}${selected.has(row.key) ? " is-selected" : ""}`}
                    onClick={(e) => onRowClick(index, e)}
                    onDoubleClick={() => void openRows([row])}
                  >
                    <div role="gridcell" className="uv-zip-cell uv-zip-name">
                      <EntryIcon kind={iconKind(row.name, row.isDir)} />
                      <span className="uv-zip-label" title={row.path}>
                        {row.name}
                      </span>
                    </div>
                    <div role="gridcell" className="uv-zip-cell uv-zip-num">
                      {row.isDir ? "" : formatBytes(row.size)}
                    </div>
                    <div role="gridcell" className="uv-zip-cell uv-zip-num uv-zip-col-packed">
                      {row.isDir ? "" : formatBytes(row.packed)}
                    </div>
                    <div role="gridcell" className="uv-zip-cell uv-zip-num">
                      {formatZipDate(row.modified)}
                    </div>
                    <div role="gridcell" className="uv-zip-cell uv-zip-num uv-zip-crc uv-zip-col-crc">
                      {row.isDir ? "" : formatCrc(row.crc)}
                    </div>
                  </div>
                );
              })}
              {end < rows.length && <div style={{ height: (rows.length - end) * ROW_HEIGHT }} aria-hidden />}
            </div>
            {!rows.length && (
              <div role="row" className="uv-zip-empty muted">
                <span role="gridcell" aria-colspan={5}>
                  {filter.trim() ? "No matches." : "This folder is empty."}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="uv-zip-status">
        <span>
          {entries?.length ?? 0} objects · {fileCount} files · {folders.size} folders
        </span>
        <span>
          {formatBytes(totals.size)} · {formatBytes(totals.packed)} · ratio {ratio}%
        </span>
      </div>
    </div>
  );
}
