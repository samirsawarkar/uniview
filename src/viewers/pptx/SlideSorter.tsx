import type { ReactNode } from "react";
import type { Slide } from "../../core/pptx";

export function SlideSorter({
  slides,
  current,
  onSelect,
  renderThumb,
}: {
  slides: Slide[];
  current: number;
  onSelect: (index: number) => void;
  renderThumb: (slide: Slide, width: number) => ReactNode;
}) {
  return (
    <div className="scroll slide-sorter" data-testid="slide-sorter" role="grid" aria-label="Slide sorter">
      {slides.map((s, i) => (
        <button
          key={i}
          type="button"
          data-testid="sorter-tile"
          className={`sorter-tile ${i === current ? "active" : ""} ${s.hidden ? "hidden-slide" : ""}`}
          onClick={() => onSelect(i)}
          aria-label={`Slide ${i + 1}${s.hidden ? " (hidden)" : ""}`}
        >
          <div className="sorter-thumb">
            {renderThumb(s, 220)}
            {s.hidden ? <span className="sorter-hidden">Hidden</span> : null}
          </div>
          <span className="sorter-num">{i + 1}</span>
        </button>
      ))}
    </div>
  );
}
