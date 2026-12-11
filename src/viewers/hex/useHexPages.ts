import { useEffect, useRef, useState } from "react";
import { isAbort } from "../../core/errors";
import type { FileSource } from "../../core/types";

/** Bytes fetched per page; the smallest unit the viewer reads and caches. */
export const HEX_PAGE = 64 * 1024;
/** Pages kept around, so scrolling back is instant without holding a whole file. */
const CACHE_PAGES = 64;

/**
 * Drop least recently added pages outside the current window until the cache fits.
 * Map insertion order is the LRU order; pages outside the window were fetched longest ago.
 */
function evict(pages: Map<number, Uint8Array | null>, firstPage: number, lastPage: number): void {
  for (const page of [...pages.keys()]) {
    if (pages.size <= CACHE_PAGES) break;
    if (page < firstPage || page > lastPage) pages.delete(page);
  }
}

/**
 * The bytes for the pages the window needs, plus `null` for a page that could not be read.
 * Visible pages are read first and each one renders as it arrives; once 64 pages are cached,
 * the oldest pages outside the window are dropped so a big file never stays in memory.
 */
export function useHexPages(
  source: FileSource,
  firstPage: number,
  lastPage: number,
  visibleFirstPage: number,
  visibleLastPage: number,
): Map<number, Uint8Array | null> {
  const cache = useRef(new Map<number, Uint8Array | null>());
  const [, setTick] = useState(0);

  useEffect(() => {
    cache.current = new Map();
    setTick((tick) => tick + 1);
  }, [source]);

  useEffect(() => {
    const wanted: number[] = [];
    const want = (page: number) => {
      if (page < firstPage || page > lastPage || cache.current.has(page) || wanted.includes(page)) return;
      wanted.push(page);
    };
    for (let page = visibleFirstPage; page <= visibleLastPage; page++) want(page);
    for (let page = firstPage; page <= lastPage; page++) want(page);
    if (wanted.length === 0) {
      evict(cache.current, firstPage, lastPage);
      return;
    }
    const ctrl = new AbortController();
    const pages = cache.current;
    void (async () => {
      for (const page of wanted) {
        if (ctrl.signal.aborted) break;
        const start = page * HEX_PAGE;
        const end = Math.min(start + HEX_PAGE, source.size);
        try {
          const buffer = await source.readRange(start, end, ctrl.signal);
          if (ctrl.signal.aborted) break;
          pages.set(page, new Uint8Array(buffer));
        } catch (error) {
          if (isAbort(error) || ctrl.signal.aborted) break;
          pages.set(page, null);
        }
        evict(pages, firstPage, lastPage);
        setTick((tick) => tick + 1);
      }
      // A fast scroll cancels this effect mid-loop; eviction must still run or the cache keeps growing.
      evict(pages, firstPage, lastPage);
    })();
    return () => ctrl.abort();
  }, [source, firstPage, lastPage, visibleFirstPage, visibleLastPage]);

  return cache.current;
}
