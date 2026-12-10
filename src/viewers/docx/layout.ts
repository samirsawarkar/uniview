/** Pure helpers for the Word viewer's outline, page counter and text statistics. */

export interface OutlineItem {
  level: number;
  text: string;
  el: HTMLElement;
}

export interface Bounds {
  top: number;
  bottom: number;
}

export interface TextStats {
  words: number;
  chars: number;
}

type ParagraphStyle = {
  id?: string;
  name?: string;
  paragraphProps?: { outlineLevel?: number };
};

/** docx-preview's class name for a paragraph style: lower-case, dots and spaces to dashes, & to "and". */
export function styleClassName(styleId: string): string {
  return styleId.replace(/[ .]+/g, "-").replace(/[&]+/g, "and").toLowerCase();
}

function levelFromName(name: string | undefined): number | null {
  const match = /^heading[-\s]?([1-6])$/i.exec(name ?? "");
  return match ? Number(match[1]) : null;
}

/** Heading level 1–6 for a rendered paragraph, from its docx-preview style class or the parsed styles. */
export function headingLevelOf(el: Element, styleLevels?: Map<string, number>): number | null {
  if (/^H[1-6]$/.test(el.tagName)) return Number(el.tagName[1]);
  for (const cls of el.classList) {
    if (!cls.startsWith("docx_")) continue;
    const name = cls.slice(5);
    const known = styleLevels?.get(name);
    if (known) return known;
    const match = /^heading[-\s]?([1-6])$/i.exec(name);
    if (match) return Number(match[1]);
  }
  return null;
}

/**
 * Heading levels declared by the document's styles (outline level first, then an English heading name).
 * Keys are docx-preview class suffixes.
 */
export function headingLevelsFromDoc(doc: unknown): Map<string, number> {
  const levels = new Map<string, number>();
  const styles = (doc as { stylesPart?: { styles?: ParagraphStyle[] } } | null)?.stylesPart?.styles;
  if (!Array.isArray(styles)) return levels;
  for (const style of styles) {
    if (!style?.id) continue;
    const outline = style.paragraphProps?.outlineLevel;
    const level =
      typeof outline === "number" && outline >= 0 && outline < 6
        ? outline + 1
        : (levelFromName(style.name) ?? levelFromName(style.id));
    if (level) levels.set(styleClassName(style.id), level);
  }
  return levels;
}

/** Headings in document order, with ids the navigation pane can anchor to. */
export function collectOutline(root: HTMLElement, styleLevels?: Map<string, number>): OutlineItem[] {
  const items: OutlineItem[] = [];
  for (const el of root.querySelectorAll<HTMLElement>("p, h1, h2, h3, h4, h5, h6")) {
    const level = headingLevelOf(el, styleLevels);
    if (!level) continue;
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    el.id = `docx-h-${items.length}`;
    el.dataset.docxHeading = String(level);
    items.push({ level, text, el });
  }
  return items;
}

/** Index of the page that covers the most of the viewport. */
export function visiblePage(bounds: Bounds[], viewport: Bounds): number {
  let best = 0;
  let bestHeight = -1;
  bounds.forEach((b, index) => {
    const height = Math.min(b.bottom, viewport.bottom) - Math.max(b.top, viewport.top);
    if (height > bestHeight) {
      bestHeight = height;
      best = index;
    }
  });
  return best;
}

/** Index of the last heading whose top edge has passed the top of the viewport. */
export function activeHeadingIndex(bounds: Bounds[], viewportTop: number): number {
  return lastIndexAtMost(
    bounds.map((b) => b.top),
    viewportTop + 8,
  );
}

/**
 * Bounds of `elements` relative to a scroller's content origin, measured in one pass.
 * Call only when layout changed (render, resize, zoom); scrolling must reuse the result.
 */
export function measureBounds(elements: Iterable<Element>, originTop: number): Bounds[] {
  return Array.from(elements, (el) => {
    const rect = el.getBoundingClientRect();
    return { top: rect.top - originTop, bottom: rect.bottom - originTop };
  });
}

/** Index of the last value at or above `target` (0 when none). Input must be ascending. */
export function lastIndexAtMost(values: readonly number[], target: number): number {
  let low = 0;
  let high = values.length - 1;
  let found = 0;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (values[mid]! <= target) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

export function countWords(text: string): TextStats {
  const trimmed = text.trim();
  return { words: trimmed ? trimmed.split(/\s+/).length : 0, chars: text.length };
}
