import { looksLikeText } from "../../core/detect";
import type { FindOptions } from "../find/text-search";
import { detectEol, guessEncoding, type LineEnding } from "./lines";

/** Bytes read per range and per index/find step. */
export const TEXT_CHUNK = 4 * 1024 * 1024;
/** The index stops here with a note; 50 million lines is already ~400 MB of offsets. */
export const MAX_INDEXED_LINES = 50_000_000;
/** Characters shown per line segment; the rest waits behind a "line continues" marker. */
export const MAX_LINE_CHARS = 10_000;
const MAX_LINE_BYTES = MAX_LINE_CHARS * 4 + 8;
const CACHED_CHUNKS = 8;
const MAX_FIND_HITS = 10_000;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

export interface IndexCounts {
  bytes: number;
  lines: number;
}

export interface IndexProgress extends IndexCounts {
  encoding?: string;
  guessed?: boolean;
  eol?: LineEnding | null;
  binary?: boolean;
}

export interface IndexInfo extends IndexCounts {
  encoding: string;
  guessed: boolean;
  eol: LineEnding | null;
  binary: boolean;
  /** The 50 million line cap was hit; the index covers the start of the file only. */
  capped: boolean;
}

export interface LineText {
  text: string;
  /** The line was cut at MAX_LINE_CHARS or at the fetched byte budget. */
  truncated: boolean;
  /** Character offset of this text within the line (long lines only). */
  offset?: number;
  /** Total characters in the line, excluding the terminator (long lines only). */
  total?: number;
}

/** A match as the worker found it: 0-based line, 1-based character column. */
export interface FindHit {
  line: number;
  col: number;
  length: number;
}

export type RangeReader = (start: number, end: number) => Promise<Uint8Array>;
export type FindBatch = (hits: FindHit[]) => void;

/**
 * Scans a file in byte chunks, keeps only a growable array of line-start byte offsets, and decodes
 * individual lines on demand through a small LRU of raw chunks. Shared by the worker and the
 * in-process fallback used when workers are unavailable (jsdom, old WebViews).
 */
export class TextEngine {
  private starts = new Float64Array(4096);
  private lineCount = 1;
  private indexedBytes = 0;
  private highWater = 0;
  private ended = false;
  private capped = false;
  private encoding: string;
  private guessed = false;
  private eol: LineEnding | null = null;
  private binary = false;
  private chunks = new Map<number, Uint8Array>();
  private decoded = new Map<number, LineText>();
  private lineChars = new Map<number, number>();
  private complete = false;
  private disposed = false;

  constructor(
    private readonly read: RangeReader,
    private readonly size: number,
    encoding?: string,
  ) {
    this.encoding = encoding ?? "utf-8";
    this.guessed = !encoding;
    this.starts[0] = 0;
  }

  async index(onProgress?: (progress: IndexProgress) => void): Promise<IndexInfo> {
    if (this.size === 0) {
      this.ended = true;
      this.complete = true;
      this.guessed = false;
      const info = this.info();
      onProgress?.({ ...info });
      return info;
    }

    let first = true;
    for (let k = 0; !this.disposed; k++) {
      const bytes = await this.readChunk(k);
      if (!bytes) break;

      if (first) {
        first = false;
        if (this.guessed) {
          const complete = this.size >= 0 && bytes.length >= this.size;
          const guess = guessEncoding(bytes, complete);
          this.encoding = guess.encoding;
          this.guessed = guess.guessed;
        }
        this.binary = !looksLikeText(bytes);
        this.eol = detectEol(new TextDecoder(this.encoding).decode(bytes.subarray(0, Math.min(bytes.length, 64 * 1024))));
      }

      this.scan(bytes, k * TEXT_CHUNK);
      this.indexedBytes = k * TEXT_CHUNK + bytes.length;
      onProgress?.({
        bytes: this.indexedBytes,
        lines: this.lineCount,
        ...(k === 0
          ? { encoding: this.encoding, guessed: this.guessed, eol: this.eol, binary: this.binary }
          : {}),
      });

      if (this.capped || this.lineCount >= MAX_INDEXED_LINES) {
        this.capped = true;
        break;
      }
      if (this.size >= 0 ? this.indexedBytes >= this.size : this.ended) break;
    }

    this.complete = true;
    return this.info();
  }

  info(): IndexInfo {
    return {
      bytes: this.indexedBytes,
      lines: this.lineCount,
      encoding: this.encoding,
      guessed: this.guessed,
      eol: this.eol,
      binary: this.binary,
      capped: this.capped,
    };
  }

