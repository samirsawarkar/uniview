import { useEffect, useRef, useState } from 'react';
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
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (open) {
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

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) onPrev();
      else onNext();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  const countLabel =
    total === null ? 'Searching…' : total === 0 ? '0 of 0' : `${index + 1} of ${total}`;
  const navDisabled = total === null || total === 0;

  return (
    <div className="uv-find-bar" role="region" aria-label="Find in document" data-escape-layer>
      <input
        ref={inputRef}
        type="text"
        className="uv-find-input"
        aria-label="Find"
        placeholder="Find…"
        value={query}
        onChange={(e) => handleChange(e.target.value)}
        onKeyDown={handleKeyDown}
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
        onClick={onClose}
      >
        ×
      </button>
    </div>
  );
}
