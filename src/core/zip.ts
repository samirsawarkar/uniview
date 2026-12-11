import { Inflate } from "fflate";
import { CorruptFileError } from "./errors";

export interface ZipEntry {
  name: string;
  /** Uncompressed size declared in the central directory (may lie; never trusted for allocation). */
  size: number;
  compressedSize: number;
  isDirectory: boolean;
  /** Compression method from the central directory (0 = stored, 8 = deflate). */
  method: number;
  /** CRC-32 of the uncompressed data, as recorded in the central directory. */
  crc: number;
  /** Last-modified time in epoch milliseconds (local time), or 0 when unset. */
  modified: number;
  /** Offset of this entry's local header within the archive. */
  localOffset: number;
}

/** Most bytes UniView inflates from one archive entry. */
export const MAX_ENTRY_BYTES = 512 * 1024 * 1024;
/** Most bytes one package may inflate in total, however many parts it has (bounds zip-bomb memory). */
export const MAX_PACKAGE_BYTES = 1024 * 1024 * 1024;
/** Most bytes UniView reads for a central directory; a larger one is refused rather than loaded. */
const MAX_CD_BYTES = 64 * 1024 * 1024;
/** Most central-directory entries UniView lists; a hostile archive cannot make the table parse millions. */
export const MAX_ZIP_ENTRIES = 200_000;

/**
 * Most folder levels the archive tree shows. A name with more segments is listed flat in the last
 * shown level instead, so thousands of "a/" segments cannot cost thousands of prefixes.
 */
export const MAX_TREE_DEPTH = 64;
/** Longest entry name the archive table renders; the raw name is kept for extraction. */
export const MAX_SHOWN_NAME = 4096;

/** Clip a name for display, keeping the raw name for extraction. */
export function clipName(name: string): string {
  return name.length > MAX_SHOWN_NAME ? `${name.slice(0, MAX_SHOWN_NAME)}\u2026` : name;
}

/**
 * Split a name into at most `max` segments. `split` with a limit stops at the last piece, so a
 * 60 KB hostile name costs its first `max` segments instead of every prefix of the whole name.
 * `deeper` says the name had segments past the cap.
 */
function cappedSegments(name: string, max: number): { parts: string[]; deeper: boolean } {
  const parts = name.split("/", max + 1);
  const deeper = parts.length > max;
  if (deeper) parts.pop();
  return { parts: parts.filter(Boolean), deeper };
}

/** Folder paths from the archive root down to `path`, stopping at MAX_TREE_DEPTH levels. */
export function folderChain(path: string): string[] {
  const out: string[] = [];
  let p = "";
  for (const part of cappedSegments(path, MAX_TREE_DEPTH).parts) {
    p = p ? `${p}/${part}` : part;
    out.push(p);
  }
  return out;
}

/**
 * The folder a file name is listed in once MAX_TREE_DEPTH applies. `flattened` names sit deeper
 * than the tree, so the table shows the whole name instead of a leaf.
 */
export function folderOfName(name: string): { folder: string; flattened: boolean } {
  const { parts, deeper } = cappedSegments(name, MAX_TREE_DEPTH + 1);
  const depth = parts.length - 1;
  const shown = Math.max(0, Math.min(depth, MAX_TREE_DEPTH));
  return { folder: parts.slice(0, shown).join("/"), flattened: deeper || depth > MAX_TREE_DEPTH };
}

/** Everything the archive's folder tree needs, built in one pass over the entries. */
export interface ZipFolderTree {
  /** Shown folders by path from the archive root. */
  folders: Set<string>;
  /** Direct child folders per parent path ("" is the archive root), sorted by leaf name. */
  children: Map<string, string[]>;
  /** Files at or under each shown folder; a deeper folder is folded into the last shown level. */
  counts: Map<string, number>;
  /** Files in the archive. */
  files: number;
}

/**
 * Build the folder tree, its child lists and its rolled-up file counts in a single linear pass.
 * Each name is split once and walked once, so cost is bounded by the entries, not by the square of
 * a hostile name's length.
 */
