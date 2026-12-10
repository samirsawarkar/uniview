import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { formatBytes } from "../core/errors";
import { looksLikeText } from "../core/detect";
import { Loading, Spacer, Toolbar, useReady } from "./common";
import { FindBar } from "./find/FindBar";
import { findAll, highlightRanges, type TextRange } from "./find/text-search";
import { useFindShortcut } from "./find/useFindShortcut";
import { canHighlight, highlight, HIGHLIGHT_LIMIT } from "./highlight";
import { ZoomWrapper } from "./ZoomWrapper";
import type { ViewerProps } from "./types";
import {
  buildLineStarts,
  detectEol,
  encodingLabel,
  guessEncoding,
  lineOfOffset,
  TEXT_ENCODINGS,
} from "./text/lines";
import { ROW_HEIGHT, VirtualText } from "./text/VirtualText";
import "./text/text.css";

/** Bytes read per page above the load-all cap, so a multi-gigabyte log still opens. */
export const TEXT_PAGE = 2 * 1024 * 1024;
/** Whole files up to this size load once, so find and scrolling cover the whole file. */
export const TEXT_LOAD_ALL = 64 * 1024 * 1024;
const NO_HITS: TextRange[] = [];

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export default function TextViewer({ source, detection, onReady, onFallback, active = true }: ViewerProps) {
  const total = source.size;
  const language = detection.language;

  const [text, setText] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(0);
  const [wrap, setWrap] = useState(() => total <= 1024 * 1024 && !language);
  const [numbers, setNumbers] = useState(true);
  const [encoding, setEncoding] = useState("utf-8");
  const [guessed, setGuessed] = useState(false);
  const [binary, setBinary] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [topLine, setTopLine] = useState(1);
  const [gotoOpen, setGotoOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findOpts, setFindOpts] = useState({ caseSensitive: false, wholeWord: false });
  const [findHits, setFindHits] = useState<TextRange[]>(NO_HITS);
  const [findIndex, setFindIndex] = useState(0);
  const [findBusy, setFindBusy] = useState(false);
  const [findLimited, setFindLimited] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const gotoRef = useRef<HTMLInputElement>(null);
  const zoomRef = useRef(1);
  const decoderRef = useRef<TextDecoder | null>(null);
  const textRef = useRef("");
  const loadedRef = useRef(0);
  const busyRef = useRef(false);
  const generationRef = useRef(0);
  const findGenRef = useRef(0);
  const rafRef = useRef(0);
  const moreRef = useRef(false);

  // ponytail: the line index rebuilds on each appended page; cache per page if files above 64 MB get common.
  const starts = useMemo(() => buildLineStarts(text ?? ""), [text]);
  const lineCount = starts.length;
  const highlighted = text !== null && canHighlight(text, language);
  const virtual = text !== null && !highlighted && !wrap;
  const eol = useMemo(() => detectEol(text ?? ""), [text]);
  const more = total >= 0 && loaded < total;
  const highlightOff = !!language && text !== null && text.length > HIGHLIGHT_LIMIT;

  useEffect(() => {
    moreRef.current = more;
  }, [more]);

  /** Read [from, to) in page-sized ranges; collects bytes so a page boundary never splits a character. */
  async function readChunks(from: number, to: number, gen: number) {
    const chunks: Uint8Array[] = [];
    let pos = from;
    while (pos < to) {
      const end = Math.min(to, pos + TEXT_PAGE);
      const bytes = new Uint8Array(await source.readRange(pos, end));
      if (gen !== generationRef.current) return null;
      if (bytes.length === 0) return { chunks, done: true };
      chunks.push(bytes);
      const want = end - pos;
      pos += bytes.length;
      if (bytes.length < want) return { chunks, done: true };
    }
    return { chunks, done: total >= 0 ? pos >= total : false };
  }

  async function runInitial(enc: string | null, gen: number) {
    try {
      const to = total < 0 ? TEXT_LOAD_ALL : Math.min(total, TEXT_LOAD_ALL);
      const result = await readChunks(0, to, gen);
      if (!result || gen !== generationRef.current) return;

      const first = result.chunks[0];
      let chosen = enc;
      if (!chosen) {
        const complete = result.done && result.chunks.length === 1;
        const guess = first ? guessEncoding(first, complete) : { encoding: "utf-8", guessed: false };
        chosen = guess.encoding;
        setEncoding(guess.encoding);
        setGuessed(guess.guessed);
      }
      setBinary(!!first && !looksLikeText(first));

      const decoder = new TextDecoder(chosen);
      let decoded = "";
      for (let i = 0; i < result.chunks.length; i++) {
        const last = result.done && i === result.chunks.length - 1;
        decoded += decoder.decode(result.chunks[i], { stream: !last });
      }
      decoderRef.current = result.done ? null : decoder;
      const bytes = result.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      textRef.current = decoded;
      loadedRef.current = bytes;
      setText(decoded);
      setLoaded(bytes);
    } catch (err) {
      if (gen === generationRef.current) setError(err);
    }
  }

  async function reopen(enc: string) {
    const gen = ++generationRef.current;
    decoderRef.current = null;
    textRef.current = "";
    loadedRef.current = 0;
    busyRef.current = false;
    setText("");
    setLoaded(0);
    setBinary(false);
    setError(null);
    setEncoding(enc);
    setGuessed(false);
    setFindHits(NO_HITS);
    setFindIndex(0);
    setFindLimited(false);
    setScrollTop(0);
    setTopLine(1);
    await runInitial(enc, gen);
  }

  async function loadMore() {
    if (busyRef.current) return;
    if (total >= 0 && loadedRef.current >= total) return;
    busyRef.current = true;
    const gen = generationRef.current;
    try {
      const from = loadedRef.current;
      const end = total < 0 ? from + TEXT_PAGE : Math.min(total, from + TEXT_PAGE);
      const bytes = new Uint8Array(await source.readRange(from, end));
      if (gen !== generationRef.current) return;
      const done = total >= 0 ? end >= total : bytes.length < end - from;
      if (!decoderRef.current) decoderRef.current = new TextDecoder(encoding);
      const chunk = decoderRef.current.decode(bytes, { stream: !done });
      textRef.current += chunk;
      loadedRef.current = from + bytes.length;
      setText(textRef.current);
      setLoaded(loadedRef.current);
    } catch (err) {
      if (gen === generationRef.current) setError(err);
    } finally {
      busyRef.current = false;
    }
  }

  async function ensureAllLoaded(gen: number) {
    while (loadedRef.current < total && loadedRef.current < TEXT_LOAD_ALL) {
      if (gen !== findGenRef.current) return;
      const before = loadedRef.current;
      await loadMore();
      if (loadedRef.current === before) return;
    }
  }

  useEffect(() => {
    const gen = ++generationRef.current;
    decoderRef.current = null;
    textRef.current = "";
    loadedRef.current = 0;
    busyRef.current = false;
    findGenRef.current++;
    setText(null);
    setLoaded(0);
    setError(null);
    setBinary(false);
    setEncoding("utf-8");
    setGuessed(false);
    setFindOpen(false);
    setFindQuery("");
    setFindHits(NO_HITS);
    setFindIndex(0);
    setFindBusy(false);
    setFindLimited(false);
    setScrollTop(0);
    setTopLine(1);
    void runInitial(null, gen);
    return () => {
      generationRef.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  useEffect(() => {
    // The scroller takes focus so PageUp/PageDown, arrows and Home/End scroll the text.
    scrollRef.current?.setAttribute("tabindex", "0");
  }, [text]);

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  useEffect(() => {
    const row = Math.floor(scrollTop / (ROW_HEIGHT * Math.max(zoomRef.current, 0.01)));
    setTopLine(Math.min(lineCount, Math.max(1, row + 1)));
  }, [scrollTop, lineCount]);

  useEffect(() => {
    if (gotoOpen) {
      gotoRef.current?.focus();
      gotoRef.current?.select();
    }
  }, [gotoOpen]);

  // Recompute matches whenever more text arrives (find runs over the whole loaded file).
  useEffect(() => {
    if (!findOpen || !findQuery) return;
    const hits = findAll(textRef.current, findQuery, findOpts);
    setFindHits(hits);
    setFindIndex((index) => (hits.length === 0 ? 0 : Math.min(index, hits.length - 1)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, findOpen, findQuery, findOpts]);

  // In the virtual view, scroll the current hit into place (the pre views use scrollIntoView).
  useEffect(() => {
    if (!virtual || !findOpen || findBusy || findHits.length === 0) return;
    const hit = findHits[Math.min(findIndex, findHits.length - 1)];
    const el = scrollRef.current;
    if (!hit || !el) return;
    const line = lineOfOffset(starts, hit.start);
    const top = Math.max(0, line * ROW_HEIGHT * Math.max(zoomRef.current, 0.01) - el.clientHeight / 3);
    el.scrollTop = top;
    setScrollTop(top);
    setTopLine(line + 1);
  }, [virtual, findOpen, findBusy, findHits, findIndex, starts]);

  // Pre-rendered text (wrap on, or syntax-highlighted) marks matches in the DOM.
  useEffect(() => {
    if (virtual || !findOpen || findBusy || !findQuery) return;
    const el = preRef.current;
    if (!el) return;
    const res = highlightRanges(el, findQuery, { ...findOpts, currentIndex: findIndex });
    return () => res.clear();
  }, [virtual, findOpen, findBusy, findQuery, findOpts, findIndex, text, wrap, highlighted]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "g") {
        e.preventDefault();
        setGotoOpen(true);
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "Home" || e.key === "End")) {
        const el = scrollRef.current;
        if (!el) return;
        e.preventDefault();
        el.scrollTop = e.key === "Home" ? 0 : el.scrollHeight;
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        setWrap((value) => !value);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  const openFind = useCallback(() => setFindOpen(true), []);
  const nextMatch = useCallback(() => {
    setFindIndex((index) => (findHits.length ? (index + 1) % findHits.length : 0));
  }, [findHits.length]);
  const prevMatch = useCallback(() => {
    setFindIndex((index) => (findHits.length ? (index - 1 + findHits.length) % findHits.length : 0));
  }, [findHits.length]);

  useFindShortcut(active, openFind, nextMatch, prevMatch);

  const handleQuery = (query: string, opts: { caseSensitive: boolean; wholeWord: boolean }) => {
    setFindQuery(query);
    setFindOpts(opts);
    setFindIndex(0);
    const gen = ++findGenRef.current;
    if (!query) {
      setFindHits(NO_HITS);
      setFindBusy(false);
      setFindLimited(false);
      return;
    }
    setFindBusy(true);
    void (async () => {
      await ensureAllLoaded(gen);
      if (gen !== findGenRef.current) return;
      const hits = findAll(textRef.current, query, opts);
      setFindHits(hits);
      setFindIndex(0);
      setFindBusy(false);
      setFindLimited(total >= 0 && loadedRef.current < total);
    })();
  };

  const closeFind = () => {
    setFindOpen(false);
    findGenRef.current++;
    setFindBusy(false);
  };

  const jumpToLine = (value: string) => {
    const parsed = Number(value.trim().replace(/^:/, ""));
    if (!Number.isFinite(parsed)) return;
    const line = Math.min(lineCount, Math.max(1, Math.floor(parsed)));
    const el = scrollRef.current;
    if (el) {
      const top = Math.max(0, (line - 1) * ROW_HEIGHT * Math.max(zoomRef.current, 0.01) - el.clientHeight / 3);
      el.scrollTop = top;
      setScrollTop(top);
    }
    setTopLine(line);
    setGotoOpen(false);
  };

  const handleScroll = () => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const el = scrollRef.current;
      if (!el) return;
      setScrollTop(el.scrollTop);
      if (moreRef.current && el.scrollTop + el.clientHeight >= el.scrollHeight - 240) {
        void loadMore();
      }
    });
  };

  useReady(text !== null, onReady);

  if (error) throw error;
  if (text === null) return <Loading />;

  const value = text;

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
          className={numbers ? "active" : ""}
          onClick={() => setNumbers((on) => !on)}
          title="Line numbers"
        >
          123
        </button>
        <button
          type="button"
          onClick={() => void navigator.clipboard?.writeText(value)}
          title="Copy all loaded text"
        >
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
        {(zoom) => {
          zoomRef.current = zoom;
          return highlighted || wrap ? (
            <CodeBlock
              text={value}
              language={language}
              wrap={wrap}
              numbers={numbers}
              preRef={preRef}
            />
          ) : (
            <VirtualText
              text={value}
              starts={starts}
              hits={findOpen ? findHits : NO_HITS}
              currentHit={findIndex}
              zoom={zoom}
              scrollTop={scrollTop}
              numbers={numbers}
            />
          );
        }}
      </ZoomWrapper>

      {more ? (
        <div className="load-more">
          <button type="button" onClick={() => void loadMore()}>
            Load the next {formatBytes(Math.min(TEXT_PAGE, total - loaded))}
          </button>
        </div>
      ) : null}

      <div className="uv-text-status" aria-label="Document status">
        <span>Ln {topLine}</span>
        <span>
          {formatBytes(loaded)}
          {more ? ` of ${formatBytes(total)}` : ""}
        </span>
        {eol ? <span>{eol}</span> : null}
        <span>{language ?? "Plain text"}</span>
        {highlightOff ? <span>Highlighting off for this file size</span> : null}
        <label className="uv-text-enc" title="Reopen with encoding">
          <span>Encoding</span>
          <select
            aria-label="Reopen with encoding"
            value={encoding}
            onChange={(e) => void reopen(e.target.value)}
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
        {findOpen && findLimited ? (
          <span className="uv-text-find-note">Find searches only the first {formatBytes(TEXT_LOAD_ALL)}</span>
        ) : null}
        <Spacer />
        <span>
          {lineCount} {lineCount === 1 ? "line" : "lines"}
        </span>
      </div>

      <FindBar
        open={findOpen}
        total={findBusy ? null : findHits.length}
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
