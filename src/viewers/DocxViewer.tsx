import { useCallback, useEffect, useRef, useState } from "react";
import { renderAsync } from "docx-preview";
import { CorruptFileError } from "../core/errors";
import { assertZipWithinBudget } from "../core/zip";
import { Loading, Spacer, Toolbar, readAllChecked, useLoad, useReady } from "./common";
import { FindBar } from "./find/FindBar";
import { metafileToPng } from "./metafile";
import { useZoomGestures } from "./zoom-gestures";
import { enhanceComments } from "./docx/comments";
import { collectOutline, countWords, headingLevelsFromDoc, lastIndexAtMost, measureBounds, visiblePage, type Bounds, type OutlineItem, type TextStats } from "./docx/layout";
import { useDomFind } from "./docx/use-dom-find";
import type { ViewerProps } from "./types";
import "./docx/docx.css";

const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 3;
const PAGE_GAP = 48;

/** docx-preview leaves EMF/WMF pictures as broken data-URL images; draw them with the shared converter. */
async function convertMetafiles(root: HTMLElement, urls: string[]): Promise<void> {
  const images = root.querySelectorAll<HTMLImageElement>('img[src^="data:image/x-emf"], img[src^="data:image/x-wmf"]');
  for (const img of images) {
    const src = img.getAttribute("src") ?? "";
    const comma = src.indexOf(",");
    if (comma === -1 || !/;base64/i.test(src.slice(0, comma))) continue;
    try {
      const binary = atob(src.slice(comma + 1));
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      const png = await metafileToPng(bytes, /x-wmf/i.test(src) ? "wmf" : "emf");
      if (!png || !img.isConnected) continue;
      const url = URL.createObjectURL(png);
      urls.push(url);
      img.src = url;
    } catch {
      // Leave docx-preview's placeholder in place.
    }
  }
}

