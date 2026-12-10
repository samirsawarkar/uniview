import { safePptxLink } from './pptx-links';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { parsePptx, type Fill, type Paragraph, type Presentation, type ShapeEffects, type Slide, type SlideElement, type TextBody } from "../core/pptx";
import { readZipEntries } from "../core/zip";
import { extOf } from "../core/detect";
import { Loading, Spacer, Toolbar, readAllChecked, useReady, useViewerBack } from "./common";
import { findPresenterEntrySlide, findNextSlide, findPrevSlide, findVisibleSlide } from "./pptx-navigation";
import { useZoomGestures } from "./zoom-gestures";
import type { ViewerProps } from "./types";
import { ChartView } from "./pptx/ChartView";
import { PresenterView, type BlankScreen, type PresenterMode } from "./pptx/PresenterView";
import { SlideSorter } from "./pptx/SlideSorter";
import "./pptx/pptx.css";

const IMAGE_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp",
  svg: "image/svg+xml", webp: "image/webp", tif: "image/tiff", tiff: "image/tiff",
};

import { metafileToPng } from './metafile';

type Urls = (part: string) => string | undefined;

export function useImageUrls(pres: Presentation | null): Urls {
  const cache = useRef(new Map<string, string | null>());
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const c = cache.current;
    let active = true;

    if (pres) {
      (async () => {
        for (const entry of pres.pkg.entries) {
          const ext = extOf(entry.name).toLowerCase();
          if ((ext === 'emf' || ext === 'wmf') && entry.size <= 32 * 1024 * 1024) {
            try {
              const raw = pres.pkg.bytesOf(entry.name);
              const png = raw ? await metafileToPng(raw, ext) : null;
              if (!active) return;
              if (png) {
                const url = URL.createObjectURL(png);
                c.set(entry.name, url);
                setRevision((r) => r + 1);
              } else {
                c.set(entry.name, null);
              }
            } catch {
              if (active) c.set(entry.name, null);
            }
          }
        }
      })();
    }

    return () => {
      active = false;
      for (const u of c.values()) if (u) URL.revokeObjectURL(u);
      c.clear();
    };
  }, [pres]);

  return useCallback(
    (part: string) => {
      if (!pres) return undefined;
      const hit = cache.current.get(part);
      if (hit !== undefined) return hit ?? undefined;
      const ext = extOf(part).toLowerCase();
      if (ext === 'emf' || ext === 'wmf') return undefined;
      const mime = IMAGE_MIME[extOf(part)];
      const bytes = mime ? pres.pkg.bytesOf(part) : undefined;
      const url = bytes ? URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime })) : null;
      cache.current.set(part, url);
      return url ?? undefined;
    },
    [pres, revision],
  );
}

