import { useEffect, useRef, useState } from 'react';
import { viewerContentFocus } from '../common';
import './find-bar.css';

export interface FindState {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  index: number;
  total: number;
}

export interface FindBarProps {
  open: boolean;
  total: number | null;
  index: number;
  onQuery(q: string, opts: { caseSensitive: boolean; wholeWord: boolean }): void;
  onNext(): void;
  onPrev(): void;
  onClose(): void;
}

export function FindBar({
  open,
  total,
  index,
  onQuery,
  onNext,
  onPrev,
  onClose,
}: FindBarProps) {
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | undefined>(undefined);
  // Whatever had focus before the bar took it, when the bar is not inside a viewer (a dialog, say).
  const returnFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open) {
      const previous = document.activeElement;
      if (previous instanceof HTMLElement && !previous.closest(".uv-find-bar")) returnFocus.current = previous;
      inputRef.current?.focus();
      inputRef.current?.select();
    }
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };
  }, [open]);

  if (!open) return null;

  const scheduleQuery = (nextQuery: string, nextCase: boolean, nextWord: boolean) => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      onQuery(nextQuery, { caseSensitive: nextCase, wholeWord: nextWord });
    }, 150);
  };

  const handleChange = (nextQuery: string) => {
    setQuery(nextQuery);
    scheduleQuery(nextQuery, caseSensitive, wholeWord);
  };

  const toggleCase = () => {
    const next = !caseSensitive;
    setCaseSensitive(next);
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    onQuery(query, { caseSensitive: next, wholeWord });
  };

  const toggleWord = () => {
    const next = !wholeWord;
    setWholeWord(next);
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    onQuery(query, { caseSensitive, wholeWord: next });
  };

  const close = () => {
    // Closing from a button inside the bar must hand the keyboard back to the document, not to the
    // toolbar button that opened the bar: a focused button would swallow the scrolling keys.
    const target = viewerContentFocus(barRef.current) ?? returnFocus.current;
    onClose();
    if (target?.isConnected) target.focus();
  };

  // Escape and Enter are read on the bar, not the input: a focused button inside the bar must not
  // leave Escape to the app's full-screen handler while the bar stays open.
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter' && e.target === inputRef.current) {
      e.preventDefault();
      if (e.shiftKey) onPrev();
      else onNext();
    }
  };

  const countLabel =
    total === null ? 'Searching…' : total === 0 ? '0 of 0' : `${index + 1} of ${total}`;
  const navDisabled = total === null || total === 0;

  return (
    <div
      ref={barRef}
      className="uv-find-bar"
      role="region"
      aria-label="Find in document"
      data-escape-layer
      onKeyDown={handleKeyDown}
    >
      <input
        ref={inputRef}
        type="text"
        className="uv-find-input"
        aria-label="Find"
        placeholder="Find…"
        value={query}
        onChange={(e) => handleChange(e.target.value)}
      />
      <span className="uv-find-count" aria-live="polite">
        {countLabel}
      </span>
      <button
        type="button"
        className="uv-find-btn"
        aria-label="Previous match"
        title="Previous (Shift+Enter)"
        disabled={navDisabled}
        onClick={onPrev}
      >
        ↑
      </button>
      <button
        type="button"
        className="uv-find-btn"
        aria-label="Next match"
        title="Next (Enter)"
        disabled={navDisabled}
        onClick={onNext}
      >
        ↓
      </button>
      <button
        type="button"
        className="uv-find-btn"
        aria-label="Match case"
        aria-pressed={caseSensitive}
        title="Match case"
        onClick={toggleCase}
      >
        Aa
      </button>
      <button
        type="button"
        className="uv-find-btn"
        aria-label="Whole word"
        aria-pressed={wholeWord}
        title="Whole word"
        onClick={toggleWord}
      >
        ab|
      </button>
      <button
        type="button"
        className="uv-find-btn"
        aria-label="Close find bar"
        title="Close (Esc)"
        onClick={close}
      >
        ×
      </button>
    </div>
  );
}