export default function DocxViewer({ source, onReady, active = true }: ViewerProps) {
  const data = useLoad(async (signal) => {
    const buf = await readAllChecked(source, signal);
    // docx-preview inflates the archive itself without limits; prove it is not a bomb first.
    assertZipWithinBudget(buf);
    return buf;
  }, [source]);
  const body = useRef<HTMLDivElement>(null);
  const styles = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [rendered, setRendered] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [zoom, setZoom] = useState(1);
  const [markup, setMarkup] = useState(true);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [navOpen, setNavOpen] = useState(false);
  const [activeHeading, setActiveHeading] = useState(0);
  const [page, setPage] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [stats, setStats] = useState<TextStats | null>(null);
  const scrollFrame = useRef(0);
  const outlineRef = useRef<OutlineItem[]>([]);
  outlineRef.current = outline;
  const pageBounds = useRef<Bounds[]>([]);
  const headingTops = useRef<number[]>([]);
  const find = useDomFind(body, active);
  const { clear: clearFind, refresh: refreshFind } = find;
  useReady(rendered, onReady);

  useZoomGestures(scroller, {
    zoom,
    setZoom,
    min: MIN_ZOOM,
    max: MAX_ZOOM,
    fit: 1,
    skipDoubleClick: true,
    enabled: active,
  });

  useEffect(() => {
    const bodyEl = body.current;
    const stylesEl = styles.current;
    if (!data || !bodyEl || !stylesEl) return;
    let cancelled = false;
    const metafileUrls: string[] = [];
    bodyEl.replaceChildren();
    stylesEl.replaceChildren();
    setRendered(false);
    setPage(1);
    setPageCount(0);
    setOutline([]);
    setActiveHeading(0);
    pageBounds.current = [];
    headingTops.current = [];
    clearFind();
    renderAsync(data, bodyEl, stylesEl, {
      inWrapper: true,
      ignoreLastRenderedPageBreak: true,
      experimental: true,
      useBase64URL: true,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
      renderComments: markup,
      renderChanges: markup,
      // An altChunk embeds arbitrary HTML in an unsandboxed iframe; never render it.
      renderAltChunks: false,
      breakPages: true,
    })
      .then((doc: unknown) => {
        if (cancelled || !body.current) return;
        const root = body.current;
        // Defence in depth: no frame or link inside a document may navigate the app.
        for (const f of root.querySelectorAll("iframe")) f.setAttribute("sandbox", "");
        setPageCount(root.querySelectorAll("section.docx").length);
        setOutline(collectOutline(root, headingLevelsFromDoc(doc)));
        setStats(countWords(root.textContent ?? ""));
        enhanceComments(root);
        void convertMetafiles(root, metafileUrls);
        setRendered(true);
        refreshFind();
      })
      .catch((err: Error) => !cancelled && setError(new CorruptFileError(`This Word document could not be rendered: ${err.message}`)));
    return () => {
      cancelled = true;
      for (const url of metafileUrls) URL.revokeObjectURL(url);
    };
  }, [data, markup, clearFind, refreshFind]);

  useEffect(() => {
    return () => {
      if (scrollFrame.current) cancelAnimationFrame(scrollFrame.current);
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, select, [contenteditable]")) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        window.print();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key !== "PageDown" && e.key !== "PageUp") return;
      const el = scroller.current;
      if (!el) return;
      e.preventDefault();
      const delta = el.clientHeight * 0.9;
      el.scrollTop = Math.max(0, el.scrollTop + (e.key === "PageDown" ? delta : -delta));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active]);

  /** Re-measure pages and headings only when layout changed, never per scroll frame. */
  const measure = useCallback(() => {
    const el = scroller.current;
    const root = body.current;
    if (!el || !root) return;
    const originTop = el.getBoundingClientRect().top - el.scrollTop;
    pageBounds.current = measureBounds(root.querySelectorAll("section.docx"), originTop);
    headingTops.current = outlineRef.current.map((item) => item.el.getBoundingClientRect().top - originTop);
  }, []);

  useEffect(() => {
    if (rendered) measure();
  }, [rendered, outline, zoom, measure]);

  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);

  const onScroll = useCallback(() => {
    if (scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      const el = scroller.current;
      if (!el) return;
      const top = el.scrollTop;
      if (pageBounds.current.length > 0) setPage(visiblePage(pageBounds.current, { top, bottom: top + el.clientHeight }) + 1);
      if (headingTops.current.length > 0) setActiveHeading(lastIndexAtMost(headingTops.current, top + 8));
    });
  }, []);

  const fitZoom = (mode: "fit-width" | "fit-page"): number => {
    const el = scroller.current;
    const pageEl = body.current?.querySelector("section.docx");
    if (!el || !pageEl) return 1;
    const rect = pageEl.getBoundingClientRect();
    const width = rect.width / zoom;
    const height = rect.height / zoom;
    if (width <= 0 || height <= 0) return 1;
    const byWidth = (el.clientWidth - PAGE_GAP) / width;
    const byHeight = (el.clientHeight - PAGE_GAP) / height;
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, mode === "fit-width" ? byWidth : Math.min(byWidth, byHeight)));
  };

  const onZoomChange = (value: string) => {
    if (value === "fit-width" || value === "fit-page") setZoom(fitZoom(value));
    else if (value) setZoom(Number(value));
  };

  if (error) throw error;
  const zoomValue = ZOOM_PRESETS.find((preset) => Math.abs(preset - zoom) < 0.005)?.toString() ?? "";
  return (
    <div className="viewer docx-viewer">
      <Toolbar>
        <button onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z / 1.2))} aria-label="Zoom out">−</button>
        <select className="docx-zoom" aria-label="Zoom" value={zoomValue} onChange={(e) => onZoomChange(e.target.value)}>
          {!zoomValue && (
            <option value="" disabled>
              {Math.round(zoom * 100)}%
            </option>
          )}
          {ZOOM_PRESETS.map((preset) => (
            <option key={preset} value={preset}>
              {Math.round(preset * 100)}%
            </option>
          ))}
          <option value="fit-width">Fit width</option>
          <option value="fit-page">Fit page</option>
        </select>
        <button onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z * 1.2))} aria-label="Zoom in">+</button>
        <button
          aria-pressed={markup}
          title="Show tracked changes and comments"
          onClick={() => setMarkup((value) => !value)}
        >
          Markup
        </button>
        <Spacer />
        {stats && (
          <span className="muted small docx-stats">
            {stats.words.toLocaleString()} words · {stats.chars.toLocaleString()} characters
          </span>
        )}
        {pageCount > 0 && (
          <span className="docx-page">
            Page {page} of {pageCount}
          </span>
        )}
        {outline.length > 0 && (
          <button aria-pressed={navOpen} onClick={() => setNavOpen((value) => !value)}>
            Navigation
          </button>
        )}
      </Toolbar>
      <div className="docx-main">
        {navOpen && outline.length > 0 && (
          <nav className="docx-nav" aria-label="Headings">
            {outline.map((item, index) => (
              <button
                key={item.el.id}
                className={index === activeHeading ? "active" : undefined}
                style={{ paddingLeft: `${(item.level - 1) * 12}px` }}
                title={item.text}
                onClick={() => {
                  item.el.scrollIntoView({ block: "start" });
                  setActiveHeading(index);
                }}
              >
                {item.text}
              </button>
            ))}
          </nav>
        )}
        <div
          ref={scroller}
          className="scroll docx-scroll"
          style={{ touchAction: "pan-x pan-y" }}
          onScroll={onScroll}
          onClick={(e) => {
            const a = (e.target as HTMLElement).closest("a");
            if (a && !a.getAttribute("href")?.startsWith("#")) e.preventDefault();
          }}
        >
          <div ref={styles} />
          <div ref={body} data-testid="docx-body" style={{ zoom, visibility: rendered ? "visible" : "hidden" }} />
        </div>
      </div>
      {!rendered && <Loading label="Laying out pages…" />}
      <FindBar
        open={find.open}
        total={find.total}
        index={find.index}
        onQuery={find.onQuery}
        onNext={find.next}
        onPrev={find.prev}
        onClose={find.close}
      />
    </div>
  );
}
