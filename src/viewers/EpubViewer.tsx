import "./epub.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chapterHtml, parseEpub, type Book } from "../core/epub";
import { extOf } from "../core/detect";
import { Loading, Spacer, Toolbar, readAllChecked, useLoad, useReady } from "./common";
import { useZoomGestures } from "./zoom-gestures";
import type { ViewerProps } from "./types";
import type { FileSource } from "../core/types";

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml", webp: "image/webp",
  css: "text/css", ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2", mp3: "audio/mpeg", mp4: "video/mp4",
};

const STORAGE_KEY = "uniview.epub.v1";
const THEME_BG: Record<EpubTheme, string> = { light: "#ffffff", sepia: "#f4ecd8", dark: "#141312" };

export type EpubTheme = "light" | "sepia" | "dark";
export interface EpubPosition {
  spine: number;
  /** Fraction scrolled through the chapter, 0–1. */
  ratio: number;
}
export interface EpubSettings {
  theme: EpubTheme;
  fontScale: number;
  lineHeight: number;
  tocOpen: boolean;
}
interface EpubStore {
  books?: Record<string, EpubPosition>;
  settings?: Partial<EpubSettings>;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

function readStore(): EpubStore {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const value: unknown = raw ? JSON.parse(raw) : undefined;
    return value && typeof value === "object" ? (value as EpubStore) : {};
  } catch {
    return {};
  }
}

function writeStore(store: EpubStore): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    /* storage unavailable (private mode): positions and settings are simply not remembered */
  }
}

/** A book is remembered per file path and size, so another copy or another book keeps its own place. */
export function readingKey(source: Pick<FileSource, "name" | "size" | "path" | "remote">): string {
  const where = source.remote
    ? `${source.remote.hostId}/${source.remote.rootId}/${source.remote.path}`
    : source.path ?? source.name;
  return `${where}|${source.size}`;
}

export function loadEpubPosition(key: string): EpubPosition | undefined {
  const p = readStore().books?.[key];
  if (!p || !Number.isFinite(p.spine) || !Number.isFinite(p.ratio)) return undefined;
  return { spine: Math.max(0, Math.round(p.spine)), ratio: clamp01(p.ratio) };
}

export function saveEpubPosition(key: string, position: EpubPosition): void {
  const store = readStore();
  store.books = { ...store.books, [key]: { spine: Math.max(0, Math.round(position.spine)), ratio: clamp01(position.ratio) } };
  writeStore(store);
}

export function loadEpubSettings(): EpubSettings {
  const s = readStore().settings ?? {};
  return {
    theme: s.theme === "sepia" || s.theme === "dark" ? s.theme : "light",
    fontScale: typeof s.fontScale === "number" && s.fontScale >= 0.6 && s.fontScale <= 2.4 ? s.fontScale : 1,
    lineHeight: typeof s.lineHeight === "number" && s.lineHeight >= 1 && s.lineHeight <= 2.4 ? s.lineHeight : 1.6,
    // On a phone the contents panel overlays the page, so start it closed until the reader opens it.
    tocOpen: typeof s.tocOpen === "boolean" ? s.tocOpen : !window.matchMedia?.("(max-width: 760px)")?.matches,
  };
}

export function saveEpubSettings(settings: EpubSettings): void {
  const store = readStore();
  store.settings = settings;
  writeStore(store);
}

export default function EpubViewer({ source, onReady, active = true }: ViewerProps) {
  const book = useLoad(async (signal) => parseEpub(await readAllChecked(source, signal)), [source]);
  if (!book) return <Loading label="Opening book…" />;
  if (book.drm) return <DrmNotice onReady={onReady} />;
  return <Reader book={book} storageKey={readingKey(source)} onReady={onReady} active={active} />;
}

function DrmNotice({ onReady }: { onReady: () => void }) {
  useReady(true, onReady);
  return (
    <div className="viewer epub-viewer">
      <div className="epub-drm" role="alert" data-testid="epub-drm">
        <strong>This book is protected by DRM</strong>
        <span>UniView cannot open encrypted books.</span>
      </div>
    </div>
  );
}

/** A cover worth showing on its own: a declared cover image that is not already a spine chapter. */
function hasCoverPage(book: Book): boolean {
  const cover = book.coverPart;
  if (!cover || !book.pkg.has(cover)) return false;
  const type = book.types.get(cover) ?? "";
  if (!type.startsWith("image/") && !/\.(png|jpe?g|gif|webp|svg)$/i.test(cover)) return false;
  return !book.spine.some((s) => s.part === cover);
}