  /** Decode `count` lines from `from`; only these strings ever reach the UI. */
  async getLines(from: number, count: number): Promise<LineText[]> {
    const out: LineText[] = [];
    const stop = Math.min(this.lineCount, from + count);
    if (from < 0 || from >= stop) return out;
    const decoder = new TextDecoder(this.encoding);

    for (let line = from; line < stop; line++) {
      if (this.disposed) break;
      const cached = this.decoded.get(line);
      if (cached) {
        this.decoded.delete(line);
        this.decoded.set(line, cached);
        out.push(cached);
        continue;
      }
      const start = this.starts[line] ?? 0;
      const end = this.lineEnd(line);
      const capEnd = Math.min(end, start + MAX_LINE_BYTES);
      const bytes = await this.range(start, capEnd);
      if (this.disposed) break;
      let text = decoder.decode(bytes);
      if (capEnd >= end) text = text.replace(/(?:\r\n|\n|\r)$/, "");
      let truncated = capEnd < end;
      if (text.length > MAX_LINE_CHARS) {
        text = text.slice(0, MAX_LINE_CHARS);
        truncated = true;
      }
      const item: LineText = truncated
        ? { text, truncated, offset: 0, total: await this.lineTotal(line, start, end) }
        : { text, truncated };
      if (this.disposed) break;
      // Cache only lines whose byte range is final; the last line grows while indexing.
      if (this.complete || line + 1 < this.lineCount) {
        this.decoded.set(line, item);
        if (this.decoded.size > 2000) {
          const oldest = this.decoded.keys().next().value;
          if (oldest !== undefined) this.decoded.delete(oldest);
        }
      }
      out.push(item);
    }
    return out;
  }

  /** A bounded segment of one long line, addressed by character offset. */
  async getLineSegment(line: number, offset: number): Promise<LineText | null> {
    if (line < 0 || line >= this.lineCount) return null;
    const start = this.starts[line];
    if (start === undefined) return null;
    const from = Math.max(0, offset);
    const window = await this.lineWindow(start, this.lineEnd(line), from);
    if (this.disposed) return null;
    return {
      text: window.text,
      offset: from,
      total: window.total,
      truncated: from + window.text.length < window.total,
    };
  }

  private async lineTotal(line: number, start: number, end: number): Promise<number> {
    const cached = this.lineChars.get(line);
    if (cached !== undefined) return cached;
    const { total } = await this.lineWindow(start, end, 0);
    if (this.complete || line + 1 < this.lineCount) this.lineChars.set(line, total);
    return total;
  }

  /**
   * Streams one line, keeping only the MAX_LINE_CHARS window at `offset` and counting its characters.
   * A 20 MB line costs one pass of bounded chunks, not a 20 MB string.
   */
  private async lineWindow(start: number, end: number, offset: number): Promise<{ text: string; total: number }> {
    const decoder = new TextDecoder(this.encoding);
    let chars = 0;
    let text = "";
    let tail = "";
    let at = start;

    const take = (decoded: string): void => {
      if (text.length < MAX_LINE_CHARS) {
        const from = Math.max(0, offset - chars);
        if (from < decoded.length) text += decoded.slice(from, from + (MAX_LINE_CHARS - text.length));
      }
      chars += decoded.length;
      tail = (tail + decoded).slice(-2);
    };

    while (at < end && !this.disposed) {
      const stop = Math.min(end, at + TEXT_CHUNK);
      const bytes = await this.range(at, stop);
      if (bytes.length === 0) break;
      take(decoder.decode(bytes, { stream: true }));
      at += bytes.length;
    }
    take(decoder.decode());
    const eol = tail.endsWith("\r\n") ? 2 : tail.endsWith("\n") || tail.endsWith("\r") ? 1 : 0;
    const total = Math.max(0, chars - eol);
    if (offset + text.length > total) text = text.slice(0, Math.max(0, total - offset));
    return { text, total };
  }