export function buildZipFolderTree(entries: readonly ZipEntry[]): ZipFolderTree {
  const folders = new Set<string>();
  const children = new Map<string, string[]>();
  const counts = new Map<string, number>();
  const chain: string[] = [];
  let files = 0;
  for (const entry of entries) {
    if (!entry.isDirectory) files++;
    const { parts } = cappedSegments(entry.name, MAX_TREE_DEPTH + 1);
    const levels = Math.min(entry.isDirectory ? parts.length : parts.length - 1, MAX_TREE_DEPTH);
    chain.length = 0;
    let path = "";
    for (let i = 0; i < levels; i++) {
      path = path ? `${path}/${parts[i]}` : parts[i]!;
      const parent = i ? chain[i - 1]! : "";
      if (!folders.has(path)) {
        folders.add(path);
        const list = children.get(parent);
        if (list) list.push(path);
        else children.set(parent, [path]);
      }
      chain.push(path);
    }
    if (entry.isDirectory) continue;
    for (const folder of chain) counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  for (const list of children.values()) {
    list.sort((a, b) => leafName(a).localeCompare(leafName(b), undefined, { numeric: true, sensitivity: "base" }));
  }
  return { folders, children, counts, files };
}

/** Last segment of a path. */
function leafName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function asBytes(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

const utf8 = new TextDecoder("utf-8");
const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const cp437 = new TextDecoder("latin1");

/** DOS date and time fields to epoch milliseconds in local time; 0 when the date is unset. */
export function dosDateTime(time: number, date: number): number {
  const month = ((date >> 5) & 0xf) - 1;
  const day = date & 0x1f;
  if (month < 0 || day === 0) return 0;
  return new Date(1980 + (date >> 9), month, day, time >> 11, (time >> 5) & 0x3f, (time & 0x1f) * 2).getTime();
}

/** Format a modified time for the table; empty when the archive did not record one. */
export function formatZipDate(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Everything the archive table shows, read without inflating. */
export interface ZipListing {
  entries: ZipEntry[];
  /** Archive comment from the end-of-central-directory record, when present. */
  comment: string;
  /** Records in the central directory when only the first MAX_ZIP_ENTRIES were listed. */
  totalEntries?: number;
}

interface EocdInfo {
  count: number;
  cdSize: number;
  cdOffset: number;
  comment: string;
  /** Absolute offset of the ZIP64 end record, when the classic fields are saturated. */
  zip64: number | null;
}

function decodeComment(raw: Uint8Array): string {
  try {
    return utf8Fatal.decode(raw);
  } catch {
    return cp437.decode(raw);
  }
}

/** Find the end-of-central-directory record in the last 64 KB of the buffer. */
function locateEocd(b: Uint8Array): EocdInfo {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new CorruptFileError("This archive could not be read: no end-of-central-directory record.");
  const count = v.getUint16(eocd + 10, true);
  const cdSize = v.getUint32(eocd + 12, true);
  const cdOffset = v.getUint32(eocd + 16, true);
  const commentLen = Math.min(v.getUint16(eocd + 20, true), Math.max(0, b.length - eocd - 22));
  const comment = commentLen ? decodeComment(b.subarray(eocd + 22, eocd + 22 + commentLen)) : "";
  let zip64: number | null = null;
  // ZIP64: the locator sits just before the classic record.
  if (
    (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) &&
    eocd >= 20 &&
    v.getUint32(eocd - 20, true) === 0x07064b50
  ) {
    zip64 = Number(v.getBigUint64(eocd - 12, true));
  }
  return { count, cdSize, cdOffset, comment, zip64 };
}

function zip64Values(v: DataView, at: number): { count: number; cdSize: number; cdOffset: number } {
  if (at < 0 || at + 56 > v.byteLength || v.getUint32(at, true) !== 0x06064b50) {
    throw new CorruptFileError("This archive's ZIP64 record is damaged.");
  }
  return {
    count: Number(v.getBigUint64(at + 32, true)),
    cdSize: Number(v.getBigUint64(at + 40, true)),
    cdOffset: Number(v.getBigUint64(at + 48, true)),
  };
}

/**
 * Parse central-directory records. Each name appears once (the first entry wins), so duplicate
 * entries cannot be used to inflate the same budget twice. Stops at MAX_ZIP_ENTRIES.
 */
function parseCentralDirectory(cd: Uint8Array, count: number, maxEntries = MAX_ZIP_ENTRIES): ZipEntry[] {
  const v = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const out: ZipEntry[] = [];
  const seen = new Set<string>();
  let p = 0;
  const limit = Math.min(count, maxEntries);
  for (let n = 0; n < limit; n++) {
    if (p + 46 > cd.length || v.getUint32(p, true) !== 0x02014b50) throw new CorruptFileError("This archive's file list is damaged.");
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const modified = dosDateTime(v.getUint16(p + 12, true), v.getUint16(p + 14, true));
    const crc = v.getUint32(p + 16, true);
    let compressedSize = v.getUint32(p + 20, true);
    let size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    let localOffset = v.getUint32(p + 42, true);
    if (p + 46 + nameLen + extraLen > cd.length) throw new CorruptFileError("This archive's file list is damaged.");
    const rawName = cd.subarray(p + 46, p + 46 + nameLen);
    const name = (flags & 0x800 ? utf8 : cp437).decode(rawName);
    // ZIP64 extended information extra field.
    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = v.getUint16(e, true);
      const len = v.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff && q + 8 <= e + 4 + len) { size = Number(v.getBigUint64(q, true)); q += 8; }
        if (compressedSize === 0xffffffff && q + 8 <= e + 4 + len) { compressedSize = Number(v.getBigUint64(q, true)); q += 8; }
        if (localOffset === 0xffffffff && q + 8 <= e + 4 + len) { localOffset = Number(v.getBigUint64(q, true)); }
      }
      e += 4 + len;
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push({ name, size, compressedSize, isDirectory: name.endsWith("/"), method, crc, modified, localOffset });
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Parse an in-memory archive's central directory, never inflating anything. */
function listingOf(b: Uint8Array, maxEntries = MAX_ZIP_ENTRIES): ZipListing {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const info = locateEocd(b);
  let { count, cdSize, cdOffset } = info;
  if (info.zip64 !== null) ({ count, cdSize, cdOffset } = zip64Values(v, info.zip64));
  if (cdOffset + cdSize > b.length) throw new CorruptFileError("This archive is truncated: its file list lies past the end of the file.");
  return {
    entries: parseCentralDirectory(b.subarray(cdOffset, cdOffset + cdSize), count, maxEntries),
    comment: info.comment,
    ...(count > maxEntries ? { totalEntries: count } : {}),
  };
}

/** List entries from the central directory without inflating anything. */
export function readZipListing(data: ArrayBuffer | Uint8Array): ZipListing {
  return listingOf(asBytes(data));
}

/** List entries from the central directory without inflating anything. */
export function listZip(data: ArrayBuffer | Uint8Array): ZipEntry[] {
  return listingOf(asBytes(data)).entries;
}

/** The part of a FileSource that reading an archive by range needs. */
export interface ZipRangeSource {
  size: number;
  readRange(start: number, end: number, signal?: AbortSignal): Promise<ArrayBuffer>;
}

async function readCentralDirectoryFromSource(
  source: ZipRangeSource,
  signal?: AbortSignal,
): Promise<{ cd: Uint8Array; count: number; comment: string }> {
  if (!(source.size >= 22)) throw new CorruptFileError("This archive could not be read: no end-of-central-directory record.");
  const tailStart = Math.max(0, source.size - (22 + 65535));
  const tail = new Uint8Array(await source.readRange(tailStart, source.size, signal));
  const info = locateEocd(tail);
  let { count, cdSize, cdOffset } = info;
  if (info.zip64 !== null) {
    if (!Number.isSafeInteger(info.zip64) || info.zip64 < 0 || info.zip64 + 56 > source.size) {
      throw new CorruptFileError("This archive's ZIP64 record is damaged.");
    }
    const inTail = info.zip64 >= tailStart;
    const rec = inTail
      ? tail.subarray(info.zip64 - tailStart, info.zip64 - tailStart + 56)
      : new Uint8Array(await source.readRange(info.zip64, info.zip64 + 56, signal));
    ({ count, cdSize, cdOffset } = zip64Values(new DataView(rec.buffer, rec.byteOffset, rec.byteLength), 0));
  }
  if (cdSize > MAX_CD_BYTES) throw new CorruptFileError("This archive's file list is too large for UniView to read.");
  if (cdOffset + cdSize > source.size) throw new CorruptFileError("This archive is truncated: its file list lies past the end of the file.");
  const cd =
    cdOffset >= tailStart
      ? tail.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize)
      : new Uint8Array(await source.readRange(cdOffset, cdOffset + cdSize, signal));
  return { cd, count, comment: info.comment };
}

/**
 * Read only the end of a file and its central directory, so a 5 GB archive lists instantly.
 * `source.size` must be known; callers fall back to `readZipListing` when the shell cannot tell.
 */
export async function readZipListingFromSource(source: ZipRangeSource, signal?: AbortSignal): Promise<ZipListing> {
  const { cd, count, comment } = await readCentralDirectoryFromSource(source, signal);
  return {
    entries: parseCentralDirectory(cd, count),
    comment,
    ...(count > MAX_ZIP_ENTRIES ? { totalEntries: count } : {}),
  };
}

/**
 * Read every entry name from the central directory (bounded by `MAX_CD_BYTES`, no `MAX_ZIP_ENTRIES` cap
 * and no inflation), so container classification sees markers even in huge archives.
 */
export async function readZipEntryNamesFromSource(source: ZipRangeSource, signal?: AbortSignal): Promise<string[]> {
  const { cd, count } = await readCentralDirectoryFromSource(source, signal);
  const v = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const names: string[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.length || v.getUint32(p, true) !== 0x02014b50) throw new CorruptFileError("This archive's file list is damaged.");
    const flags = v.getUint16(p + 8, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    if (p + 46 + nameLen + extraLen > cd.length) throw new CorruptFileError("This archive's file list is damaged.");
    names.push((flags & 0x800 ? utf8 : cp437).decode(cd.subarray(p + 46, p + 46 + nameLen)));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/** The compressed bytes of an entry, located through its local header. */
function compressedData(b: Uint8Array, e: ZipEntry): Uint8Array {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const p = e.localOffset;
  if (p + 30 > b.length || v.getUint32(p, true) !== 0x04034b50) throw new CorruptFileError(`"${e.name}" is damaged in this archive.`);
  const start = p + 30 + v.getUint16(p + 26, true) + v.getUint16(p + 28, true);
  const end = start + e.compressedSize;
  if (end > b.length) throw new CorruptFileError(`"${e.name}" is truncated in this archive.`);
  return b.subarray(start, end);
}

/**
 * Inflate one entry from its compressed bytes, counting real output bytes as they are produced
 * and stopping at `limit`. Declared sizes are never trusted: an entry that produces more than it
 * declares is refused.
 */
function inflateData(data: Uint8Array, e: ZipEntry, limit: number, keep: boolean): { bytes?: Uint8Array; length: number } {
  const tooBig = () => new CorruptFileError(`"${e.name}" expands to more than ${Math.round(limit / 1048576)} MB, so UniView stopped reading it.`);
  const mismatch = () => new CorruptFileError(`"${e.name}" is larger than this archive says it is, so UniView will not trust it.`);
  if (e.method === 0) {
    if (data.length > limit) throw tooBig();
    if (data.length !== e.size) throw mismatch();
    return { bytes: keep ? data.slice() : undefined, length: data.length };
  }
  if (e.method !== 8) throw new CorruptFileError(`"${e.name}" uses a compression method UniView does not support (${e.method}).`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const inflater = new Inflate((chunk) => {
    total += chunk.length;
    if (total > limit) throw tooBig();
    if (total > e.size) throw mismatch();
    if (keep) chunks.push(chunk);
  });
  const STEP = 64 * 1024;
  try {
    for (let off = 0; off < data.length; off += STEP) inflater.push(data.subarray(off, off + STEP), off + STEP >= data.length);
    if (data.length === 0) inflater.push(new Uint8Array(0), true);
  } catch (err) {
    if (err instanceof CorruptFileError) throw err;
    throw new CorruptFileError(`"${e.name}" could not be decompressed: ${(err as Error).message}`);
  }
  if (!keep) return { length: total };
  if (chunks.length === 1) return { bytes: chunks[0]!, length: total };
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return { bytes: out, length: total };
}

function inflateEntry(b: Uint8Array, e: ZipEntry, limit: number, keep: boolean): { bytes?: Uint8Array; length: number } {
  if (e.isDirectory) return { bytes: keep ? new Uint8Array(0) : undefined, length: 0 };
  return inflateData(compressedData(b, e), e, limit, keep);
}

/** Read selected entries, with the per-entry limit and a shared total budget. */
export function readZipEntries(
  data: ArrayBuffer | Uint8Array,
  want: (name: string) => boolean,
  budget = MAX_PACKAGE_BYTES,
): Map<string, Uint8Array> {
  const b = asBytes(data);
  const out = new Map<string, Uint8Array>();
  let used = 0;
  for (const e of listingOf(b).entries) {
    if (!want(e.name)) continue;
    const r = inflateEntry(b, e, Math.min(MAX_ENTRY_BYTES, budget - used), true);
    used += r.length;
    out.set(e.name, r.bytes!);
  }
  return out;
}

/** Read one entry by range: its local header plus its compressed bytes, never the whole file. */
export async function readZipEntryFromSource(
  source: ZipRangeSource,
  entry: ZipEntry,
  budget = MAX_ENTRY_BYTES,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (entry.isDirectory) return new Uint8Array(0);
  if (entry.localOffset < 0 || entry.localOffset + 30 > source.size) throw new CorruptFileError(`"${entry.name}" is damaged in this archive.`);
  if (entry.compressedSize > MAX_ENTRY_BYTES) throw new CorruptFileError(`"${entry.name}" is too large to read in one piece.`);
  const head = new Uint8Array(await source.readRange(entry.localOffset, entry.localOffset + 30, signal));
  if (head.length < 30) throw new CorruptFileError(`"${entry.name}" is damaged in this archive.`);
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (v.getUint32(0, true) !== 0x04034b50) throw new CorruptFileError(`"${entry.name}" is damaged in this archive.`);
  const start = entry.localOffset + 30 + v.getUint16(26, true) + v.getUint16(28, true);
  if (start + entry.compressedSize > source.size) throw new CorruptFileError(`"${entry.name}" is truncated in this archive.`);
  const data = new Uint8Array(await source.readRange(start, start + entry.compressedSize, signal));
  return inflateData(data, entry, budget, true).bytes!;
}

/** Read several entries by range under one shared budget, so one open cannot multiply the package limit. */
export async function readZipEntriesFromSource(
  source: ZipRangeSource,
  entries: ZipEntry[],
  budget = MAX_PACKAGE_BYTES,
  signal?: AbortSignal,
): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  let used = 0;
  for (const entry of entries) {
    const remaining = budget - used;
    if (remaining <= 0) {
      throw new CorruptFileError(`This file expands to more than ${Math.round(budget / 1048576)} MB of content, so UniView stopped reading it.`);
    }
    const bytes = await readZipEntryFromSource(source, entry, Math.min(MAX_ENTRY_BYTES, remaining), signal);
    used += bytes.length;
    out.set(entry.name, bytes);
  }
  return out;
}

/**
 * Inflate every entry without keeping the output, to prove an archive stays within `budget`
 * before handing it to a library (docx-preview, SheetJS) that would inflate it unchecked.
 */
export function assertZipWithinBudget(data: ArrayBuffer | Uint8Array, budget = MAX_PACKAGE_BYTES): number {
  const b = asBytes(data);
  let used = 0;
  for (const e of listingOf(b, Infinity).entries) used += inflateEntry(b, e, Math.min(MAX_ENTRY_BYTES, budget - used), false).length;
  return used;
}

/** An in-memory view over a ZIP package, with lazy, cached part reads under a total budget. */
export class ZipPackage {
  private readonly bytes: Uint8Array;
  private readonly byName = new Map<string, ZipEntry>();
  private readonly cache = new Map<string, Uint8Array>();
  private inflated = 0;
  readonly entries: ZipEntry[];

  constructor(data: ArrayBuffer | Uint8Array, private readonly budget = MAX_PACKAGE_BYTES) {
    this.bytes = asBytes(data);
    this.entries = listingOf(this.bytes).entries;
    for (const e of this.entries) this.byName.set(e.name, e);
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  /** Case-insensitive lookup; OOXML part names are case-insensitive by spec. */
  resolve(name: string): string | undefined {
    if (this.byName.has(name)) return name;
    const lower = name.toLowerCase();
    for (const n of this.byName.keys()) if (n.toLowerCase() === lower) return n;
    return undefined;
  }

  bytesOf(name: string): Uint8Array | undefined {
    const real = this.resolve(name);
    if (!real) return undefined;
    const hit = this.cache.get(real);
    if (hit) return hit;
    const remaining = this.budget - this.inflated;
    if (remaining <= 0) throw new CorruptFileError(`This file expands to more than ${Math.round(this.budget / 1048576)} MB of content, so UniView stopped reading it.`);
    const r = inflateEntry(this.bytes, this.byName.get(real)!, Math.min(MAX_ENTRY_BYTES, remaining), true);
    this.inflated += r.length;
    this.cache.set(real, r.bytes!);
    return r.bytes;
  }

  text(name: string): string | undefined {
    const b = this.bytesOf(name);
    return b ? decodeText(b) : undefined;
  }
}

/** Decode bytes to text, honouring a UTF-8/UTF-16 byte order mark and falling back to Windows-1252. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Resolve a relative OPC/EPUB target against the directory of a source part. */
export function resolvePath(fromPart: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const base = fromPart.includes("/") ? fromPart.slice(0, fromPart.lastIndexOf("/") + 1) : "";
  const parts = (base + target).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  let joined = out.join("/");
  const hash = joined.indexOf("#");
  if (hash >= 0) joined = joined.slice(0, hash);
  try {
    return decodeURIComponent(joined);
  } catch {
    return joined;
  }
}
