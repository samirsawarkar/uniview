import { useEffect, useRef, useState } from "react";
import { formatBytes } from "../../core/errors";

export type SearchMode = "text" | "hex" | "utf16le";

export interface HexSearchBarProps {
  open: boolean;
  /** Set while a scan is running. */
  progress: { scanned: number; total: number } | null;
  hits: number;
  /** Zero-based index of the hit the caret is on. */
  index: number;
  capped: boolean;
  onSearch(query: string, mode: SearchMode): void;
  onCancel(): void;
  onNext(): void;
  onPrev(): void;
  onClose(): void;
}

function countLabel(props: Pick<HexSearchBarProps, "progress" | "hits" | "index" | "capped">): string {
  const { progress, hits, index, capped } = props;
  if (progress) return `Scanning ${formatBytes(progress.scanned)} of ${formatBytes(progress.total)}`;
  if (hits === 0) return "0 of 0";
  return `${Math.min(index + 1, hits)} of ${hits}${capped ? "+" : ""}`;
}

/** The Ctrl+F bar: query, hex or text, progress with cancel, and next/previous through the hits. */
export function HexSearchBar(props: HexSearchBarProps) {
  const { open, progress, hits, index, capped, onSearch, onCancel, onNext, onPrev, onClose } = props;
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<SearchMode>("text");
  const inputRef = useRef<HTMLInputElement>(null);
  const lastSearch = useRef<{ query: string; mode: SearchMode } | null>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open]);

  if (!open) return null;
  const searchable = query.trim() !== "";

  // Enter and Find share this: step an existing scan, or start one and remember it.
  const startOrStep = (step: 1 | -1) => {
    if (!searchable) return;
    const last = lastSearch.current;
    const same = last?.query === query && last.mode === mode;
    // The same query is still scanning: wait for it instead of starting the scan over.
    if (same && progress) return;
    if (same && hits > 0) {
      if (step === 1) onNext();
      else onPrev();
      return;
    }
    lastSearch.current = { query, mode };
    onSearch(query, mode);
  };

  return (
    <div className="hex-search" role="search" data-escape-layer>
      <input
        ref={inputRef}
        type="search"
        aria-label="Find bytes or text"
        placeholder={mode === "hex" ? "DE AD BE EF" : "Text to find"}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            startOrStep(event.shiftKey ? -1 : 1);
          } else if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
      />
      <select
        aria-label="Search type"
        value={mode}
        onChange={(event) => {
          setMode(event.target.value as SearchMode);
          event.currentTarget.blur();
        }}
      >
        <option value="text">Text (UTF-8)</option>
        <option value="hex">Hex bytes</option>
        <option value="utf16le">Text (UTF-16LE)</option>
      </select>
      <button onClick={() => startOrStep(1)} disabled={!searchable}>
        Find
      </button>
      <span className="muted small" data-testid="hex-search-count" aria-live="polite">
        {countLabel({ progress, hits, index, capped })}
      </span>
      {progress ? (
        <button onClick={onCancel}>Cancel</button>
      ) : (
        <>
          <button aria-label="Previous match" onClick={onPrev} disabled={hits === 0}>
            ↑
          </button>
          <button aria-label="Next match" onClick={onNext} disabled={hits === 0}>
            ↓
          </button>
        </>
      )}
      <button aria-label="Close search" onClick={onClose}>
        ×
      </button>
    </div>
  );
}
