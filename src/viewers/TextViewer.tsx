import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { formatBytes } from "../core/errors";
import { Loading, Spacer, Toolbar, useReady } from "./common";
import { FindBar } from "./find/FindBar";
import { useFindShortcut } from "./find/useFindShortcut";
import { highlight } from "./highlight";
import { ZoomWrapper } from "./ZoomWrapper";
import type { ViewerProps } from "./types";
import { encodingLabel, TEXT_ENCODINGS, type LineEnding } from "./text/lines";
import { TextSession } from "./text/text-session";
import type { FindHit, LineText } from "./text/text-engine";
import { MAX_LINE_CHARS, MAX_SCROLL_PX, ROW_HEIGHT, VirtualText } from "./text/VirtualText";
import "./text/text.css";

export { TEXT_CHUNK } from "./text/text-engine";

const OVERSCAN = 40;
const NO_HITS: FindHit[] = [];
const WRAP_BYTES_PER_ROW = 120;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export default function TextViewer({ source, detection, onReady, onFallback, active = true }: ViewerProps) {
  const total = source.size;
  const language = detection.language;

  const [indexing, setIndexing] = useState(true);
  const [bytesIndexed, setBytesIndexed] = useState(0);
  const [lineCount, setLineCount] = useState(0);
  const [encoding, setEncoding] = useState("utf-8");
  const [chosen, setChosen] = useState<string | null>(null);
  const [guessed, setGuessed] = useState(false);
  const [eol, setEol] = useState<LineEnding | null>(null);
  const [binary, setBinary] = useState(false);
  const [capped, setCapped] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [lines, setLines] = useState<Map<number, LineText>>(() => new Map());
  const [segments, setSegments] = useState<Map<number, LineText>>(() => new Map());
  const [segmentStarts, setSegmentStarts] = useState<Map<number, number>>(() => new Map());
  const [sessionKey, setSessionKey] = useState(0);
  const [wrap, setWrap] = useState(() => total <= 1024 * 1024 && !language);
  const [numbers, setNumbers] = useState(true);
  const [scrollTop, setScrollTop] = useState(0);
  const [topLine, setTopLine] = useState(1);
  const [viewport, setViewport] = useState(600);
  const [gotoOpen, setGotoOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findHits, setFindHits] = useState<FindHit[]>(NO_HITS);
  const [findIndex, setFindIndex] = useState(0);
  const [findBusy, setFindBusy] = useState(false);
  const [findLimited, setFindLimited] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const gotoRef = useRef<HTMLInputElement>(null);
  const sessionRef = useRef<TextSession | null>(null);
  const zoomRef = useRef(1);
  const generationRef = useRef(0);
  const rafRef = useRef(0);
  const lineCountRef = useRef(0);
  const segmentStartRef = useRef(segmentStarts);

  lineCountRef.current = lineCount;
  segmentStartRef.current = segmentStarts;

  const zoom = zoomRef.current;
  const wrapRows = wrap
    ? lineCount * Math.max(1, Math.ceil((total >= 0 && lineCount > 0 ? total / lineCount : 1) / WRAP_BYTES_PER_ROW))
    : lineCount;
  const outerHeight = wrapRows * ROW_HEIGHT * zoom;
  const scaled = outerHeight > MAX_SCROLL_PX;
  const bodyHeight = scaled ? MAX_SCROLL_PX / Math.max(zoom, 0.01) : wrapRows * ROW_HEIGHT;
  const viewportRows = Math.max(10, Math.ceil(viewport / ROW_HEIGHT));
  const contentHeight = scaled ? MAX_SCROLL_PX : outerHeight;
  const maxScroll = Math.max(0, contentHeight - viewport);
  const lastTopLine = Math.max(0, Math.max(1, lineCount) - viewportRows);

  useEffect(() => {
    const gen = ++generationRef.current;
    setIndexing(true);
    setBytesIndexed(0);
    setLineCount(0);
    setLines(new Map());
    setSegments(new Map());
    setSegmentStarts(new Map());
    setBinary(false);
    setGuessed(false);
    setEol(null);
    setCapped(false);
    setError(null);
    setFindHits(NO_HITS);
    setFindIndex(0);
    setFindBusy(false);
    setFindLimited(false);
    setScrollTop(0);
    setTopLine(1);

    const session = new TextSession(source, chosen, {
      onProgress: (progress) => {
        if (gen !== generationRef.current) return;
        setBytesIndexed(progress.bytes);
        setLineCount(progress.lines);
        if (progress.encoding !== undefined) setEncoding(progress.encoding);
        if (progress.guessed !== undefined) setGuessed(progress.guessed);
        if (progress.eol !== undefined) setEol(progress.eol);
        if (progress.binary !== undefined) setBinary(progress.binary);
      },
      onReady: (next) => {
        if (gen !== generationRef.current) return;
        setBytesIndexed(next.bytes);
        setLineCount(next.lines);
        setEncoding(next.encoding);
        setGuessed(next.guessed);
        setEol(next.eol);
        setBinary(next.binary);
        setCapped(next.capped);
        setIndexing(false);
      },
      onFindHits: (batch) => {
        if (gen !== generationRef.current) return;
        setFindHits((previous) => (previous.length === 0 ? batch : previous.concat(batch)));
      },
      onFindDone: (_count, truncated) => {
        if (gen !== generationRef.current) return;
        setFindBusy(false);
        setFindLimited(truncated);
      },
      onError: (next) => {
        if (gen === generationRef.current) setError(next);
      },
    });
    sessionRef.current = session;
    setSessionKey((key) => key + 1);
    session.start();

    return () => {
      generationRef.current++;
      session.dispose();
      if (sessionRef.current === session) sessionRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, chosen]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.setAttribute("tabindex", "0");
    setViewport(el.clientHeight || 600);
  }, [sessionKey]);

  useEffect(() => {
    if (gotoOpen) {
      gotoRef.current?.focus();
      gotoRef.current?.select();
    }
  }, [gotoOpen]);

  // Map scrollTop onto a top line: exact pixel rows while the file is small enough,
  // a scaled ratio when rows * height would pass MAX_SCROLL_PX, and an average row for wrap.
  useEffect(() => {
    const count = Math.max(1, lineCount);
    let line: number;
    if (scaled) {
      const line0 = maxScroll > 0 ? Math.floor((scrollTop / maxScroll) * lastTopLine) : 0;
      line = Math.min(lastTopLine, Math.max(0, line0)) + 1;
    } else if (wrap) {
      line = 1 + Math.floor(scrollTop / Math.max(1, (wrapRows * ROW_HEIGHT * zoom) / count));
    } else {
      line = 1 + Math.floor(scrollTop / Math.max(1, ROW_HEIGHT * zoom));
    }
    setTopLine(Math.min(count, Math.max(1, line)));
  }, [scrollTop, lineCount, scaled, wrap, wrapRows, zoom, maxScroll, lastTopLine]);

  // Fetch only the rows around the viewport; decoded text never accumulates in the UI.
  useEffect(() => {
    const session = sessionRef.current;
    if (!session || lineCount === 0) return;
    const from = Math.max(0, topLine - 1 - OVERSCAN);
    const count = Math.min(lineCount - from, viewportRows * (wrap ? 2 : 1) + OVERSCAN * 2);
    let cancelled = false;
    void session.getLines(from, count).then(
      (result) => {
        if (cancelled) return;
        setLines(() => {
          const next = new Map<number, LineText>();
          result.forEach((item, offset) => next.set(from + offset, item));
          return next;
        });
      },
      (next) => {
        if (!cancelled) setError(next);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sessionKey, topLine, lineCount, viewportRows, wrap, indexing]);

  // Fetch each paged long-line segment; the viewport rows still come from `getLines`.
  useEffect(() => {
    const session = sessionRef.current;
    if (!session || segmentStarts.size === 0) return;
    let cancelled = false;
    for (const [line, offset] of segmentStarts) {
      void session.getLineSegment(line, offset).then(
        (segment) => {
          if (cancelled || !segment || segmentStartRef.current.get(line) !== offset) return;
          setSegments((previous) => {
            const next = new Map(previous);
            next.set(line, segment);
            return next;
          });
        },
        (next) => {
          if (!cancelled) setError(next);
        },
      );
    }
    return () => {
      cancelled = true;
    };
  }, [sessionKey, segmentStarts]);

  const pageSegment = useCallback((line: number, offset: number) => {
    setSegmentStarts((previous) => {
      const next = new Map(previous);
      if (offset > 0) next.set(line, offset);
      else next.delete(line);
      return next;
    });
    setSegments((previous) => {
      if (!previous.has(line)) return previous;
      const next = new Map(previous);
      next.delete(line);
      return next;
    });
  }, []);

  const scrollToLine = (line: number) => {
    const count = Math.max(1, lineCountRef.current);
    const target = Math.min(count, Math.max(1, Math.floor(line)));
    const el = scrollRef.current;
    const ratio = count <= 1 ? 0 : (target - 1) / (count - 1);
    let top: number;
    if (scaled) {
      const line0 = Math.min(lastTopLine, target - 1);
      top = lastTopLine > 0 ? (line0 / lastTopLine) * maxScroll : 0;
    } else if (wrap) {
      top = ratio * maxScroll;
    } else {
      top = (target - 1) * ROW_HEIGHT * zoom;
    }
    if (el) el.scrollTop = Math.max(0, top);
    setScrollTop(Math.max(0, top));
    setTopLine(target);
  };

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "g") {
        e.preventDefault();
        setGotoOpen(true);
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "Home" || e.key === "End")) {
        e.preventDefault();
        scrollToLine(e.key === "Home" ? 1 : lineCountRef.current);
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        setWrap((value) => !value);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, scaled, wrap, wrapRows, zoom, lineCount, viewport, maxScroll, lastTopLine]);

  // Put the current match into view once a batch of hits has arrived; a hit beyond the first
  // segment pages that long line to the segment that contains it.
  useEffect(() => {
    if (!findOpen || findBusy || findHits.length === 0) return;
    const hit = findHits[Math.min(findIndex, findHits.length - 1)];
    if (!hit) return;
    const start = hit.col - 1;
    const offset = start >= MAX_LINE_CHARS ? Math.floor(start / MAX_LINE_CHARS) * MAX_LINE_CHARS : 0;
    setSegmentStarts((previous) => {
      if ((previous.get(hit.line) ?? 0) === offset) return previous;
      const next = new Map(previous);
      if (offset > 0) next.set(hit.line, offset);
      else next.delete(hit.line);
      return next;
    });
    setSegments((previous) => {
      const current = previous.get(hit.line);
      if (!current || current.offset === offset) return previous;
      const next = new Map(previous);
      next.delete(hit.line);
      return next;
    });
    scrollToLine(hit.line + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findOpen, findBusy, findIndex, findHits]);

  const openFind = useCallback(() => setFindOpen(true), []);
  const nextMatch = useCallback(() => {
    setFindIndex((index) => (findHits.length ? (index + 1) % findHits.length : 0));
  }, [findHits.length]);
  const prevMatch = useCallback(() => {
    setFindIndex((index) => (findHits.length ? (index - 1 + findHits.length) % findHits.length : 0));
  }, [findHits.length]);

  useFindShortcut(active, openFind, nextMatch, prevMatch);

  const handleQuery = (query: string, opts: { caseSensitive: boolean; wholeWord: boolean }) => {
    setFindIndex(0);
    setFindHits(NO_HITS);
    setFindLimited(false);
    const session = sessionRef.current;
    session?.cancelFind();
    if (!query || !session) {
      setFindBusy(false);
      return;
    }
    setFindBusy(true);
    session.find(query, opts);
  };

  const closeFind = () => {
    sessionRef.current?.cancelFind();
    setFindOpen(false);
    setFindBusy(false);
    setFindHits(NO_HITS);
    setFindIndex(0);
    setFindLimited(false);
  };

  const jumpToLine = (value: string) => {
    const parsed = Number(value.trim().replace(/^:/, ""));
    if (!Number.isFinite(parsed)) return;
    scrollToLine(parsed);
    setGotoOpen(false);
  };

  const handleScroll = () => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const el = scrollRef.current;
      if (!el) return;
      setScrollTop(el.scrollTop);
      if (el.clientHeight > 0 && el.clientHeight !== viewport) setViewport(el.clientHeight);
    });
  };

  const copyVisible = () => {
    const text = Array.from(lines.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, line]) => line.text)
      .join("\n");
    void navigator.clipboard?.writeText(text);
  };

  useReady(lineCount > 0 && lines.size > 0, onReady);

  if (error) throw error;
  if (indexing && lineCount === 0) return <Loading />;

  return (
    <div className="viewer text-viewer">
      <Toolbar>
        <button
          type="button"
          aria-pressed={wrap}
          className={wrap ? "active" : ""}
          onClick={() => setWrap((on) => !on)}
          title="Wrap long lines (Alt+Z)"
        >
          Wrap
        </button>
        <button
          type="button"
          aria-pressed={numbers}
          aria-label="Line numbers"
          className={numbers ? "active" : ""}
          onClick={() => setNumbers((on) => !on)}
          title="Line numbers"
        >
          123
        </button>
        <button type="button" onClick={copyVisible} title="Copy visible text">
          Copy
        </button>
        <Spacer />
        {gotoOpen ? (
          <input
            ref={gotoRef}
            className="uv-text-goto"
            aria-label="Go to line"
            placeholder="Line"
            defaultValue=""
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                jumpToLine(e.currentTarget.value);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setGotoOpen(false);
              }
            }}
          />
        ) : (
          <button type="button" onClick={() => setGotoOpen(true)} title="Go to line (Ctrl+G)">
            Go to line
          </button>
        )}
      </Toolbar>

      {binary ? (
        <div className="uv-text-binary" role="alert">
          <span>This looks like binary data.</span>
          {onFallback ? (
            <button type="button" onClick={() => onFallback("binary")}>
              Open as hex
            </button>
          ) : null}
        </div>
      ) : null}

      <ZoomWrapper
        active={active}
        containerRef={scrollRef}
        onScroll={handleScroll}
        dataTestId="text-scroll"
        className="scroll uv-text-scroll"
      >
        {(nextZoom) => {
          zoomRef.current = nextZoom;
          return (
            <VirtualText
              lineCount={lineCount}
              lines={lines}
              segments={segments}
              hits={findOpen ? findHits : NO_HITS}
              currentHit={findIndex}
              zoom={nextZoom}
              scrollTop={scrollTop}
              topLine={topLine - 1}
              numbers={numbers}
              wrap={wrap}
              language={language}
              bodyHeight={bodyHeight}
              scaled={scaled}
              viewportRows={viewportRows}
              onSegment={pageSegment}
            />
          );
        }}
      </ZoomWrapper>

      <div className="uv-text-status" aria-label="Document status">
        <span>Ln {topLine}</span>
        <span>
          {indexing
            ? `Indexing ${formatBytes(bytesIndexed)}${total >= 0 ? ` of ${formatBytes(total)}` : ""}`
            : formatBytes(bytesIndexed)}
        </span>
        {eol ? <span>{eol}</span> : null}
        <span>{language ?? "Plain text"}</span>
        {capped ? <span className="uv-text-find-note">Index stops after 50,000,000 lines</span> : null}
        <label className="uv-text-enc" title="Reopen with encoding">
          <span>Encoding</span>
          <select
            aria-label="Reopen with encoding"
            value={encoding}
            onChange={(e) => setChosen(e.target.value)}
          >
            {TEXT_ENCODINGS.map((entry) => (
              <option key={entry.value} value={entry.value}>
                {entry.label}
              </option>
            ))}
            {TEXT_ENCODINGS.every((entry) => entry.value !== encoding) ? (
              <option value={encoding}>{encodingLabel(encoding)}</option>
            ) : null}
          </select>
        </label>
        {guessed ? <span className="uv-text-guessed">(guessed)</span> : null}
        {findOpen && findBusy ? <span>Searching…</span> : null}
        {findOpen && findLimited ? (
          <span className="uv-text-find-note">Showing the first 10,000 matches</span>
        ) : null}
        <Spacer />
        <span>
          {lineCount} {lineCount === 1 ? "line" : "lines"}
        </span>
      </div>

      <FindBar
        open={findOpen}
        total={findBusy && findHits.length === 0 ? null : findHits.length}
        index={findIndex}
        onQuery={handleQuery}
        onNext={nextMatch}
        onPrev={prevMatch}
        onClose={closeFind}
      />
    </div>
  );
}

export function CodeBlock({
  text,
  language,
  wrap,
  numbers = true,
  preRef,
}: {
  text: string;
  language?: string;
  wrap: boolean;
  numbers?: boolean;
  preRef?: RefObject<HTMLPreElement | null>;
}) {
  const html = useMemo(() => highlight(text, language), [text, language]);
  const lines = useMemo(() => {
    let n = 1;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
    return n;
  }, [text]);
  const gutter = useMemo(() => Array.from({ length: Math.min(lines, 200_000) }, (_, i) => i + 1).join("\n"), [lines]);
  return (
    <div className={`code ${wrap ? "wrap" : ""}`}>
      {!wrap && numbers && <pre className="gutter" aria-hidden>{gutter}</pre>}
      {html !== null ? (
        <pre className="hljs" data-testid="text-content" ref={preRef}><code dangerouslySetInnerHTML={{ __html: html }} /></pre>
      ) : (
        <pre data-testid="text-content" ref={preRef}><code>{text}</code></pre>
      )}
    </div>
  );
}
