import type { FileSource } from "../../core/types";
import { MAX_NEEDLE_BYTES, findBytes, needleTooLongMessage } from "../../core/hex";

/** Bytes read per search step: big enough to be fast, small enough that progress moves. */
export const SEARCH_CHUNK = 1024 * 1024;
export const MAX_HITS = 10_000;

export interface SearchResult {
  hits: number[];
  scanned: number;
  cancelled: boolean;
}

export interface SearchOptions {
  chunk?: number;
  limit?: number;
  ignoreAsciiCase?: boolean;
  signal?: AbortSignal;
  onProgress?: (scanned: number, total: number) => void;
  /** Swap the yield between chunks (tests). */
  yieldToUi?: () => Promise<void>;
}

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Stream the file in chunks and collect needle offsets, yielding between chunks so scrolling stays alive.
 * ponytail: reads and scans on the main thread instead of a worker — a worker would have to receive the
 * bytes anyway (FileSource is not structured-cloneable), and one scanned chunk is a few milliseconds.
 * Upgrade path: move the scan to a worker fed with the chunks this loop already reads.
 */
export async function searchBytes(
  source: FileSource,
  needle: number[],
  opts: SearchOptions = {},
): Promise<SearchResult> {
  const { chunk = SEARCH_CHUNK, limit = MAX_HITS, ignoreAsciiCase = false, signal, onProgress, yieldToUi = nextTask } = opts;
  if (needle.length > MAX_NEEDLE_BYTES) throw new RangeError(needleTooLongMessage(needle.length));
  const pattern = Uint8Array.from(needle);
  const total = source.size;
  const hits: number[] = [];
  let scanned = 0;
  if (pattern.length === 0 || total <= 0) return { hits, scanned, cancelled: false };

  const overlap = pattern.length - 1;
  let carry = new Uint8Array(0);
  while (scanned < total) {
    if (signal?.aborted) return { hits, scanned, cancelled: true };
    const end = Math.min(scanned + chunk, total);
    const buffer = new Uint8Array(await source.readRange(scanned, end, signal));
    const window = new Uint8Array(carry.length + buffer.length);
    window.set(carry);
    window.set(buffer, carry.length);
    // Offsets are relative to the window, which starts `carry.length` bytes before this chunk.
    const origin = scanned - carry.length;
    const room = limit - hits.length;
    if (room <= 0) break;
    // The carry is shorter than the needle, so no match found here can have been reported by an earlier chunk.
    for (const hit of findBytes(window, pattern, { limit: room, ignoreAsciiCase })) {
      hits.push(origin + hit);
      if (hits.length >= limit) break;
    }
    scanned = end;
    onProgress?.(scanned, total);
    if (hits.length >= limit) break;
    carry = window.slice(Math.max(0, window.length - overlap));
    await yieldToUi();
  }
  return { hits, scanned, cancelled: signal?.aborted ?? false };
}
