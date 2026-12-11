import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { CorruptFileError, ViewerError } from "../core/errors";
import { loadPdf } from "./loaders";
import { Loading, Spacer, Toolbar, readAllChecked, useLoad, useReady } from "./common";
import { useZoomGestures, type ZoomPreview } from "./zoom-gestures";
import { FindBar } from "./find/FindBar";
import { useFindShortcut } from "./find/useFindShortcut";
import { safePptxLink } from "./pptx-links";
import {
  buildOutlineTree,
  getPdfStorageKey,
  loadPdfState,
  projectRect,
  resolveDestinationPage,
  savePdfState,
  searchPdfDocument,
  type CachedTextItem,
  type PdfOutlineNode,
  type PdfSearchHit,
  type ZoomMode,
} from "./pdf/pdf-helpers";
import "./pdf/pdf.css";
import type { ViewerProps } from "./types";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const asset = (p: string) => new URL(`pdfjs/${p}`, document.baseURI).href;

export default function PdfViewer({ source, onReady, active = true }: ViewerProps) {
  const [password, setPassword] = useState<string | undefined>(undefined);
  const [needsPassword, setNeedsPassword] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [pwInput, setPwInput] = useState("");

  const doc = useLoad(async (signal) => {
    try {
      const loaded = await loadPdf(
        (sig) => readAllChecked(source, sig),
        (data) =>
          pdfjs.getDocument({
            data,
            password,
            cMapUrl: asset("cmaps/"),
            cMapPacked: true,
            standardFontDataUrl: asset("standard_fonts/"),
            wasmUrl: asset("wasm/"),
            iccUrl: asset("iccs/"),
            enableXfa: false,
            stopAtErrors: false,
          }),
        signal,
      );
      setNeedsPassword(false);
      setPasswordError("");
      return loaded;
    } catch (err) {
      if (signal.aborted || !(err instanceof Error) || err instanceof ViewerError) throw err;
      if (err.name === "PasswordException") {
        setNeedsPassword(true);
        setPasswordError(password !== undefined ? "Incorrect password. Please try again." : "");
        return null;
      }
      throw new CorruptFileError(`This PDF could not be read: ${err.message}`);
    }
  }, [source, password]);

  // Destroying the loading task frees the worker and every page of the document.
  useEffect(() => () => void doc?.task.destroy(), [doc]);

  if (needsPassword) {
    return (
      <div className="viewer pdf-viewer">
        <div className="pdf-password-wrap">
          <div className="pdf-password-card">
            <h3>Password-protected PDF</h3>
            <p>Enter the password to open {source.name}.</p>
            {passwordError && <div id="pdf-password-error" className="pdf-password-error">{passwordError}</div>}
            <form
              className="pdf-password-form"
              onSubmit={(e) => {
                e.preventDefault();
                setPassword(pwInput);
              }}
            >
              <input
                type="password"
                aria-label="Password"
                aria-describedby={passwordError ? "pdf-password-error" : undefined}
                placeholder="Enter PDF password"
                value={pwInput}
                onChange={(e) => setPwInput(e.target.value)}
                autoFocus
              />
              <button type="submit">Unlock</button>
            </form>
          </div>
        </div>
      </div>
    );
  }

  if (!doc) return <Loading />;
  return <PdfDocument doc={doc.doc} storageKey={getPdfStorageKey(source, doc.doc.fingerprints?.[0])} onReady={onReady} active={active} />;
}