export default function PptxViewer({ source, onReady, active = true }: ViewerProps) {
  const [thumb, setThumb] = useState<string | null>(null);
  const [pres, setPres] = useState<Presentation | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [current, setCurrent] = useState(0);
  const [presenterMode, setPresenterMode] = useState<PresenterMode | null>(null);
  const [blankScreen, setBlankScreen] = useState<BlankScreen>(null);
  const [jumpDigits, setJumpDigits] = useState("");
  const [showNotes, setShowNotes] = useState(false);
  const [showSorter, setShowSorter] = useState(false);
  const [zoom, setZoom] = useState(1);
  const urls = useImageUrls(pres);
  const main = useRef<HTMLDivElement>(null);
  const jumpTimer = useRef(0);
  // A rail click scrolls the deck; that scroll must not steal the selection it came from.
  const pinned = useRef(-1);
  const settle = useRef(0);
  const unpin = useCallback(() => { pinned.current = -1; }, []);
  const presenting = presenterMode !== null;
  useReady(!!thumb || !!pres, onReady);

  useZoomGestures(main, {
    zoom,
    setZoom,
    min: 0.5,
    max: 3,
    fit: 1,
    enabled: active && !presenting,
  });

  useEffect(() => {
    const ctrl = new AbortController();
    let thumbUrl: string | null = null;
    setPres(null);
    setThumb(null);
    void (async () => {
      try {
        const buf = new Uint8Array(await readAllChecked(source, ctrl.signal));
        // The embedded thumbnail is a cheap first view while the whole deck parses.
        const t = readZipEntries(buf, (n) => /^docProps\/thumbnail\.(jpe?g|png)$/i.test(n));
        const tb = [...t.values()][0];
        if (tb && !ctrl.signal.aborted) {
          thumbUrl = URL.createObjectURL(new Blob([tb as BlobPart]));
          setThumb(thumbUrl);
        }
        await new Promise((r) => setTimeout(r, 0));
        if (ctrl.signal.aborted) return;
        setPres(parsePptx(buf));
      } catch (err) {
        if (!ctrl.signal.aborted) setError(err);
      }
    })();
    return () => {
      ctrl.abort();
      if (thumbUrl) URL.revokeObjectURL(thumbUrl);
    };
  }, [source]);

  const slides = useMemo(() => pres?.slides ?? [], [pres]);
  const go = useCallback((n: number) => {
    const i = Math.max(0, Math.min(slides.length - 1, n));
    pinned.current = i;
    // A click that causes no scroll would otherwise pin forever.
    clearTimeout(settle.current);
    settle.current = window.setTimeout(unpin, 150);
    setCurrent(i);
    if (!presenting) {
      setShowSorter(false);
      main.current?.querySelector(`[data-slide="${i}"]`)?.scrollIntoView({ block: "start", behavior: "auto" });
    }
  }, [slides.length, presenting, unpin]);

  const startPresenting = useCallback((mode: PresenterMode = "present") => {
    const entry = findPresenterEntrySlide(slides, current);
    if (entry >= 0) setCurrent(entry);
    setBlankScreen(null);
    setJumpDigits("");
    setPresenterMode(mode);
  }, [slides, current]);

  const exitPresenting = useCallback(() => {
    clearTimeout(jumpTimer.current);
    setJumpDigits("");
    setBlankScreen(null);
    setPresenterMode(null);
  }, []);

  const activePresentIndex = useMemo(() => {
    const entry = findPresenterEntrySlide(slides, current);
    return entry >= 0 ? (slides[current]?.hidden ? entry : current) : -1;
  }, [slides, current]);

  const stepNextSlide = useCallback(() => {
    const base = activePresentIndex >= 0 ? activePresentIndex : current;
    const next = findNextSlide(slides, base);
    if (next !== base) setCurrent(next);
  }, [slides, activePresentIndex, current]);

  const stepPrevSlide = useCallback(() => {
    const base = activePresentIndex >= 0 ? activePresentIndex : current;
    const prev = findPrevSlide(slides, base);
    if (prev !== base) setCurrent(prev);
  }, [slides, activePresentIndex, current]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!active) return;
      const targetEl = e.target instanceof Element ? e.target : null;
      if (targetEl?.closest("input, textarea, select")) return;
      unpin();
      if (e.key === "F5" && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        startPresenting(e.altKey ? "presenter" : "present");
        return;
      }
      if (!presenting) return;
      if (e.key === "Escape") {
        e.preventDefault();
        exitPresenting();
        return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === "b") {
          e.preventDefault();
          setBlankScreen((v) => (v === "black" ? null : "black"));
          return;
        }
        if (lower === "w") {
          e.preventDefault();
          setBlankScreen((v) => (v === "white" ? null : "white"));
          return;
        }
        if (/^[0-9]$/.test(e.key)) {
          e.preventDefault();
          clearTimeout(jumpTimer.current);
          setJumpDigits((d) => (d.length < 5 ? d + e.key : d));
          jumpTimer.current = window.setTimeout(() => setJumpDigits(""), 2000);
          return;
        }
        if (e.key === "Backspace" && jumpDigits) {
          e.preventDefault();
          setJumpDigits((d) => d.slice(0, -1));
          return;
        }
        if (e.key === "Enter") {
          if (jumpDigits) {
            e.preventDefault();
            const target = Math.max(0, Math.min(slides.length - 1, Number(jumpDigits) - 1));
            clearTimeout(jumpTimer.current);
            setJumpDigits("");
            setCurrent(target);
            return;
          }
          if (targetEl?.closest("button")) return;
          e.preventDefault();
          stepNextSlide();
          return;
        }
        if (e.key === " " && targetEl?.closest("button")) return;
        if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " " || lower === "n") {
          e.preventDefault();
          stepNextSlide();
          return;
        }
        if (e.key === "ArrowLeft" || e.key === "PageUp" || e.key === "Backspace" || lower === "p") {
          e.preventDefault();
          stepPrevSlide();
          return;
        }
        if (e.key === "Home") {
          e.preventDefault();
          const first = findPresenterEntrySlide(slides, 0);
          if (first >= 0) setCurrent(first);
          return;
        }
        if (e.key === "End") {
          e.preventDefault();
          const last = findPrevSlide(slides, slides.length);
          if (last >= 0 && last < slides.length) setCurrent(last);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, presenting, current, slides, jumpDigits, startPresenting, exitPresenting, stepNextSlide, stepPrevSlide, unpin]);

  useEffect(() => () => clearTimeout(jumpTimer.current), []);

  useViewerBack(active && presenting, exitPresenting);

  if (error) throw error;
  if (!pres) {
    return thumb ? (
      <div className="viewer pptx-viewer">
        <div className="scroll pptx-main"><div className="slide-frame"><img src={thumb} alt="Presentation preview" className="pptx-thumb-preview" /></div></div>
        <div className="parse-badge" role="status">Rendering slides…</div>
      </div>
    ) : (
      <Loading label="Rendering slides…" />
    );
  }

  if (presenterMode) {
    return (
      <PresenterView
        mode={presenterMode}
        pres={pres}
        slides={slides}
        activeIndex={activePresentIndex}
        blankScreen={blankScreen}
        jumpDigits={jumpDigits}
        onPrev={stepPrevSlide}
        onNext={stepNextSlide}
        onToggleMode={() => setPresenterMode((m) => (m === "presenter" ? "present" : "presenter"))}
        onToggleBlank={(kind) => setBlankScreen((v) => (v === kind ? null : kind))}
        onExit={exitPresenting}
        renderSlide={(slide, width) => <SlideView pres={pres} slide={slide} urls={urls} width={width} onJumpSlide={go} />}
        renderFitSlide={(slide) => <FitSlide pres={pres} slide={slide} urls={urls} onJumpSlide={go} />}
      />
    );
  }

  return (
    <div className="viewer pptx-viewer">
      <Toolbar>
        <button onClick={() => startPresenting("present")} title="Present (F5)">▶ Present</button>
        <button onClick={() => startPresenting("presenter")} title="Presenter view (Alt+F5)">Presenter view</button>
        <button onClick={() => setShowSorter((v) => !v)} className={showSorter ? "active" : ""} aria-pressed={showSorter}>Sorter</button>
        <button onClick={() => setShowNotes((v) => !v)} className={showNotes ? "active" : ""}>Notes</button>
        <span className="sep" />
        <button onClick={() => setZoom((z) => Math.max(0.5, z / 1.25))} aria-label="Zoom out">−</button>
        <button onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
        <button onClick={() => setZoom((z) => Math.min(3, z * 1.25))} aria-label="Zoom in">+</button>
        <Spacer />
        <span className="muted small" data-testid="slide-count">{slides.length} slides{pres.warnings.length ? ` · ${pres.warnings.length} skipped item(s)` : ""}</span>
      </Toolbar>
      {showSorter ? (
        <SlideSorter
          slides={slides}
          current={current}
          onSelect={(i) => go(i)}
          renderThumb={(slide, width) => <LazySlide pres={pres} slide={slide} urls={urls} width={width} />}
        />
      ) : (
        <div className="pptx-body">
          <nav className="slide-rail" aria-label="Slides">
            {slides.map((s, i) => (
              <button
                key={i}
                className={`rail-item ${i === current ? "active" : ""} ${s.hidden ? "hidden-slide" : ""}`}
                style={s.hidden ? { opacity: 0.5 } : undefined}
                onClick={() => go(i)}
                aria-label={`Slide ${i + 1}${s.hidden ? " (hidden)" : ""}`}
              >
                <span className="rail-num">{i + 1}</span>
                <div style={{ position: "relative" }}>
                  <LazySlide pres={pres} slide={s} urls={urls} width={150} />
                  {s.hidden && (
                    <span
                      className="rail-hidden-label"
                      style={{
                        position: "absolute",
                        bottom: 4,
                        left: 4,
                        background: "rgba(0, 0, 0, 0.75)",
                        color: "#fff",
                        fontSize: "10px",
                        fontWeight: 600,
                        padding: "1px 6px",
                        borderRadius: "3px",
                        lineHeight: "14px",
                        letterSpacing: "0.3px",
                      }}
                    >
                      Hidden
                    </span>
                  )}
                </div>
              </button>
            ))}
          </nav>
          <div
            className="scroll pptx-main"
            ref={main}
            style={{ touchAction: "pan-x pan-y" }}
            onWheel={unpin}
            onTouchStart={unpin}
            onScroll={(e) => {
              const el = e.currentTarget;
              if (pinned.current >= 0) {
                // Hold the click's selection until this scroll settles.
                clearTimeout(settle.current);
                settle.current = window.setTimeout(unpin, 150);
                return;
              }
              const boxes = Array.from(el.querySelectorAll<HTMLElement>("[data-slide]"), (it) => ({ top: it.offsetTop, height: it.offsetHeight }));
              const i = findVisibleSlide(boxes, el.scrollTop, el.clientHeight);
              if (i >= 0) setCurrent(i);
            }}
          >
            <div style={{ width: "100%", zoom }}>
              {slides.map((s, i) => (
                <section key={i} className="slide-frame" data-slide={i} aria-label={`Slide ${i + 1}`}>
                  <ResponsiveSlide pres={pres} slide={s} urls={urls} onJumpSlide={go} />
                  {showNotes && s.notes && <div className="slide-notes">{s.notes}</div>}
                </section>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ResponsiveSlide({ pres, slide, urls, onJumpSlide }: { pres: Presentation; slide: Slide; urls: Urls; onJumpSlide?: (i: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.min(el.clientWidth, 1400)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return <div ref={ref} className="slide-holder">{w > 0 && <LazySlide pres={pres} slide={slide} urls={urls} width={w} onJumpSlide={onJumpSlide} />}</div>;
}

function FitSlide({ pres, slide, urls, onJumpSlide }: { pres: Presentation; slide: Slide; urls: Urls; onJumpSlide?: (i: number) => void }) {
  const [size, setSize] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => {
    const on = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const width = Math.min(size.w, (size.h * pres.widthPt) / pres.heightPt);
  return <SlideView pres={pres} slide={slide} urls={urls} width={width} onJumpSlide={onJumpSlide} />;
}

/** Renders a slide only once it scrolls near the viewport. */
function LazySlide(props: { pres: Presentation; slide: Slide; urls: Urls; width: number; onJumpSlide?: (i: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(props.slide.index < 3);
  useEffect(() => {
    if (seen || !ref.current) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: "600px" });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [seen]);
  const h = (props.width * props.pres.heightPt) / props.pres.widthPt;
  return <div ref={ref} style={{ width: props.width, height: h }}>{seen && <SlideView {...props} />}</div>;
}

export function SlideView({ pres, slide, urls, width, onJumpSlide }: { pres: Presentation; slide: Slide; urls: Urls; width: number; onJumpSlide?: (i: number) => void }) {
  const scale = width / pres.widthPt;
  return (
    <div className="slide" style={{ width, height: pres.heightPt * scale }} data-testid="slide">
      <div className="slide-inner" style={{ width: pres.widthPt, height: pres.heightPt, transform: `scale(${scale})`, ...fillStyle(slide.background, urls) }}>
        {slide.elements.map((el, i) => <SlideItem key={i} el={el} urls={urls} onJumpSlide={onJumpSlide} palette={pres.themePalette} />)}
      </div>
    </div>
  );
}

function fillStyle(fill: Fill | undefined, urls: Urls): CSSProperties {
  if (!fill) return {};
  if (fill.imagePart) {
    const u = urls(fill.imagePart);
    if (u) return { backgroundImage: `url("${u}")`, backgroundSize: "cover", backgroundPosition: "center" };
  }
  if (fill.gradient) {
    const stops = fill.gradient.stops.map((s) => `${s.color} ${s.pos}%`).join(", ");
    return { background: `linear-gradient(${fill.gradient.angle + 90}deg, ${stops})` };
  }
  return fill.color ? { background: fill.color } : {};
}

const CLIP: Record<string, string> = {
  triangle: "polygon(50% 0, 100% 100%, 0 100%)",
  rtTriangle: "polygon(0 0, 100% 100%, 0 100%)",
  diamond: "polygon(50% 0, 100% 50%, 50% 100%, 0 50%)",
  parallelogram: "polygon(25% 0, 100% 0, 75% 100%, 0 100%)",
  trapezoid: "polygon(25% 0, 75% 0, 100% 100%, 0 100%)",
  pentagon: "polygon(50% 0, 100% 38%, 82% 100%, 18% 100%, 0 38%)",
  hexagon: "polygon(25% 0, 75% 0, 100% 50%, 75% 100%, 25% 100%, 0 50%)",
  octagon: "polygon(30% 0, 70% 0, 100% 30%, 100% 70%, 70% 100%, 30% 100%, 0 70%, 0 30%)",
  rightArrow: "polygon(0 25%, 60% 25%, 60% 0, 100% 50%, 60% 100%, 60% 75%, 0 75%)",
  leftArrow: "polygon(100% 25%, 40% 25%, 40% 0, 0 50%, 40% 100%, 40% 75%, 100% 75%)",
  upArrow: "polygon(25% 100%, 25% 40%, 0 40%, 50% 0, 100% 40%, 75% 40%, 75% 100%)",
  downArrow: "polygon(25% 0, 75% 0, 75% 60%, 100% 60%, 50% 100%, 0 60%, 25% 60%)",
  chevron: "polygon(0 0, 75% 0, 100% 50%, 75% 100%, 0 100%, 25% 50%)",
  homePlate: "polygon(0 0, 80% 0, 100% 50%, 80% 100%, 0 100%)",
  star5: "polygon(50% 0, 61% 35%, 98% 35%, 68% 57%, 79% 91%, 50% 70%, 21% 91%, 32% 57%, 2% 35%, 39% 35%)",
  plus: "polygon(35% 0, 65% 0, 65% 35%, 100% 35%, 100% 65%, 65% 65%, 65% 100%, 35% 100%, 35% 65%, 0 65%, 0 35%, 35% 35%)",
};

const LINE_GEOMS = new Set(["line", "straightConnector1", "bentConnector2", "bentConnector3", "curvedConnector3"]);

function boxStyle(el: SlideElement): CSSProperties {
  const t: string[] = [];
  if (el.rot) t.push(`rotate(${el.rot}deg)`);
  if (el.flipH) t.push("scaleX(-1)");
  if (el.flipV) t.push("scaleY(-1)");
  return { position: "absolute", left: el.x, top: el.y, width: el.w, height: el.h, transform: t.join(" ") || undefined };
}

function effectStyle(effects: ShapeEffects | undefined, clipped: boolean): CSSProperties {
  if (!effects) return {};
  const filters: string[] = [];
  let boxShadow: string | undefined;
  if (effects.shadow) {
    const rad = (effects.shadow.dirDeg * Math.PI) / 180;
    const dx = Math.round(Math.cos(rad) * effects.shadow.distPt * 100) / 100;
    const dy = Math.round(Math.sin(rad) * effects.shadow.distPt * 100) / 100;
    const blur = Math.round(effects.shadow.blurPt * 100) / 100;
    if (clipped) filters.push(`drop-shadow(${dx}pt ${dy}pt ${blur}pt ${effects.shadow.color})`);
    else boxShadow = `${dx}pt ${dy}pt ${blur}pt ${effects.shadow.color}`;
  }
  if (effects.glow) {
    const rad = Math.round(effects.glow.radPt * 100) / 100;
    filters.push(`drop-shadow(0 0 ${rad}pt ${effects.glow.color})`);
  }
  return {
    boxShadow,
    filter: filters.length ? filters.join(" ") : undefined,
  };
}

function SlideItem({ el, urls, onJumpSlide, palette }: { el: SlideElement; urls: Urls; onJumpSlide?: (i: number) => void; palette?: string[] }) {
  switch (el.type) {
    case "shape": {
      if (LINE_GEOMS.has(el.geom)) {
        const stroke = el.line?.color ?? "#000";
        const sw = el.line?.widthPt ?? 1;
        return (
          <svg style={{ ...boxStyle(el), overflow: "visible" }} viewBox={`0 0 ${Math.max(el.w, 0.01)} ${Math.max(el.h, 0.01)}`} preserveAspectRatio="none">
            <line x1={0} y1={0} x2={el.w} y2={el.h} stroke={stroke} strokeWidth={sw} strokeDasharray={el.line?.dash && el.line.dash !== "solid" ? `${sw * 3} ${sw * 2}` : undefined} />
          </svg>
        );
      }
      const radius = el.geom === "ellipse" ? "50%" : el.geom === "roundRect" ? Math.min(el.w, el.h) * ((el.adj ?? 16667) / 100000) : undefined;
      const clip = CLIP[el.geom];
      const style: CSSProperties = {
        ...boxStyle(el),
        ...fillStyle(el.fill, urls),
        ...effectStyle(el.effects, !!clip),
        borderRadius: radius,
        clipPath: clip,
        border: el.line && !clip ? `${el.line.widthPt}pt ${el.line.dash && el.line.dash !== "solid" ? "dashed" : "solid"} ${el.line.color}` : undefined,
        boxSizing: "border-box",
      };
      return <div className={el.effects?.reflection ? "slide-shape-reflection" : undefined} style={style}>{el.text && <Text body={el.text} onJumpSlide={onJumpSlide} />}</div>;
    }
    case "image": {
      const ext = extOf(el.part);
      const url = urls(el.part);
      if (!url) return <div className="slide-ph" style={boxStyle(el)}>{ext === "emf" || ext === "wmf" ? "Vector image (EMF/WMF)" : "Image"}</div>;
      if (el.crop && (el.crop.l || el.crop.t || el.crop.r || el.crop.b)) {
        const fw = 1 - el.crop.l - el.crop.r, fh = 1 - el.crop.t - el.crop.b;
        return (
          <div style={{ ...boxStyle(el), overflow: "hidden" }}>
            <img src={url} alt="" draggable={false} style={{ position: "absolute", width: `${100 / fw}%`, height: `${100 / fh}%`, left: `${(-el.crop.l / fw) * 100}%`, top: `${(-el.crop.t / fh) * 100}%`, maxWidth: "none" }} />
          </div>
        );
      }
      return <img src={url} alt="" draggable={false} style={{ ...boxStyle(el), objectFit: "fill", maxWidth: "none" }} />;
    }
    case "table": {
      return (
        <table className="slide-table" style={{ ...boxStyle(el), height: undefined }}>
          <colgroup>{el.colWidths.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>
          <tbody>
            {el.rows.map((row, ri) => (
              <tr key={ri} style={{ height: row.h }}>
                {row.cells.map((cell, ci) =>
                  cell.merged ? null : (
                    <td
                      key={ci}
                      colSpan={cell.gridSpan > 1 ? cell.gridSpan : undefined}
                      rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                      style={{
                        ...fillStyle(cell.fill, urls),
                        verticalAlign: cell.text.anchor === "middle" ? "middle" : cell.text.anchor === "bottom" ? "bottom" : "top",
                        padding: `${cell.text.insetsPt[1]}px ${cell.text.insetsPt[2]}px ${cell.text.insetsPt[3]}px ${cell.text.insetsPt[0]}px`,
                        borderLeft: borderCss(cell.borders?.l), borderRight: borderCss(cell.borders?.r),
                        borderTop: borderCss(cell.borders?.t), borderBottom: borderCss(cell.borders?.b),
                      }}
                    >
                      {cell.text.paragraphs.map((p, i) => <Para key={i} p={p} onJumpSlide={onJumpSlide} />)}
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      );
    }
    case "chart":
      return <ChartView chart={el.chart} width={el.w} height={el.h} style={boxStyle(el)} palette={palette} />;
    case "placeholder":
      return <div className="slide-ph" style={boxStyle(el)}>{el.label}</div>;
  }
}

function borderCss(l: { color: string; widthPt: number } | undefined): string {
  return l ? `${l.widthPt}px solid ${l.color}` : "1px solid rgba(0,0,0,0.15)";
}

function Text({ body, onJumpSlide }: { body: TextBody; onJumpSlide?: (i: number) => void }) {
  const [l, t, r, b] = body.insetsPt;
  return (
    <div
      className="slide-text"
      style={{
        padding: `${t}px ${r}px ${b}px ${l}px`,
        justifyContent: body.anchor === "middle" ? "center" : body.anchor === "bottom" ? "flex-end" : "flex-start",
        whiteSpace: body.wrap ? "pre-wrap" : "pre",
        writingMode: body.vertical ? "vertical-rl" : undefined,
      }}
    >
      {body.paragraphs.map((p, i) => <Para key={i} p={p} onJumpSlide={onJumpSlide} />)}
    </div>
  );
}

const FONT_FALLBACK = ', "Segoe UI", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif';
const METRIC_FONT_CLONES: Record<string, string> = {
  calibri: '"Carlito"',
  "calibri light": '"Carlito"',
  cambria: '"Caladea"',
  arial: '"Liberation Sans"',
  "times new roman": '"Liberation Serif"',
  "courier new": '"Liberation Mono"',
  consolas: '"Liberation Mono"',
  "ms gothic": '"Noto Sans CJK JP"',
  "yu gothic": '"Noto Sans CJK JP"',
  meiryo: '"Noto Sans CJK JP"',
  simsun: '"Noto Sans CJK SC"',
  simhei: '"Noto Sans CJK SC"',
  "microsoft yahei": '"Noto Sans CJK SC"',
  "malgun gothic": '"Noto Sans CJK KR"',
};

function fontFamilyFor(font: string | undefined): string | undefined {
  if (!font) return undefined;
  const clone = METRIC_FONT_CLONES[font.toLowerCase()];
  return clone ? `"${font}", ${clone}${FONT_FALLBACK}` : `"${font}"${FONT_FALLBACK}`;
}

function Para({ p, onJumpSlide }: { p: Paragraph; onJumpSlide?: (i: number) => void }) {
  const first = p.runs.find((r) => r.text) ?? p.runs[0];
  const size = first?.sizePt ?? p.endSizePt ?? 18;
  return (
    <p
      className="slide-p"
      style={{
        textAlign: p.align,
        marginTop: p.spaceBeforePt,
        marginBottom: p.spaceAfterPt,
        paddingLeft: p.bullet ? Math.max(p.indentPt, size * 0.9) : p.indentPt,
        lineHeight: p.lineSpacing ? p.lineSpacing * 1.2 : 1.2,
        fontSize: size,
        minHeight: p.runs.length ? undefined : size * 1.2,
      }}
    >
      {p.bullet && <span className="slide-bullet" style={{ width: size * 0.9, marginLeft: -size * 0.9, color: first?.color }}>{p.bullet}</span>}
      {p.runs.length === 0 ? "​" : p.runs.map((r, i) =>
        r.isBreak ? <br key={i} /> : (
          r.linkSlide !== undefined && onJumpSlide ? (
            <button
              key={i}
              type="button"
              className="slide-jump-link"
              onClick={(e) => {
                e.stopPropagation();
                onJumpSlide(r.linkSlide!);
              }}
              style={{
                fontSize: r.sizePt,
                fontWeight: r.bold ? 700 : undefined,
                fontStyle: r.italic ? "italic" : undefined,
                color: r.color ?? "var(--accent, #1a73e8)",
                fontFamily: fontFamilyFor(r.font),
                textDecoration: [r.underline !== false ? "underline" : "", r.strike ? "line-through" : ""].join(" ").trim() || "underline",
                verticalAlign: r.baseline ? (r.baseline > 0 ? "super" : "sub") : undefined,
              }}
            >
              {r.text}
            </button>
          ) : safePptxLink(r.link) ? (
            <a
              key={i}
              href={safePptxLink(r.link)}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(e) => e.stopPropagation()}
              style={{
                fontSize: r.sizePt,
                fontWeight: r.bold ? 700 : undefined,
                fontStyle: r.italic ? "italic" : undefined,
                color: r.color ?? "var(--accent, #1a73e8)",
                fontFamily: fontFamilyFor(r.font),
                textDecoration: [r.underline !== false ? "underline" : "", r.strike ? "line-through" : ""].join(" ").trim() || "underline",
                verticalAlign: r.baseline ? (r.baseline > 0 ? "super" : "sub") : undefined,
              }}
            >
              {r.text}
            </a>
          ) : (
            <span
              key={i}
              style={{
                fontSize: r.sizePt,
                fontWeight: r.bold ? 700 : undefined,
                fontStyle: r.italic ? "italic" : undefined,
                color: r.color ?? (r.linkSlide !== undefined ? "var(--accent, #1a73e8)" : undefined),
                fontFamily: fontFamilyFor(r.font),
                textDecoration: [r.underline || r.linkSlide !== undefined ? "underline" : "", r.strike ? "line-through" : ""].join(" ").trim() || undefined,
                verticalAlign: r.baseline ? (r.baseline > 0 ? "super" : "sub") : undefined,
              }}
            >
              {r.text}
            </span>
          )
        ),
      )}
    </p>
  );
}
