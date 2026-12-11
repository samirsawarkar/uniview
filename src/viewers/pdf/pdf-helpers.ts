import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { findAll } from "../find/text-search";

export type ZoomMode = "fit-width" | "fit-page" | "actual" | number;

export interface PdfSearchHit {
  page: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PdfOutlineNode {
  title: string;
  page: number | null;
  items: PdfOutlineNode[];
}

export interface PdfSavedState {
  page: number;
  zoom: ZoomMode;
}

const STORAGE_PREFIX = "uniview:pdf:";

/**
 * Per-file key for saved page/zoom. Desktop files use their path. Other sources use the
 * document's own fingerprint from pdf.js (trailer /ID, or a hash of the file head), so two
 * different files with the same name and size never share state.
 */
export function getPdfStorageKey(source: { path?: string; name: string; size: number }, fingerprint?: string | null): string {
  if (source.path) return `${STORAGE_PREFIX}path:${source.path}`;
  return `${STORAGE_PREFIX}${source.name}|${source.size}|${fingerprint ?? "nofp"}`;
}

export function loadPdfState(key: string): PdfSavedState | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PdfSavedState>;
    if (typeof parsed.page !== "number" || parsed.page < 1) return null;
    return { page: parsed.page, zoom: parsed.zoom ?? "fit-width" };
  } catch {
    return null;
  }
}

export function savePdfState(key: string, state: PdfSavedState): void {
  try {
    localStorage.setItem(key, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export async function resolveDestinationPage(
  doc: PDFDocumentProxy,
  dest: string | unknown[] | null | undefined,
): Promise<number | null> {
  if (!dest) return null;
  try {
    const resolved = typeof dest === "string" ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(resolved) || resolved.length === 0) return null;
    const ref = resolved[0];
    if (typeof ref === "number") return ref + 1;
    if (ref && typeof ref === "object") {
      const idx = await doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
      return idx + 1;
    }
    return null;
  } catch {
    return null;
  }
}

export async function buildOutlineTree(
  doc: PDFDocumentProxy,
  items: Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>,
): Promise<PdfOutlineNode[]> {
  if (!items || items.length === 0) return [];
  return Promise.all(
    items.map(async (item) => ({
      title: item.title || "(Untitled)",
      page: await resolveDestinationPage(doc, item.dest),
      items: item.items?.length ? await buildOutlineTree(doc, item.items) : [],
    })),
  );
}

export function projectRect(
  viewportTransform: number[],
  rect: number[],
): { left: number; top: number; width: number; height: number } {
  const [x1, y1, x2, y2] = rect;
  const p1 = pdfjs.Util.transform(viewportTransform, [1, 0, 0, 1, x1, y1]);
  const p2 = pdfjs.Util.transform(viewportTransform, [1, 0, 0, 1, x2, y2]);
  const left = Math.min(p1[4], p2[4]);
  const top = Math.min(p1[5], p2[5]);
  const width = Math.abs(p2[4] - p1[4]);
  const height = Math.abs(p2[5] - p1[5]);
  return { left, top, width, height };
}

export const MAX_SEARCH_HITS = 10_000;
export const MAX_TEXT_CACHE_PAGES = 50;

export interface CachedTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
}

export function cacheGet(cache: Map<number, CachedTextItem[]>, page: number): CachedTextItem[] | undefined {
  const val = cache.get(page);
  if (val !== undefined) {
    cache.delete(page);
    cache.set(page, val);
  }
  return val;
}

export function cacheSet(
  cache: Map<number, CachedTextItem[]>,
  page: number,
  items: CachedTextItem[],
  maxPages = MAX_TEXT_CACHE_PAGES,
): void {
  if (cache.has(page)) cache.delete(page);
  else if (cache.size >= maxPages) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(page, items);
}

function yieldToIdle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(() => resolve(), { timeout: 50 });
    } else {
      setTimeout(resolve, 0);
    }
  });
}

const SEARCH_SLICE_ITEMS = 2000;
const SEARCH_SLICE_MS = 8;

async function buildPageSearchTextAsync(
  items: CachedTextItem[],
  signal?: AbortSignal,
): Promise<{ fullText: string; bounds: { start: number; end: number; item: CachedTextItem }[] } | null> {
  const parts: string[] = [];
  const bounds: { start: number; end: number; item: CachedTextItem }[] = [];
  let cursor = 0;
  let sliceStart = performance.now();
  let sliceCount = 0;

  for (let i = 0; i < items.length; i++) {
    if (signal?.aborted) return null;
    const item = items[i]!;
    if (i > 0) {
      const prev = items[i - 1]!;
      const prevEndsWs = /\s$/.test(prev.str);
      const currStartsWs = /^\s/.test(item.str);
      if (!prevEndsWs && !currStartsWs && prev.str.length > 0 && item.str.length > 0) {
        const prevX = prev.transform[4] ?? 0;
        const prevY = prev.transform[5] ?? 0;
        const currX = item.transform[4] ?? 0;
        const currY = item.transform[5] ?? 0;
        const h = prev.height || 12;
        const lineChanged = Math.abs(currY - prevY) > h * 0.5;
        const hasGap = currX - (prevX + prev.width) > Math.max(2, h * 0.2);
        if (prev.hasEOL || lineChanged || hasGap) {
          parts.push(" ");
          cursor += 1;
        }
      }
    }
    const start = cursor;
    const end = start + item.str.length;
    parts.push(item.str);
    bounds.push({ start, end, item });
    cursor = end;

    sliceCount++;
    if (i + 1 < items.length && (sliceCount >= SEARCH_SLICE_ITEMS || performance.now() - sliceStart >= SEARCH_SLICE_MS)) {
      await yieldToIdle();
      if (signal?.aborted) return null;
      sliceStart = performance.now();
      sliceCount = 0;
    }
  }

  return { fullText: parts.join(""), bounds };
}