function PdfDocument({
  doc,
  storageKey,
  onReady,
  active,
}: {
  doc: PDFDocumentProxy;
  storageKey: string;
  onReady: () => void;
  active: boolean;
}) {
  const saved = useMemo(() => loadPdfState(storageKey), [storageKey]);
  const [zoom, setZoom] = useState<ZoomMode>(saved?.zoom ?? "fit-width");
  const [rotation, setRotation] = useState(0);
  const [page, setPage] = useState(saved?.page && saved.page <= doc.numPages ? saved.page : 1);
  const [pageInput, setPageInput] = useState(String(saved?.page && saved.page <= doc.numPages ? saved.page : 1));
  const [viewportSize, setViewportSize] = useState({ w: 0, h: 0 });
  const [baseSize, setBaseSize] = useState<{ w: number; h: number } | null>(null);
  const [preview, setPreview] = useState<ZoomPreview | null>(null);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<"outline" | "thumbs">("outline");
  const [outline, setOutline] = useState<PdfOutlineNode[] | null>(null);

  const [findOpen, setFindOpen] = useState(false);
  const [hits, setHits] = useState<PdfSearchHit[]>([]);
  const [hitIndex, setHitIndex] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2000);
    return () => clearTimeout(t);
  }, [toast]);
  const [searching, setSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<{ done: number; total: number } | null>(null);
  const [searchCapped, setSearchCapped] = useState(false);
  const [scannedNotice, setScannedNotice] = useState(false);
  const [printing, setPrinting] = useState<{ done: number; total: number } | null>(null);
  const [printCanvases, setPrintCanvases] = useState<string[]>([]);

  const scroller = useRef<HTMLDivElement>(null);
  const pageInputRef = useRef<HTMLInputElement>(null);
  const textCache = useRef(new Map<number, CachedTextItem[]>());
  const searchAbort = useRef<AbortController | null>(null);
  const restoredScroll = useRef(false);

  useEffect(() => {
    let live = true;
    void doc.getPage(1).then((p) => {
      const vp = p.getViewport({ scale: 1, rotation: (p.rotate + rotation) % 360 });
      if (live) setBaseSize({ w: vp.width, h: vp.height });
    });
    return () => {
      live = false;
    };
  }, [doc, rotation]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewportSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setViewportSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let live = true;
    void doc.getOutline().then(async (raw) => {
      const tree = await buildOutlineTree(doc, raw);
      if (live) setOutline(tree);
    }).catch(() => {
      if (live) setOutline([]);
    });
    return () => {
      live = false;
    };
  }, [doc]);

  useEffect(() => {
    savePdfState(storageKey, { page, zoom });
  }, [storageKey, page, zoom]);

  const fitWidthScale = !baseSize || !viewportSize.w ? 1 : Math.max(0.25, Math.min(4, (viewportSize.w - 32) / baseSize.w));
  const fitPageScale =
    !baseSize || !viewportSize.w || !viewportSize.h
      ? 1
      : Math.max(0.25, Math.min(4, Math.min((viewportSize.w - 32) / baseSize.w, (viewportSize.h - 32) / baseSize.h)));

  const scale =
    zoom === "fit-width"
      ? fitWidthScale
      : zoom === "fit-page"
        ? fitPageScale
        : zoom === "actual"
          ? 96 / 72
          : zoom;

  const displayScale = preview ? preview.zoom : scale;

  useZoomGestures(scroller, {
    zoom: scale,
    setZoom: (z) => setZoom(typeof z === "function" ? z(scale) : z),
    min: 0.25,
    max: 4,
    fit: fitWidthScale,
    onResetToFit: () => setZoom("fit-width"),
    onPreview: setPreview,
    enabled: active,
  });

  const goTo = useCallback(
    (n: number) => {
      const clamped = Math.max(1, Math.min(doc.numPages, n));
      setPage(clamped);
      setPageInput(String(clamped));
      const target = scroller.current?.querySelector<HTMLElement>(`[data-page="${clamped}"]`);
      target?.scrollIntoView({ block: "start" });
    },
    [doc.numPages],
  );

  // Restore saved page once baseSize is ready
  useEffect(() => {
    if (baseSize && !restoredScroll.current) {
      restoredScroll.current = true;
      if (saved?.page && saved.page > 1 && saved.page <= doc.numPages) {
        goTo(saved.page);
      }
    }
  }, [baseSize, doc.numPages, goTo, saved]);

  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const pages = el.querySelectorAll<HTMLElement>("[data-page]");
    const mid = el.scrollTop + el.clientHeight / 3;
    for (const p of pages) {
      if (p.offsetTop + p.offsetHeight > mid) {
        const next = Number(p.dataset.page);
        setPage(next);
        setPageInput(String(next));
        break;
      }
    }
  }, []);

  const runSearch = useCallback(
    async (q: string, opts: { caseSensitive: boolean; wholeWord: boolean }) => {
      searchAbort.current?.abort();
      const ctrl = new AbortController();
      searchAbort.current = ctrl;
      if (!q.trim()) {
        setHits([]);
        setHitIndex(0);
        setSearching(false);
        setSearchProgress(null);
        setSearchCapped(false);
        setScannedNotice(false);
        return;
      }
      setSearching(true);
      setSearchProgress({ done: 0, total: doc.numPages });
      setSearchCapped(false);
      setScannedNotice(false);
      const res = await searchPdfDocument(doc, q, opts, textCache.current, ctrl.signal, (done, total) => {
        if (!ctrl.signal.aborted) setSearchProgress({ done, total });
      });
      if (ctrl.signal.aborted) return;
      setHits(res.hits);
      setHitIndex(0);
      setSearching(false);
      setSearchProgress(null);
      setSearchCapped(res.capped);
      setScannedNotice(res.isScanned);
      if (res.hits[0]) {
        goTo(res.hits[0].page);
      }
    },
    [doc, goTo],
  );

  const handlePrint = useCallback(async () => {
    if (printing) return;
    setPrinting({ done: 0, total: doc.numPages });
    const urls: string[] = [];
    try {
      for (let n = 1; n <= doc.numPages; n++) {
        const p = await doc.getPage(n);
        const vp = p.getViewport({ scale: 2, rotation: (p.rotate + rotation) % 360 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(vp.width));
        canvas.height = Math.max(1, Math.floor(vp.height));
        await p.render({ canvas, viewport: vp }).promise;
        urls.push(canvas.toDataURL("image/png"));
        setPrinting({ done: n, total: doc.numPages });
      }
      setPrintCanvases(urls);
      await new Promise((r) => setTimeout(r, 0));
      window.print();
    } finally {
      setPrinting(null);
    }
  }, [doc, printing, rotation]);

  const nextHit = useCallback(() => {
    const hit = hits[(hitIndex + 1) % hits.length];
    if (!hit) return;
    setHitIndex((hitIndex + 1) % hits.length);
    goTo(hit.page);
  }, [hits, hitIndex, goTo]);

  const prevHit = useCallback(() => {
    const prev = (hitIndex - 1 + hits.length) % hits.length;
    const hit = hits[prev];
    if (!hit) return;
    setHitIndex(prev);
    goTo(hit.page);
  }, [hits, hitIndex, goTo]);

  useFindShortcut(
    active,
    useCallback(() => setFindOpen(true), []),
    nextHit,
    prevHit,
  );

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const inInput = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
      if (inInput) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "g") {
        e.preventDefault();
        pageInputRef.current?.focus();
        pageInputRef.current?.select();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        void handlePrint();
        return;
      }
      if (e.key === "PageDown") {
        e.preventDefault();
        goTo(page + 1);
      } else if (e.key === "PageUp") {
        e.preventDefault();
        goTo(page - 1);
      } else if (e.key === "Home") {
        e.preventDefault();
        goTo(1);
      } else if (e.key === "End") {
        e.preventDefault();
        goTo(doc.numPages);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, doc.numPages, goTo, handlePrint, page]);

  const hitsByPage = useMemo(() => {
    const map = new Map<number, { hit: PdfSearchHit; isCurrent: boolean }[]>();
    hits.forEach((hit, idx) => {
      const list = map.get(hit.page) ?? [];
      list.push({ hit, isCurrent: idx === hitIndex });
      map.set(hit.page, list);
    });
    return map;
  }, [hits, hitIndex]);

  return (
    <div className="viewer pdf-viewer">
      <Toolbar>
        <button
          onClick={() => setSidebarOpen((o) => !o)}
          className={sidebarOpen ? "active" : ""}
          title="Toggle sidebar"
          aria-label="Toggle sidebar"
        >
          ☰
        </button>
        <span className="sep" />
        <button onClick={() => setZoom(Math.max(0.25, scale / 1.25))} aria-label="Zoom out" title="Zoom out (Ctrl -)">−</button>
        <span className="muted" data-testid="pdf-zoom-label">{Math.round(displayScale * 100)}%</span>
        <button onClick={() => setZoom(Math.min(4, scale * 1.25))} aria-label="Zoom in" title="Zoom in (Ctrl +)">+</button>
        <button onClick={() => setZoom("fit-width")} className={zoom === "fit-width" && !preview ? "active" : ""} title="Fit width (Ctrl+0)">Fit width</button>
        <button onClick={() => setZoom("fit-page")} className={zoom === "fit-page" && !preview ? "active" : ""} aria-label="Fit page" aria-pressed={zoom === "fit-page"} title="Fit page">Fit page</button>
        <button onClick={() => setZoom("actual")} className={zoom === "actual" && !preview ? "active" : ""} title="Actual size">100%</button>
        <button onClick={() => setRotation((r) => (r + 90) % 360)} title="Rotate 90° clockwise" aria-label="Rotate 90° clockwise">↻</button>
        <span className="sep" />
        <span className="pdf-page-jump">
          <input
            ref={pageInputRef}
            className="pdf-page-input"
            type="text"
            aria-label="Current page"
            value={pageInput}
            onChange={(e) => setPageInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const parsed = parseInt(pageInput, 10);
                if (!Number.isNaN(parsed)) goTo(parsed);
              }
            }}
            onBlur={() => setPageInput(String(page))}
          />
          <span className="muted" data-testid="pdf-page-total">/ {doc.numPages}</span>
        </span>
        <Spacer />
        {searching && searchProgress && (
          <span className="muted small" data-testid="pdf-search-progress">
            Searching {searchProgress.done}/{searchProgress.total}…
          </span>
        )}
        {!searching && searchCapped && (
          <span className="muted small" data-testid="pdf-search-capped">
            10,000+ matches (capped)
          </span>
        )}
        {scannedNotice && <span className="muted small">Scanned PDF: text search unavailable</span>}
        <button
          onClick={() => void handlePrint()}
          disabled={printing !== null}
          title="Print (Ctrl+P)"
          aria-label="Print"
        >
          {printing ? `Preparing ${printing.done}/${printing.total}…` : "Print"}
        </button>
        <button onClick={() => setFindOpen((o) => !o)} className={findOpen ? "active" : ""} title="Find (Ctrl+F)" aria-label="Find">Find</button>
      </Toolbar>

      <FindBar
        open={findOpen}
        total={searching ? null : hits.length}
        index={hitIndex}
        onQuery={runSearch}
        onNext={nextHit}
        onPrev={prevHit}
        onClose={() => {
          setFindOpen(false);
          searchAbort.current?.abort();
          setHits([]);
          setHitIndex(0);
        }}
      />

      <div className="pdf-body">
        {sidebarOpen && (
          <aside className="pdf-sidebar" aria-label="Document navigation">
            <div className="pdf-sidebar-tabs">
              <button className={sidebarTab === "outline" ? "active" : ""} onClick={() => setSidebarTab("outline")}>Outline</button>
              <button className={sidebarTab === "thumbs" ? "active" : ""} onClick={() => setSidebarTab("thumbs")}>Thumbnails</button>
            </div>
            <div className="pdf-sidebar-content">
              {sidebarTab === "outline" ? (
                outline && outline.length > 0 ? (
                  <OutlineTree nodes={outline} onSelect={goTo} />
                ) : (
                  <div className="muted small">No outline available</div>
                )
              ) : (
                <div className="pdf-thumbs">
                  {Array.from({ length: doc.numPages }, (_, i) => (
                    <PdfThumbnail key={i} doc={doc} n={i + 1} rotation={rotation} active={page === i + 1} onSelect={goTo} />
                  ))}
                </div>
              )}
            </div>
          </aside>
        )}

        <div className="scroll pdf-pages" ref={scroller} onScroll={onScroll}>
          <div className="pdf-pages-inner" style={preview?.style}>
            {baseSize &&
              Array.from({ length: doc.numPages }, (_, i) => (
                <PdfPage
                  key={i}
                  doc={doc}
                  n={i + 1}
                  scale={scale}
                  rotation={rotation}
                  nearCurrent={Math.abs(i + 1 - page) <= 4}
                  estimate={baseSize}
                  root={scroller}
                  hits={hitsByPage.get(i + 1)}
                  onGoTo={goTo}
                  onLinkCopied={() => setToast("Link copied")}
                  onFirstPaint={i === 0 ? onReady : undefined}
                />
              ))}
          </div>
          {toast && <div className="pdf-toast" role="status">{toast}</div>}
        </div>
      </div>
      {printCanvases.length > 0 && (
        <div className="pdf-print-pages" aria-hidden="true">
          {printCanvases.map((src, i) => (
            <img key={i} src={src} alt="" className="pdf-print-page" />
          ))}
        </div>
      )}
    </div>
  );
}