function Reader({ book, storageKey, onReady, active }: { book: Book; storageKey: string; onReady: () => void; active: boolean }) {
  const saved = useMemo(() => loadEpubPosition(storageKey), [storageKey]);
  const firstIndex = saved ? Math.min(saved.spine, book.spine.length - 1) : 0;
  const [index, setIndex] = useState(firstIndex);
  const [ratio, setRatio] = useState(saved?.ratio ?? 0);
  const [settings, setSettings] = useState<EpubSettings>(loadEpubSettings);
  const [showCover, setShowCover] = useState(() => !saved && hasCoverPage(book));
  const [loaded, setLoaded] = useState(false);
  const [docTarget, setDocTarget] = useState<Document | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const indexRef = useRef(index);
  const ratioRef = useRef(ratio);
  const pending = useRef<{ fragment?: string; restore?: number; bottom?: boolean } | null>(
    saved && saved.spine === firstIndex ? { restore: saved.ratio } : null,
  );
  const scrollTimer = useRef<number | undefined>(undefined);
  const coverShownRef = useRef(false);
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  const urls = useRef<{ book: Book; map: Map<string, string> }>({ book, map: new Map() });
  if (urls.current.book !== book) urls.current = { book, map: new Map() };
  const revokes = useRef<{ map: Map<string, string>; timer: number }[]>([]);
  useReady(loaded || showCover, onReady);

  const updateSettings = useCallback((patch: Partial<EpubSettings>) => setSettings((s) => ({ ...s, ...patch })), []);

  const setFontScale = useCallback((zoom: number | ((prev: number) => number)) => {
    setSettings((s) => ({ ...s, fontScale: typeof zoom === "function" ? zoom(s.fontScale) : zoom }));
  }, []);

  useZoomGestures(frame, {
    zoom: settings.fontScale,
    setZoom: setFontScale,
    min: 0.6,
    max: 2.4,
    fit: 1,
    skipDoubleClick: true,
    additionalTarget: docTarget,
    enabled: active,
  });

  useEffect(() => {
    saveEpubSettings(settings);
  }, [settings]);

  useEffect(() => {
    const owned = urls.current.map;
    // StrictMode remounts effects at once: cancel the revoke its simulated unmount scheduled.
    const pendingRevoke = revokes.current.find((r) => r.map === owned);
    if (pendingRevoke) {
      window.clearTimeout(pendingRevoke.timer);
      revokes.current = revokes.current.filter((r) => r !== pendingRevoke);
    }
    return () => {
      const timer = window.setTimeout(() => {
        revokes.current = revokes.current.filter((r) => r.timer !== timer);
        for (const u of owned.values()) URL.revokeObjectURL(u);
      }, 0);
      revokes.current.push({ map: owned, timer });
    };
  }, [book]);

  const urlFor = useCallback((part: string) => {
    const map = urls.current.map;
    const hit = map.get(part);
    if (hit) return hit;
    const bytes = book.pkg.bytesOf(part);
    if (!bytes) return undefined;
    const type = book.types.get(part) || MIME[extOf(part)] || "application/octet-stream";
    const u = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
    map.set(part, u);
    return u;
  }, [book]);

  const part = book.spine[index]!.part;
  const coverUrl = useMemo(() => (showCover && book.coverPart ? urlFor(book.coverPart) : undefined), [showCover, book, urlFor]);
  // A cover that cannot be read still opens on chapter one rather than a blank frame.
  const coverShown = showCover && !!coverUrl;
  coverShownRef.current = coverShown;
  const html = useMemo(() => (coverShown ? "" : chapterHtml(book, part, urlFor)), [book, part, urlFor, coverShown]);

  const openChapter = useCallback((next: number, opts?: { fragment?: string; bottom?: boolean }) => {
    if (next < 0 || next >= book.spine.length) return;
    if (!coverShown && next === indexRef.current) {
      const doc = frame.current?.contentDocument;
      const se = doc?.scrollingElement;
      if (opts?.fragment) doc?.getElementById(opts.fragment)?.scrollIntoView();
      else if (opts?.bottom && se) se.scrollTop = se.scrollHeight - se.clientHeight;
      else if (se) se.scrollTop = 0;
      ratioRef.current = 0;
      setRatio(0);
      return;
    }
    pending.current = opts ?? null;
    ratioRef.current = 0;
    setRatio(0);
    indexRef.current = next;
    setShowCover(false);
    setIndex(next);
  }, [book.spine.length, coverShown]);

  const openPart = useCallback((target: string, fragment?: string) => {
    const i = book.spine.findIndex((s) => s.part === target);
    if (i >= 0) openChapter(i, { fragment });
  }, [book, openChapter]);

  const percent = coverShown ? 0 : Math.round(((index + ratio) / book.spine.length) * 100);

  const page = useCallback((dir: 1 | -1) => {
    if (coverShown) {
      if (dir === 1) openChapter(0);
      return;
    }
    const se = frame.current?.contentDocument?.scrollingElement;
    if (!se) {
      openChapter(indexRef.current + dir, dir === -1 ? { bottom: true } : undefined);
      return;
    }
    const max = Math.max(0, se.scrollHeight - se.clientHeight);
    const step = Math.max(24, se.clientHeight * 0.9);
    if (dir === 1) {
      if (se.scrollTop >= max - 2) openChapter(indexRef.current + 1);
      else se.scrollTop = Math.min(max, se.scrollTop + step);
    } else if (se.scrollTop <= 2) {
      openChapter(indexRef.current - 1, { bottom: true });
    } else {
      se.scrollTop = Math.max(0, se.scrollTop - step);
    }
  }, [openChapter, coverShown]);

  keyRef.current = (e: KeyboardEvent) => {
    if (!active) return;
    // Keys reach here from the parent page and from inside the chapter frame, whose elements are another realm.
    const target = e.target as HTMLElement | null;
    if (target?.isContentEditable || target?.closest?.("input, textarea, select, [contenteditable]")) return;
    if (e.ctrlKey || e.metaKey) return;
    if (e.altKey) {
      if (e.key === "ArrowRight") {
        e.preventDefault();
        openChapter(coverShown ? 0 : indexRef.current + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        openChapter(indexRef.current - 1);
      }
      return;
    }
    if (e.key === " " || e.key === "Spacebar") {
      if (target?.closest?.("button, a")) return; // Space activates a focused control
      e.preventDefault();
      page(e.shiftKey ? -1 : 1);
      return;
    }
    if (e.shiftKey) return;
    if (e.key === "ArrowRight" || e.key === "PageDown") {
      e.preventDefault();
      page(1);
    } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
      e.preventDefault();
      page(-1);
    } else if (e.key === "Home") {
      e.preventDefault();
      openChapter(0);
    } else if (e.key === "End") {
      e.preventDefault();
      openChapter(book.spine.length - 1, { bottom: true });
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyRef.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const save = () => {
      // Closing on the cover leaves no position behind, so the next open shows the cover again.
      if (coverShownRef.current) return;
      const se = frame.current?.contentDocument?.scrollingElement;
      if (se) {
        const max = se.scrollHeight - se.clientHeight;
        ratioRef.current = max > 0 ? clamp01(se.scrollTop / max) : 0;
      }
      saveEpubPosition(storageKey, { spine: indexRef.current, ratio: ratioRef.current });
    };
    const onHidden = () => {
      if (document.visibilityState === "hidden") save();
    };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", save);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", save);
      if (scrollTimer.current !== undefined) window.clearTimeout(scrollTimer.current);
      save();
    };
  }, [storageKey]);

  const applyReadingStyles = useCallback((doc: Document) => {
    const root = doc.documentElement;
    if (!root) return;
    root.dataset.uvTheme = settings.theme;
    root.style.fontSize = `${18 * settings.fontScale}px`;
    root.style.setProperty("--uv-lh", String(settings.lineHeight));
  }, [settings.theme, settings.fontScale, settings.lineHeight]);

  useEffect(() => {
    const doc = docTarget ?? frame.current?.contentDocument;
    if (!doc) return;
    // Reflowing for a new text size or theme keeps the reader at the same relative place.
    const se = doc.scrollingElement;
    const before = se && se.scrollHeight > se.clientHeight ? clamp01(se.scrollTop / (se.scrollHeight - se.clientHeight)) : 0;
    applyReadingStyles(doc);
    if (se) se.scrollTop = before * Math.max(0, se.scrollHeight - se.clientHeight);
  }, [applyReadingStyles, docTarget]);

  const onFrameScroll = () => {
    if (scrollTimer.current !== undefined) window.clearTimeout(scrollTimer.current);
    scrollTimer.current = window.setTimeout(() => {
      const se = frame.current?.contentDocument?.scrollingElement;
      if (!se) return;
      const max = se.scrollHeight - se.clientHeight;
      const next = max > 0 ? clamp01(se.scrollTop / max) : 0;
      ratioRef.current = next;
      setRatio(next);
      saveEpubPosition(storageKey, { spine: indexRef.current, ratio: next });
    }, 200);
  };

  const onFrameClick = (e: MouseEvent) => {
    // Elements inside the frame belong to another realm, so instanceof Element fails; closest() is the safe test.
    const target = e.target as Element | null;
    const a = target?.closest?.("a");
    if (!a) return;
    const href = a.getAttribute("href") ?? "";
    if (!href.startsWith("#")) return;
    e.preventDefault();
    const m = /^#uniview-part:([^#]+)(?:#(.+))?$/.exec(href);
    if (m) {
      openPart(decodeURIComponent(m[1]!), m[2]);
      return;
    }
    const id = href.slice(1);
    const doc = frame.current?.contentDocument;
    doc?.getElementById(id)?.scrollIntoView();
  };

  const onLoad = () => {
    setLoaded(true);
    const doc = frame.current?.contentDocument;
    if (!doc) return;
    setDocTarget(doc);
    if (scrollTimer.current !== undefined) window.clearTimeout(scrollTimer.current);
    const nav = pending.current;
    pending.current = null;
    const se = doc.scrollingElement;
    if (nav?.fragment) doc.getElementById(nav.fragment)?.scrollIntoView();
    else if (nav?.bottom && se) se.scrollTop = se.scrollHeight - se.clientHeight;
    else if (nav?.restore && se) se.scrollTop = nav.restore * Math.max(0, se.scrollHeight - se.clientHeight);
    else if (se) se.scrollTop = 0;
    doc.documentElement.style.touchAction = "pan-x pan-y";
    doc.addEventListener("click", onFrameClick);
    doc.addEventListener("keydown", (e) => keyRef.current(e));
    doc.addEventListener("scroll", onFrameScroll);
  };

  return (
    <div className="viewer epub-viewer">
      <Toolbar>
        <button onClick={() => updateSettings({ tocOpen: !settings.tocOpen })} className={settings.tocOpen ? "active" : ""} aria-label="Table of contents">☰</button>
        <button onClick={() => openChapter(index - 1)} disabled={coverShown || index === 0} aria-label="Previous chapter">‹</button>
        <span className="muted small" data-testid="epub-position">
          {coverShown ? "Cover" : `Chapter ${index + 1} of ${book.spine.length} · ${percent} %`}
        </span>
        <button onClick={() => openChapter(coverShown ? 0 : index + 1)} disabled={!coverShown && index === book.spine.length - 1} aria-label="Next chapter">›</button>
        <span className="sep" />
        <button onClick={() => setFontScale((s) => Math.max(0.6, s - 0.1))} aria-label="Smaller text">A−</button>
        <button onClick={() => setFontScale(1)} title="Reset text size">{Math.round(settings.fontScale * 100)}%</button>
        <button onClick={() => setFontScale((s) => Math.min(2.4, s + 0.1))} aria-label="Larger text">A+</button>
        <select
          className="epub-select"
          aria-label="Reading theme"
          value={settings.theme}
          onChange={(e) => updateSettings({ theme: e.target.value as EpubTheme })}
        >
          <option value="light">Light</option>
          <option value="sepia">Sepia</option>
          <option value="dark">Dark</option>
        </select>
        <select
          className="epub-select"
          aria-label="Line spacing"
          value={String(settings.lineHeight)}
          onChange={(e) => updateSettings({ lineHeight: Number(e.target.value) })}
        >
          <option value="1.3">Spacing 1.3</option>
          <option value="1.6">Spacing 1.6</option>
          <option value="2">Spacing 2.0</option>
        </select>
        <Spacer />
        <span className="muted small ellipsis epub-title">{book.title}{book.author ? ` · ${book.author}` : ""}</span>
      </Toolbar>
      {book.obfuscatedFonts && (
        <div className="epub-note">Some fonts in this book are protected. UniView uses a fallback font.</div>
      )}
      <div className="epub-body">
        {settings.tocOpen && (
          <nav className="epub-toc" aria-label="Contents">
            {book.toc.map((t, i) => (
              <button
                key={i}
                style={{ paddingLeft: 12 + t.depth * 14 }}
                className={!coverShown && t.href === part ? "active" : ""}
                aria-current={!coverShown && t.href === part ? "location" : undefined}
                onClick={() => openPart(t.href, t.fragment)}
              >
                {t.title}
              </button>
            ))}
          </nav>
        )}
        {coverShown && coverUrl ? (
          <div className="epub-cover" data-testid="epub-cover">
            <img className="epub-cover-art" src={coverUrl} alt={`Cover of ${book.title}`} />
            <div className="epub-cover-meta">
              <h1>{book.title}</h1>
              {book.author && <p>{book.author}</p>}
              <button className="primary" onClick={() => openChapter(0)}>Start reading</button>
            </div>
          </div>
        ) : (
          /* allow-same-origin without allow-scripts: chapter scripts never run, but UniView can route link clicks. */
          <iframe
            ref={frame}
            className="epub-frame"
            title="Chapter"
            sandbox="allow-same-origin"
            srcDoc={html}
            onLoad={onLoad}
            data-testid="epub-frame"
            style={{ touchAction: "pan-x pan-y", background: THEME_BG[settings.theme] }}
          />
        )}
      </div>
    </div>
  );
}
