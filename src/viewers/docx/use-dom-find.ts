import { useCallback, useRef, useState, type RefObject } from "react";
import { highlightRanges, type FindOptions } from "../find/text-search";
import { useFindShortcut } from "../find/useFindShortcut";

export interface DomFind {
  open: boolean;
  total: number;
  index: number;
  openBar(): void;
  close(): void;
  onQuery(query: string, opts: FindOptions): void;
  next(): void;
  prev(): void;
  /** Drop highlights after the DOM was replaced, keeping the query for refresh(). */
  clear(): void;
  /** Re-run the last query on freshly rendered content. */
  refresh(): void;
}

/** Find over a rendered DOM subtree, wired to the shared FindBar and Ctrl+F / F3. */
export function useDomFind(root: RefObject<HTMLElement | null>, active: boolean): DomFind {
  const [open, setOpen] = useState(false);
  const [total, setTotal] = useState(0);
  const [index, setIndex] = useState(0);
  const result = useRef<ReturnType<typeof highlightRanges> | null>(null);
  const current = useRef(0);
  const last = useRef<{ query: string; opts: FindOptions } | null>(null);

  const wipe = useCallback(() => {
    result.current?.clear();
    result.current = null;
    current.current = 0;
    setTotal(0);
    setIndex(0);
  }, []);

  const apply = useCallback(
    (query: string, opts: FindOptions) => {
      wipe();
      const el = root.current;
      if (!el || !query) {
        last.current = null;
        return;
      }
      const found = highlightRanges(el, query, opts);
      result.current = found;
      last.current = { query, opts };
      setTotal(found.marks.length);
    },
    [root, wipe],
  );

  const step = useCallback((direction: 1 | -1) => {
    const found = result.current;
    if (!found || found.marks.length === 0) return;
    const from = current.current;
    const to = (from + direction + found.marks.length) % found.marks.length;
    // A match can span inline elements; move the current highlight across all of its segments.
    for (const mark of found.hitMarks[from] ?? []) mark.classList.remove("uv-find-current");
    const group = found.hitMarks[to] ?? [];
    for (const mark of group) mark.classList.add("uv-find-current");
    group[0]?.scrollIntoView({ block: "center" });
    current.current = to;
    setIndex(to);
  }, []);

  const openBar = useCallback(() => setOpen(true), []);
  const close = useCallback(() => {
    wipe();
    last.current = null;
    setOpen(false);
  }, [wipe]);
  const onQuery = useCallback((query: string, opts: FindOptions) => apply(query, opts), [apply]);
  const next = useCallback(() => step(1), [step]);
  const prev = useCallback(() => step(-1), [step]);
  const refresh = useCallback(() => {
    const previous = last.current;
    if (previous) apply(previous.query, previous.opts);
  }, [apply]);

  useFindShortcut(active, openBar, next, prev);

  return { open, total, index, openBar, close, onQuery, next, prev, clear: wipe, refresh };
}