function OutlineTree({ nodes, onSelect }: { nodes: PdfOutlineNode[]; onSelect: (page: number) => void }) {
  return (
    <ul className="pdf-outline-list">
      {nodes.map((node, idx) => (
        <li key={idx}>
          <button
            className="pdf-outline-item"
            title={node.title}
            onClick={() => node.page && onSelect(node.page)}
            disabled={!node.page}
          >
            {node.title}
          </button>
          {node.items.length > 0 && <OutlineTree nodes={node.items} onSelect={onSelect} />}
        </li>
      ))}
    </ul>
  );
}

function PdfThumbnail({
  doc,
  n,
  rotation,
  active,
  onSelect,
}: {
  doc: PDFDocumentProxy;
  n: number;
  rotation: number;
  active: boolean;
  onSelect: (page: number) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    setSrc(null);
  }, [doc, n, rotation]);

  useEffect(() => {
    const el = ref.current;
    if (!el || src) return;
    let cancelled = false;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      void (async () => {
        const page = await doc.getPage(n);
        if (cancelled) return;
        const vp = page.getViewport({ scale: 0.2, rotation: (page.rotate + rotation) % 360 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(vp.width));
        canvas.height = Math.max(1, Math.floor(vp.height));
        await page.render({ canvas, viewport: vp }).promise.catch(() => {});
        if (!cancelled) setSrc(canvas.toDataURL("image/jpeg", 0.6));
      })();
    });
    io.observe(el);
    return () => {
      cancelled = true;
      io.disconnect();
    };
  }, [doc, n, rotation, src]);

  return (
    <button ref={ref} className={`pdf-thumb${active ? " active" : ""}`} onClick={() => onSelect(n)}>
      {src ? <img src={src} alt={`Page ${n}`} /> : <div className="pdf-thumb-placeholder" />}
      <span>{n}</span>
    </button>
  );
}

