import { useEffect, useRef, useState } from "react";
import { isAbort } from "../../core/errors";
import type { FileSource } from "../../core/types";

/** Bytes fetched per page; the smallest unit the viewer reads and caches. */
export const HEX_PAGE = 64 * 1024;
/** Pages kept around, so scrolling back is instant without holding a whole file. */
const CACHE_PAGES = 40;

/**
 * The bytes for the pages the window needs, plus `null` for a page that could not be read.
 * Reading is async and cancels when the window moves on, so a slow read never blocks scrolling.
 */
export function useHexPages(source: FileSource, firstPage: number, lastPage: number): Map<number, Uint8Array | null> {
  const cache = useRef(new Map<number, Uint8Array | null>());
  const [, setTick] = useState(0);

  useEffect(() => {
    cache.current = new Map();
    setTick((tick) => tick + 1);
  }, [source]);

  useEffect(() => {
    const wanted: number[] = [];
    for (let page = firstPage; page <= lastPage; page++) if (!cache.current.has(page)) wanted.push(page);
    if (wanted.length === 0) return;
    const ctrl = new AbortController();
    const pages = cache.current;
    void (async () => {
      let loaded = false;
      for (const page of wanted) {
        if (ctrl.signal.aborted) return;
        const start = page * HEX_PAGE;
        const end = Math.min(start + HEX_PAGE, source.size);
        try {
          const buffer = await source.readRange(start, end, ctrl.signal);
          pages.set(page, new Uint8Array(buffer));
        } catch (error) {
          if (isAbort(error) || ctrl.signal.aborted) return;
          pages.set(page, null);
        }
        loaded = true;
      }
      if (loaded && !ctrl.signal.aborted) setTick((tick) => tick + 1);
      // ponytail: oldest-first eviction; a hex window touches two or three pages, so 40 is plenty.
      for (const page of [...pages.keys()].slice(0, Math.max(0, pages.size - CACHE_PAGES))) {
        if (page < firstPage || page > lastPage) pages.delete(page);
      }
    })();
    return () => ctrl.abort();
  }, [source, firstPage, lastPage]);

  return cache.current;
}