export async function searchPdfDocument(
  doc: PDFDocumentProxy,
  query: string,
  opts: { caseSensitive: boolean; wholeWord: boolean },
  cache: Map<number, CachedTextItem[]>,
  signal?: AbortSignal,
  onProgress?: (done: number, total: number) => void,
): Promise<{ hits: PdfSearchHit[]; isScanned: boolean; capped: boolean }> {
  const q = query.trim();
  if (!q) return { hits: [], isScanned: false, capped: false };

  const hits: PdfSearchHit[] = [];
  let totalItems = 0;
  let capped = false;

  for (let n = 1; n <= doc.numPages; n++) {
    if (signal?.aborted) break;
    let items = cacheGet(cache, n);
    if (!items) {
      const page = await doc.getPage(n);
      if (signal?.aborted) break;
      const content = await page.getTextContent();
      items = [];
      for (const it of content.items) {
        if (!("str" in it)) continue;
        items.push({
          str: it.str,
          transform: it.transform,
          width: it.width || 0,
          height: it.height || Math.hypot(it.transform[2], it.transform[3]) || 12,
          hasEOL: Boolean(it.hasEOL),
        });
      }
      cacheSet(cache, n, items);
    }
    totalItems += items.length;

    const built = await buildPageSearchTextAsync(items, signal);
    if (!built) break;
    const { fullText, bounds } = built;

    // Incremental windowed matching (~256 KB) with overlap to catch seam hits, yielding between windows.
    const WINDOW_SIZE = 256 * 1024;
    const overlap = Math.max(0, q.length - 1);
    const step = Math.max(1, WINDOW_SIZE - overlap);
    let itemIdx = 0;
    let lastMatchEnd = -1;

    for (let offset = 0; offset < fullText.length; offset += step) {
      if (signal?.aborted) break;
      const winEnd = Math.min(fullText.length, offset + WINDOW_SIZE);
      // One character of context on each side so whole-word checks see the real neighbours;
      // a hit that uses a context character belongs to the neighbouring window (they overlap).
      const ctxStart = Math.max(0, offset - 1);
      const ctxEnd = Math.min(fullText.length, winEnd + 1);
      const winMatches = findAll(fullText.slice(ctxStart, ctxEnd), q, opts);

      for (const wm of winMatches) {
        const mStart = ctxStart + wm.start;
        const mEnd = ctxStart + wm.end;
        if (mStart < offset || mEnd > winEnd) continue;
        if (mStart < lastMatchEnd) continue;
        lastMatchEnd = mEnd;
        if (hits.length >= MAX_SEARCH_HITS) {
          capped = true;
          break;
        }
        while (itemIdx < bounds.length && bounds[itemIdx]!.end <= mStart) {
          itemIdx++;
        }
        let scan = itemIdx;
        let minLeft = Infinity;
        let minTop = Infinity;
        let maxRight = -Infinity;
        let maxHeight = 0;
        let matchedAny = false;

        while (scan < bounds.length && bounds[scan]!.start < mEnd) {
          const b = bounds[scan]!;
          const { item } = b;
          const itemLen = Math.max(1, item.str.length);
          const charStart = Math.max(0, mStart - b.start);
          const charEnd = Math.min(itemLen, mEnd - b.start);
          const fracStart = charStart / itemLen;
          const fracWidth = (charEnd - charStart) / itemLen;
          const left = (item.transform[4] ?? 0) + item.width * fracStart;
          const right = left + Math.max(4, item.width * fracWidth);
          const top = item.transform[5] ?? 0;
          minLeft = Math.min(minLeft, left);
          minTop = Math.min(minTop, top);
          maxRight = Math.max(maxRight, right);
          maxHeight = Math.max(maxHeight, item.height || 12);
          matchedAny = true;
          scan++;
        }
        if (matchedAny) {
          hits.push({ page: n, left: minLeft, top: minTop, width: maxRight - minLeft, height: maxHeight });
          if (hits.length >= MAX_SEARCH_HITS) {
            capped = true;
            break;
          }
        }
      }
      if (winEnd >= fullText.length || capped) break;
      await new Promise<void>((r) => setTimeout(r, 0));
    }

    onProgress?.(n, doc.numPages);
    if (capped) break;
    if (n < doc.numPages) await yieldToIdle();
  }

  return { hits, isScanned: doc.numPages > 0 && totalItems === 0, capped };
}