interface ProjectedAnnotation {
  kind: "link" | "widget";
  left: number;
  top: number;
  width: number;
  height: number;
  url?: string;
  dest?: string | unknown[];
  fieldName?: string;
  fieldValue?: string;
}

function PdfPage({
  doc,
  n,
  scale,
  rotation,
  nearCurrent,
  estimate,
  root,
  hits,
  onGoTo,
  onLinkCopied,
  onFirstPaint,
}: {
  doc: PDFDocumentProxy;
  n: number;
  scale: number;
  rotation: number;
  nearCurrent: boolean;
  estimate: { w: number; h: number };
  root: React.RefObject<HTMLDivElement | null>;
  hits?: { hit: PdfSearchHit; isCurrent: boolean }[];
  onGoTo: (page: number) => void;
  onLinkCopied?: () => void;
  onFirstPaint?: () => void;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(n <= 2);
  const [size, setSize] = useState<{ w: number; h: number }>(estimate);
  const [painted, setPainted] = useState(false);
  const [annotations, setAnnotations] = useState<ProjectedAnnotation[]>([]);
  const [vpTransform, setVpTransform] = useState<number[] | null>(null);
  const pageRef = useRef<PDFPageProxy | null>(null);
  useReady(painted && !!onFirstPaint, onFirstPaint ?? (() => {}));

  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => entries.forEach((e) => setVisible(e.isIntersecting)),
      { root: root.current, rootMargin: "800px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  const shouldRender = visible || nearCurrent;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!shouldRender) {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      return;
    }
    let cancelled = false;
    let renderTask: ReturnType<PDFPageProxy["render"]> | undefined;
    let textLayer: pdfjs.TextLayer | undefined;
    void (async () => {
      const page = pageRef.current ?? (await doc.getPage(n));
      pageRef.current = page;
      if (cancelled) return;
      const vp = page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
      setSize({ w: vp.width / scale, h: vp.height / scale });
      setVpTransform(vp.transform);
      if (!canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      canvas.style.width = `${Math.floor(vp.width)}px`;
      canvas.style.height = `${Math.floor(vp.height)}px`;
      renderTask = page.render({ canvas, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
      try {
        await renderTask.promise;
      } catch {
        return; // cancelled by a zoom change
      }
      if (cancelled) return;
      setPainted(true);

      const rawAnnots = await page.getAnnotations().catch(() => []);
      if (!cancelled) {
        const projected: ProjectedAnnotation[] = [];
        for (const a of rawAnnots) {
          if (!Array.isArray(a.rect) || a.rect.length !== 4) continue;
          const box = projectRect(vp.transform, a.rect);
          if (a.subtype === "Link") {
            projected.push({ kind: "link", ...box, url: a.url, dest: a.dest });
          } else if (a.subtype === "Widget") {
            let fieldValue = "";
            if (a.checkBox || a.radioButton) {
              const raw = a.buttonValue ?? a.fieldValue;
              const checked = Boolean(raw && raw !== "Off" && (!a.exportValue || raw === a.exportValue));
              fieldValue = a.radioButton ? (checked ? "◉" : "○") : (checked ? "☑" : "☐");
            } else if (Array.isArray(a.fieldValue)) {
              fieldValue = a.fieldValue.join(", ");
            } else if (a.fieldValue != null) {
              fieldValue = String(a.fieldValue);
            }
            projected.push({
              kind: "widget",
              ...box,
              fieldName: a.fieldName || "Form field",
              fieldValue,
            });
          }
        }
        setAnnotations(projected);
      }

      const text = textRef.current;
      if (text) {
        text.replaceChildren();
        text.style.setProperty("--total-scale-factor", String(scale));
        textLayer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport: vp });
        await textLayer.render().catch(() => {});
      }
    })();
    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
    };
  }, [doc, n, scale, rotation, shouldRender]);

  return (
    <div className="pdf-page" data-page={n} ref={holder} style={{ width: size.w * scale, height: size.h * scale }}>
      <canvas ref={canvasRef} aria-label={`Page ${n}`} />
      <div className="textLayer" ref={textRef} />
      {hits && vpTransform && (
        <div className="pdf-find-highlights">
          {hits.map(({ hit, isCurrent }, idx) => {
            const p1 = pdfjs.Util.transform(vpTransform, [1, 0, 0, 1, hit.left, hit.top]);
            const p2 = pdfjs.Util.transform(vpTransform, [1, 0, 0, 1, hit.left + hit.width, hit.top + hit.height]);
            return (
              <div
                key={idx}
                className={`pdf-find-hit${isCurrent ? " current" : ""}`}
                style={{
                  left: Math.min(p1[4], p2[4]),
                  top: Math.min(p1[5], p2[5]),
                  width: Math.max(4, Math.abs(p2[4] - p1[4])),
                  height: Math.max(4, Math.abs(p2[5] - p1[5])),
                }}
              />
            );
          })}
        </div>
      )}
      {annotations.length > 0 && (
        <div className="pdf-annotations">
          {annotations.map((a, idx) =>
            a.kind === "link" ? (
              <a
                key={idx}
                className="pdf-link"
                href={a.url ? safePptxLink(a.url) ?? "#" : "#"}
                aria-label={a.url ? `External link: ${a.url}` : "Internal link"}
                style={{ left: a.left, top: a.top, width: a.width, height: a.height }}
                onClick={(e) => {
                  e.preventDefault();
                  if (a.url) {
                    const safe = safePptxLink(a.url);
                    if (!safe) return;
                    if (window.confirm(`Copy external link URL to clipboard?\n${safe}`)) {
                      void navigator.clipboard?.writeText(safe).then(() => onLinkCopied?.()).catch(() => {});
                    }
                  } else if (a.dest) {
                    void resolveDestinationPage(doc, a.dest).then((p) => p && onGoTo(p));
                  }
                }}
              />
            ) : (
              <div
                key={idx}
                className="pdf-field"
                aria-label={`Form field: ${a.fieldName}${a.fieldValue ? ` = ${a.fieldValue}` : ""} (read-only)`}
                title={`${a.fieldName}${a.fieldValue ? `: ${a.fieldValue}` : ""} (read-only)`}
                style={{ left: a.left, top: a.top, width: a.width, height: a.height }}
              >
                {a.fieldValue && <span className="pdf-field-value">{a.fieldValue}</span>}
              </div>
            ),
          )}
        </div>
      )}
    </div>
  );
}
