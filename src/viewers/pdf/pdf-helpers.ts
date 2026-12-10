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

export function getPdfStorageKey(name: string, size: number): string {
  return `${STORAGE_PREFIX}${name}|${size}`;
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

export interface CachedTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

export async function searchPdfDocument(
  doc: PDFDocumentProxy,
  query: string,
  opts: { caseSensitive: boolean; wholeWord: boolean },
  cache: Map<number, CachedTextItem[]>,
  signal?: AbortSignal,
): Promise<{ hits: PdfSearchHit[]; isScanned: boolean }> {
  const q = query.trim();
  if (!q) return { hits: [], isScanned: false };

  const hits: PdfSearchHit[] = [];
  let totalItems = 0;

  for (let n = 1; n <= doc.numPages; n++) {
    if (signal?.aborted) break;
    let items = cache.get(n);
    if (!items) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      items = content.items
        .filter((it): it is typeof it & { str: string; transform: number[]; width: number; height: number } => "str" in it)
        .map((it) => ({
          str: it.str,
          transform: it.transform,
          width: it.width || 0,
          height: it.height || Math.hypot(it.transform[2], it.transform[3]) || 12,
        }));
      cache.set(n, items);
    }
    totalItems += items.length;

    const fullText = items.map((it) => it.str).join(" ");
    const matches = findAll(fullText, q, opts);
    if (matches.length === 0) continue;

    // Map character offsets back to text items
    const itemBounds: { start: number; end: number; item: CachedTextItem }[] = [];
    let cursor = 0;
    for (const item of items) {
      const start = cursor;
      const end = start + item.str.length;
      itemBounds.push({ start, end, item });
      cursor = end + 1; // +1 for the space joiner
    }

    for (const m of matches) {
      for (const b of itemBounds) {
        if (b.end <= m.start || b.start >= m.end) continue;
        const { item } = b;
        const itemLen = Math.max(1, item.str.length);
        const charStart = Math.max(0, m.start - b.start);
        const charEnd = Math.min(itemLen, m.end - b.start);
        const fracStart = charStart / itemLen;
        const fracWidth = (charEnd - charStart) / itemLen;
        hits.push({
          page: n,
          left: (item.transform[4] ?? 0) + item.width * fracStart,
          top: item.transform[5] ?? 0,
          width: Math.max(4, item.width * fracWidth),
          height: item.height || 12,
        });
      }
    }
  }

  return { hits, isScanned: doc.numPages > 0 && totalItems === 0 };
}
