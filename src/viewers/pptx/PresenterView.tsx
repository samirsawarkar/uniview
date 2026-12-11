import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Presentation, Slide } from "../../core/pptx";
import { findNextSlide } from "../pptx-navigation";

export type PresenterMode = "present" | "presenter";
export type BlankScreen = "black" | "white" | null;

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function FittedPane({
  pres,
  renderSlide,
  slide,
}: {
  pres: Presentation;
  renderSlide: (slide: Slide, width: number) => ReactNode;
  slide: Slide;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 640, h: 420 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setBox({ w: el.clientWidth, h: el.clientHeight });
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const width = Math.max(120, Math.min(box.w, (box.h * pres.widthPt) / pres.heightPt));
  return (
    <div ref={ref} className="presenter-pv-fit">
      {renderSlide(slide, width)}
    </div>
  );
}

export function PresenterView({
  mode,
  pres,
  slides,
  activeIndex,
  blankScreen,
  jumpDigits,
  onPrev,
  onNext,
  onToggleMode,
  onToggleBlank,
  onExit,
  renderSlide,
  renderFitSlide,
}: {
  mode: PresenterMode;
  pres: Presentation;
  slides: Slide[];
  activeIndex: number;
  blankScreen: BlankScreen;
  jumpDigits: string;
  onPrev: () => void;
  onNext: () => void;
  onToggleMode: () => void;
  onToggleBlank: (kind: "black" | "white") => void;
  onExit: () => void;
  renderSlide: (slide: Slide, width: number) => ReactNode;
  renderFitSlide: (slide: Slide) => ReactNode;
}) {
  const swipeStartX = useRef(0);
  const swipeStartY = useRef(0);
  const swiped = useRef(false);
  const startMsRef = useRef(0);
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    startMsRef.current = performance.now();
    setElapsedMs(0);
    const id = window.setInterval(() => {
      setElapsedMs(performance.now() - startMsRef.current);
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  const resetTimer = () => {
    startMsRef.current = performance.now();
    setElapsedMs(0);
  };

  const s = activeIndex >= 0 ? slides[activeIndex] : undefined;
  const allHidden = slides.length === 0 || slides.every((sl) => sl.hidden);

  if (!s || allHidden) {
    return (
      <div className="presenter" onClick={onExit} data-escape-layer>
        <div className="presenter-empty">
          <p>All slides in this presentation are hidden.</p>
          <button type="button" onClick={onExit}>
            Exit (Esc)
          </button>
        </div>
        <div className="presenter-bar" onClick={(e) => e.stopPropagation()}>
          <span>0 / {slides.length}</span>
          <button type="button" onClick={onExit}>
            Exit (Esc)
          </button>
        </div>
      </div>
    );
  }

  if (mode === "presenter") {
    const nextIdx = findNextSlide(slides, activeIndex);
    const nextSlideObj = nextIdx !== activeIndex ? slides[nextIdx] : undefined;

    return (
      <div className="presenter presenter-view" data-testid="presenter-view" data-escape-layer>
        <div className="presenter-pv-top">
          <span className="presenter-pv-count">
            Slide {activeIndex + 1} of {slides.length}
          </span>
          <span className="presenter-pv-timer" data-testid="presenter-timer" aria-label="Elapsed time">
            {formatElapsed(elapsedMs)}
          </span>
          <button type="button" onClick={resetTimer} title="Reset timer">
            Reset timer
          </button>
          <div className="spacer" />
          <button
            type="button"
            className={blankScreen === "black" ? "active" : ""}
            onClick={() => onToggleBlank("black")}
            title="Black screen (B)"
          >
            Black (B)
          </button>
          <button
            type="button"
            className={blankScreen === "white" ? "active" : ""}
            onClick={() => onToggleBlank("white")}
            title="White screen (W)"
          >
            White (W)
          </button>
          <button type="button" onClick={onToggleMode} title="Full slide show (F5)">
            Slide show
          </button>
          <button type="button" onClick={onExit}>
            Exit (Esc)
          </button>
        </div>

        <div className="presenter-pv-grid">
          <section className="presenter-pv-current" aria-label="Current slide">
            <div className="presenter-pv-label">
              Current slide ({activeIndex + 1} of {slides.length})
              {blankScreen ? (
                <span className="presenter-blank-badge" data-testid="presenter-blank" data-blank={blankScreen}>
                  {blankScreen === "black" ? "Screen blacked out (B)" : "Screen whited out (W)"}
                </span>
              ) : null}
            </div>
            <div className={`presenter-pv-stage ${blankScreen ? `is-blank-${blankScreen}` : ""}`}>
              <FittedPane pres={pres} slide={s} renderSlide={renderSlide} />
            </div>
          </section>

          <aside className="presenter-pv-side">
            <section className="presenter-pv-next" data-testid="presenter-next-slide" aria-label="Next slide">
              <div className="presenter-pv-label">
                {nextSlideObj ? `Next slide (${nextIdx + 1} of ${slides.length})` : "Next slide"}
              </div>
              <div className="presenter-pv-next-frame">
                {nextSlideObj ? (
                  renderSlide(nextSlideObj, 260)
                ) : (
                  <div className="presenter-pv-end">End of presentation</div>
                )}
              </div>
            </section>

            <section className="presenter-pv-notes" data-testid="presenter-notes" aria-label="Speaker notes">
              <div className="presenter-pv-label">Speaker notes</div>
              <div className="presenter-pv-notes-body">
                {s.notes ? s.notes : <span className="presenter-pv-muted">No speaker notes for this slide.</span>}
              </div>
            </section>
          </aside>
        </div>

        <div className="presenter-pv-controls">
          <button type="button" onClick={onPrev} aria-label="Previous slide">
            ‹ Previous
          </button>
          <span>
            Slide {activeIndex + 1} of {slides.length}
          </span>
          <button type="button" onClick={onNext} aria-label="Next slide">
            Next ›
          </button>
          {jumpDigits ? (
            <span className="presenter-jump-hud" role="status">
              Go to slide: {jumpDigits}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      className="presenter"
      data-escape-layer
      onClick={() => {
        if (swiped.current) {
          swiped.current = false;
          return;
        }
        onNext();
      }}
      onTouchStart={(e) => {
        if (e.touches.length === 1) {
          swipeStartX.current = e.touches[0]!.clientX;
          swipeStartY.current = e.touches[0]!.clientY;
          swiped.current = false;
        }
      }}
      onTouchEnd={(e) => {
        if (e.changedTouches.length === 1) {
          const touch = e.changedTouches[0]!;
          const dx = touch.clientX - swipeStartX.current;
          const dy = touch.clientY - swipeStartY.current;
          if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) {
            swiped.current = true;
            if (dx < 0) onNext();
            else onPrev();
          }
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onPrev();
      }}
    >
      {renderFitSlide(s)}
      {blankScreen ? (
        <div
          className={`presenter-blank presenter-blank-${blankScreen}`}
          data-testid="presenter-blank"
          data-blank={blankScreen}
        />
      ) : null}
      {jumpDigits ? (
        <div className="presenter-jump-hud floating" role="status">
          Go to slide: {jumpDigits}
        </div>
      ) : null}
      <div className="presenter-bar" onClick={(e) => e.stopPropagation()}>
        <button type="button" onClick={onPrev} aria-label="Previous slide">
          ‹
        </button>
        <span>
          {activeIndex + 1} / {slides.length}
        </span>
        <button type="button" onClick={onNext} aria-label="Next slide">
          ›
        </button>
        <button type="button" onClick={onToggleMode} title="Presenter view (Alt+F5)">
          Presenter view
        </button>
        <button type="button" onClick={onExit}>
          Exit (Esc)
        </button>
      </div>
    </div>
  );
}