  /**
   * Search the whole file in chunks. Matches that straddle a chunk boundary are kept by carrying
   * the tail of the previous decode into the next one; hits stream out chunk by chunk.
   */
  async find(
    query: string,
    opts: FindOptions,
    emit: FindBatch,
    cancelled: () => boolean,
  ): Promise<{ count: number; truncated: boolean }> {
    const needle = opts.caseSensitive ? query : query.toLowerCase();
    if (!needle) return { count: 0, truncated: false };

    const decoder = new TextDecoder(this.encoding);
    const overlap = needle.length + 1;
    let carry = "";
    // Absolute character offset of buf[0]; carry text starts before `base` of the decoded chunk.
    let base = 0;
    let line = 0;
    let lineStart = 0;
    // Absolute offset already scanned for newlines; the carry is never counted twice.
    let countedThrough = 0;
    let lastStart = -1;
    let count = 0;
    let truncated = false;

    for (let k = 0; ; k++) {
      if (this.disposed || cancelled()) return { count, truncated: false };
      const chunk = await this.readChunk(k);
      if (!chunk) break;
      // A newer find may have started while this one waited on a read; stop before scanning it.
      if (this.disposed || cancelled()) return { count, truncated: false };
      const eof = this.size >= 0 ? k * TEXT_CHUNK + chunk.length >= this.size : this.ended;
      const decoded = decoder.decode(chunk, { stream: !eof });
      const buf = carry + decoded;
      const hay = opts.caseSensitive ? buf : buf.toLowerCase();
      const batch: FindHit[] = [];

      const countNewlines = (limit: number): void => {
        const from = Math.max(0, countedThrough - base);
        const to = Math.min(buf.length, limit - base);
        for (let i = from; i < to; i++) {
          if (buf.charCodeAt(i) === 10) {
            line++;
            lineStart = base + i + 1;
          }
        }
        countedThrough = base + Math.max(from, to);
      };

      // Hits starting before this were fully scannable from the carried text; rescanning them
      // would either duplicate them or re-test a whole-word boundary without its previous char.
      let searchPos = Math.max(0, carry.length - needle.length);

      while (searchPos + needle.length <= hay.length) {
        const idx = hay.indexOf(needle, searchPos);
        if (idx === -1) break;
        const end = idx + needle.length;
        searchPos = end;
        const abs = base + idx;
        if (abs <= lastStart) continue;

        countNewlines(abs);

        if (opts.wholeWord) {
          const prev = idx > 0 ? (buf[idx - 1] ?? "") : "";
          const next = end < buf.length ? (buf[end] ?? "") : "";
          if (idx > 0 && WORD_CHAR.test(prev)) continue;
          if (end === buf.length && !eof) continue; // the next chunk decides the end boundary
          if (next && WORD_CHAR.test(next)) continue;
        }

        batch.push({ line, col: abs - lineStart + 1, length: query.length });
        count++;
        lastStart = abs;
        if (count >= MAX_FIND_HITS) {
          truncated = true;
          break;
        }
      }

      if (batch.length > 0) emit(batch);
      if (truncated || this.disposed || cancelled()) return { count, truncated };

      countNewlines(base + buf.length);
      if (eof) break;
      const keep = Math.min(overlap, buf.length);
      carry = buf.slice(buf.length - keep);
      base += buf.length - keep;
    }

    return { count, truncated };
  }

  dispose(): void {
    this.disposed = true;
    this.chunks.clear();
    this.decoded.clear();
  }

  /** The line's byte end; while indexing, the last line stops at the scanned bytes. */
  private lineEnd(line: number): number {
    const next = line + 1 < this.lineCount ? this.starts[line + 1] : undefined;
    return next ?? this.indexedBytes;
  }

  private scan(bytes: Uint8Array, base: number): void {
    // shortcut: lines split on LF only; a classic Mac CR-only file indexes as one long line.
    // Upgrade by scanning CR with a carry flag if such logs become common.
    if (this.encoding === "utf-16le") {
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        if (bytes[i] === 0x0a && bytes[i + 1] === 0x00) this.pushStart(base + i + 2);
      }
    } else if (this.encoding === "utf-16be") {
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        if (bytes[i] === 0x00 && bytes[i + 1] === 0x0a) this.pushStart(base + i + 2);
      }
    } else {
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === 0x0a) this.pushStart(base + i + 1);
      }
    }
  }

  private pushStart(value: number): void {
    if (this.lineCount >= MAX_INDEXED_LINES) {
      this.capped = true;
      return;
    }
    if (this.lineCount >= this.starts.length) {
      const grown = new Float64Array(Math.min(this.starts.length * 2, MAX_INDEXED_LINES));
      grown.set(this.starts);
      this.starts = grown;
    }
    this.starts[this.lineCount++] = value;
  }

  private async readChunk(k: number): Promise<Uint8Array | null> {
    if (this.disposed) return null;
    const cached = this.chunks.get(k);
    if (cached) {
      this.chunks.delete(k);
      this.chunks.set(k, cached);
      return cached;
    }
    const start = k * TEXT_CHUNK;
    if (this.size >= 0 && start >= this.size) return null;
    if (this.ended && start >= this.highWater) return null;
    const end = this.size >= 0 ? Math.min(this.size, start + TEXT_CHUNK) : start + TEXT_CHUNK;
    const bytes = await this.read(start, end);
    if (this.disposed) return null;
    if (bytes.length === 0) {
      this.ended = true;
      return null;
    }
    this.highWater = Math.max(this.highWater, start + bytes.length);
    if (bytes.length < end - start) this.ended = true;
    this.chunks.set(k, bytes);
    if (this.chunks.size > CACHED_CHUNKS) {
      const oldest = this.chunks.keys().next().value;
      if (oldest !== undefined) this.chunks.delete(oldest);
    }
    return bytes;
  }

  private async range(start: number, end: number): Promise<Uint8Array> {
    if (end <= start) return new Uint8Array(0);
    const first = Math.floor(start / TEXT_CHUNK);
    const last = Math.floor((end - 1) / TEXT_CHUNK);
    const parts: Uint8Array[] = [];
    let total = 0;

    for (let k = first; k <= last; k++) {
      const chunk = await this.readChunk(k);
      if (!chunk) break;
      const chunkStart = k * TEXT_CHUNK;
      const from = Math.max(start, chunkStart) - chunkStart;
      const to = Math.min(end, chunkStart + chunk.length) - chunkStart;
      if (to > from) {
        const part = chunk.subarray(from, to);
        parts.push(part);
        total += part.length;
      }
      if (chunk.length < TEXT_CHUNK) break;
    }

    const only = parts[0];
    if (parts.length === 1 && only) return only;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}
