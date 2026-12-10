// Reads what a font viewer needs out of an OpenType/TrueType file: names, metrics, axes, features and
// Unicode coverage. Pure byte work — no DOM, no dependency, and nothing here throws on a bad file.

export type FontFormat = "TrueType" | "OpenType" | "WOFF" | "WOFF2" | "Collection";

export interface FontName {
  family: string;
  subfamily: string;
  fullName: string;
  postScriptName: string;
  version: string;
  copyright: string;
  trademark: string;
  manufacturer: string;
  designer: string;
  description: string;
  licence: string;
  licenceUrl: string;
  vendorUrl: string;
  designerUrl: string;
  uniqueId: string;
}

export interface FontAxis {
  tag: string;
  name: string;
  min: number;
  default: number;
  max: number;
}

export interface FontInstance {
  name: string;
  coordinates: Record<string, number>;
}

export interface CoveredBlock {
  /** Unicode block name, or a `U+XXXX–U+YYYY` range when no block covers it. */
  name: string;
  start: number;
  end: number;
  count: number;
}

export interface FontInfo {
  valid: boolean;
  /** Some table ran past the end of the file; what was read is still usable. */
  truncated: boolean;
  format: FontFormat;
  faceCount: number;
  names: FontName;
  unitsPerEm: number;
  glyphCount: number;
  weightClass: number;
  widthClass: number;
  capHeight: number;
  xHeight: number;
  fsType: number;
  embedding: string;
  isVariable: boolean;
  axes: FontAxis[];
  instances: FontInstance[];
  features: string[];
  codepoints: number[];
  blocks: CoveredBlock[];
  hasLatin: boolean;
  /** Something worth telling the reader, e.g. why metadata is missing. */
  note: string;
}

const EMPTY_NAMES: FontName = {
  family: "",
  subfamily: "",
  fullName: "",
  postScriptName: "",
  version: "",
  copyright: "",
  trademark: "",
  manufacturer: "",
  designer: "",
  description: "",
  licence: "",
  licenceUrl: "",
  vendorUrl: "",
  designerUrl: "",
  uniqueId: "",
};

export function blankFontInfo(): FontInfo {
  return {
    valid: false,
    truncated: false,
    format: "TrueType",
    faceCount: 1,
    names: { ...EMPTY_NAMES },
    unitsPerEm: 0,
    glyphCount: 0,
    weightClass: 0,
    widthClass: 0,
    capHeight: 0,
    xHeight: 0,
    fsType: 0,
    embedding: embeddingLabel(0),
    isVariable: false,
    axes: [],
    instances: [],
    features: [],
    codepoints: [],
    blocks: [],
    hasLatin: false,
    note: "",
  };
}

// ---------------------------------------------------------------- reading helpers

class Reader {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  truncated = false;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  has(offset: number, size = 1): boolean {
    return offset >= 0 && offset + size <= this.bytes.length;
  }

  u8(offset: number): number {
    return this.has(offset) ? this.bytes[offset]! : 0;
  }

  u16(offset: number): number {
    return this.has(offset, 2) ? this.view.getUint16(offset) : 0;
  }

  i16(offset: number): number {
    return this.has(offset, 2) ? this.view.getInt16(offset) : 0;
  }

  u32(offset: number): number {
    return this.has(offset, 4) ? this.view.getUint32(offset) : 0;
  }

  i32(offset: number): number {
    return this.has(offset, 4) ? this.view.getInt32(offset) : 0;
  }

  tag(offset: number): string {
    if (!this.has(offset, 4)) return "";
    return String.fromCharCode(this.bytes[offset]!, this.bytes[offset + 1]!, this.bytes[offset + 2]!, this.bytes[offset + 3]!);
  }

  fixed(offset: number): number {
    return Math.round((this.i32(offset) / 0x10000) * 1000) / 1000;
  }
}

const tagBytes = (tag: string): Uint8Array => {
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) out[i] = tag.charCodeAt(i) || 0x20;
  return out;
};

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

// ---------------------------------------------------------------- containers

const WOFF2_NOTE =
  "WOFF2 keeps its tables Brotli-compressed and this browser has no Brotli decoder here, so the metadata and character map are unavailable. The preview still works.";

const WOFF_NOTE = "This WOFF file could not be decompressed here, so the metadata and character map are unavailable. The preview still works.";

const SFNT_VERSIONS = new Set([0x00010000, 0x74727565, 0x4f54544f, 0x00020000]);

/** Hard ceilings on WOFF decompression, so a small compressed bomb cannot exhaust memory. */
const MAX_WOFF_TABLE = 64 * 1024 * 1024;
const MAX_WOFF_TOTAL = 256 * 1024 * 1024;

export async function parseFontInfo(bytes: Uint8Array, faceIndex = 0): Promise<FontInfo> {
  const reader = new Reader(bytes);
  const signature = reader.tag(0);

  if (signature === "wOF2") {
    const info = blankFontInfo();
    info.valid = true;
    info.format = "WOFF2";
    info.note = WOFF2_NOTE;
    return info;
  }

  if (signature === "wOFF") {
    const info = blankFontInfo();
    info.valid = true;
    info.format = "WOFF";
    const sfnt = await woffToSfnt(bytes);
    if (!sfnt) {
      info.note = WOFF_NOTE;
      return info;
    }
    return readSfnt(sfnt, faceIndex, info);
  }

  return readSfnt(bytes, faceIndex, blankFontInfo());
}

async function inflate(data: Uint8Array<ArrayBuffer>, limit: number): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== "function") return null;
  try {
    // Straight through the streams rather than Blob().stream(), which older DOM shims lack.
    const stream = new DecompressionStream("deflate");
    const writer = stream.writable.getWriter();
    writer.write(data).then(
      () => writer.close(),
      () => {},
    );
    const reader = stream.readable.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.length;
        if (total > limit) {
          // A table that inflates past its declared length is a bomb, not a font.
          await reader.cancel().catch(() => {});
          return null;
        }
        parts.push(value);
      }
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  } catch {
    return null;
  }
}

async function woffToSfnt(bytes: Uint8Array): Promise<Uint8Array | null> {
  const reader = new Reader(bytes);
  if (bytes.length < 44) return null;
  const flavor = reader.u32(4);
  const count = reader.u16(12);
  if (!count || count > 0x400 || !SFNT_VERSIONS.has(flavor)) return null;

  const tables: Table[] = [];
  let declared = 0;
  for (let i = 0; i < count; i++) {
    const record = 44 + i * 20;
    if (!reader.has(record, 20)) return null;
    const tag = reader.tag(record);
    const offset = reader.u32(record + 4);
    const compressedLength = reader.u32(record + 8);
    const originalLength = reader.u32(record + 12);
    const checksum = reader.u32(record + 16);
    if (!tag || !reader.has(offset, compressedLength) || originalLength > MAX_WOFF_TABLE) return null;
    declared += originalLength;
    if (declared > MAX_WOFF_TOTAL) return null;
    let data: Uint8Array;
    if (compressedLength === originalLength) {
      data = bytes.subarray(offset, offset + originalLength);
    } else {
      const inflated = await inflate(new Uint8Array(bytes.subarray(offset, offset + compressedLength)), originalLength);
      if (!inflated || inflated.length < originalLength) return null;
      data = inflated.subarray(0, originalLength);
    }
    tables.push({ tag, checksum, data });
  }
  return assembleSfnt(flavor, tables);
}

interface Table {
  tag: string;
  checksum?: number;
  data: Uint8Array;
}

function assembleSfnt(flavor: number, tables: Table[]): Uint8Array {
  const sorted = [...tables].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  const count = sorted.length;
  let size = 12 + count * 16;
  const offsets = sorted.map((table) => {
    const offset = size;
    size += (table.data.length + 3) & ~3;
    return offset;
  });
  const out = new Uint8Array(size);
  const dv = view(out);
  dv.setUint32(0, flavor);
  dv.setUint16(4, count);
  const power = 2 ** Math.floor(Math.log2(count));
  dv.setUint16(6, power * 16);
  dv.setUint16(8, Math.log2(power));
  dv.setUint16(10, count * 16 - power * 16);
  sorted.forEach((table, i) => {
    const record = 12 + i * 16;
    out.set(tagBytes(table.tag), record);
    dv.setUint32(record + 4, table.checksum ?? 0);
    dv.setUint32(record + 8, offsets[i]!);
    dv.setUint32(record + 12, table.data.length);
    out.set(table.data, offsets[i]!);
  });
  return out;
}

/** Pull one face out of a .ttc/.otc into a standalone sfnt, so it can be handed to FontFace. */
export function extractFace(bytes: Uint8Array, faceIndex: number): Uint8Array {
  const reader = new Reader(bytes);
  if (reader.tag(0) !== "ttcf" || bytes.length < 12) return bytes;
  const count = reader.u32(8);
  if (!count || count > 0x1000) return bytes;
  const index = Math.min(Math.max(faceIndex, 0), count - 1);
  const base = reader.u32(12 + index * 4);
  if (!reader.has(base, 12)) return bytes;
  const flavor = reader.u32(base);
  const numTables = reader.u16(base + 4);
  if (!SFNT_VERSIONS.has(flavor) || !numTables || numTables > 0x400) return bytes;

  const tables: Table[] = [];
  for (let i = 0; i < numTables; i++) {
    const record = base + 12 + i * 16;
    if (!reader.has(record, 16)) return bytes;
    const tag = reader.tag(record);
    const offset = reader.u32(record + 8);
    const length = reader.u32(record + 12);
    if (!tag || !reader.has(offset, length)) return bytes;
    tables.push({ tag, checksum: reader.u32(record + 4), data: bytes.subarray(offset, offset + length) });
  }
  return assembleSfnt(flavor, tables);
}

// ---------------------------------------------------------------- sfnt tables

function readSfnt(bytes: Uint8Array, faceIndex: number, info: FontInfo): FontInfo {
  const reader = new Reader(bytes);
  let base = 0;

  if (reader.tag(0) === "ttcf") {
    const faceCount = reader.u32(8);
    if (!faceCount || faceCount > 0x1000) return info;
    info.format = "Collection";
    info.faceCount = faceCount;
    const index = Math.min(Math.max(faceIndex, 0), faceCount - 1);
    base = reader.u32(12 + index * 4);
    if (!reader.has(base, 12)) {
      info.truncated = true;
      return info;
    }
  }

  const flavor = reader.u32(base);
  if (!SFNT_VERSIONS.has(flavor)) return info;
  const numTables = reader.u16(base + 4);
  if (!numTables || numTables > 0x400) return info;

  info.valid = true;
  if (info.format !== "Collection" && info.format !== "WOFF") info.format = flavor === 0x4f54544f ? "OpenType" : "TrueType";

  const tables = new Map<string, { offset: number; length: number }>();
  for (let i = 0; i < numTables; i++) {
    const record = base + 12 + i * 16;
    if (!reader.has(record, 16)) {
      info.truncated = true;
      break;
    }
    const tag = reader.tag(record);
    const offset = reader.u32(record + 8);
    const length = reader.u32(record + 12);
    if (!reader.has(offset, length)) info.truncated = true;
    if (tag) tables.set(tag, { offset, length });
  }

  const table = (tag: string) => tables.get(tag);
  const namesById = new Map<number, string>();

  const head = table("head");
  if (head) info.unitsPerEm = reader.u16(head.offset + 18);

  const maxp = table("maxp");
  if (maxp) info.glyphCount = reader.u16(maxp.offset + 4);

  const os2 = table("OS/2");
  if (os2) {
    info.weightClass = reader.u16(os2.offset + 4);
    info.widthClass = reader.u16(os2.offset + 6);
    info.fsType = reader.u16(os2.offset + 8);
    info.embedding = embeddingLabel(info.fsType);
    if (reader.u16(os2.offset) >= 2) {
      info.xHeight = Math.max(0, reader.i16(os2.offset + 86));
      info.capHeight = Math.max(0, reader.i16(os2.offset + 88));
    }
  }

  const name = table("name");
  if (name) readNames(reader, name.offset, info, namesById);
  if (!info.names.fullName) info.names.fullName = [info.names.family, info.names.subfamily].filter(Boolean).join(" ");

  const cmap = table("cmap");
  if (cmap) {
    info.codepoints = readCmap(reader, cmap.offset, info);
    info.blocks = coverBlocks(info.codepoints);
    info.hasLatin = info.codepoints.includes(0x41) || info.codepoints.includes(0x61);
  }

  const features: string[] = [];
  for (const tag of ["GSUB", "GPOS"]) {
    const layout = table(tag);
    if (layout) readFeatures(reader, layout.offset, layout.length, features);
  }
  info.features = features;

  const fvar = table("fvar");
  if (fvar) readFvar(reader, fvar.offset, namesById, info);

  info.truncated = info.truncated || reader.truncated;
  return info;
}

const NAME_IDS: { key: keyof FontName; id: number }[] = [
  { key: "copyright", id: 0 },
  { key: "family", id: 1 },
  { key: "subfamily", id: 2 },
  { key: "uniqueId", id: 3 },
  { key: "fullName", id: 4 },
  { key: "version", id: 5 },
  { key: "postScriptName", id: 6 },
  { key: "trademark", id: 7 },
  { key: "manufacturer", id: 8 },
  { key: "designer", id: 9 },
  { key: "description", id: 10 },
  { key: "vendorUrl", id: 11 },
  { key: "designerUrl", id: 12 },
  { key: "licence", id: 13 },
  { key: "licenceUrl", id: 14 },
];

function decodeName(bytes: Uint8Array, platform: number, start: number, length: number): string {
  const slice = bytes.subarray(start, start + length);
  if (platform === 3 || platform === 0) {
    let out = "";
    for (let i = 0; i + 1 < slice.length; i += 2) out += String.fromCharCode((slice[i]! << 8) | slice[i + 1]!);
    return out;
  }
  if (platform === 1) {
    try {
      return new TextDecoder("macintosh").decode(slice);
    } catch {
      // Fall through to Latin-1.
    }
  }
  let out = "";
  for (const byte of slice) out += String.fromCharCode(byte);
  return out;
}

function readNames(reader: Reader, offset: number, info: FontInfo, namesById: Map<number, string>): void {
  const count = reader.u16(offset + 2);
  const stringOffset = reader.u16(offset + 4);
  if (!reader.has(offset + 6, count * 12)) info.truncated = true;
  const best = new Map<number, { score: number; value: string }>();

  for (let i = 0; i < count && i < 0x400; i++) {
    const record = offset + 6 + i * 12;
    if (!reader.has(record, 12)) {
      info.truncated = true;
      break;
    }
    const platform = reader.u16(record);
    const encoding = reader.u16(record + 2);
    const language = reader.u16(record + 4);
    const id = reader.u16(record + 6);
    const length = reader.u16(record + 8);
    const relative = reader.u16(record + 10);
    const start = offset + stringOffset + relative;
    if (!reader.has(start, length)) {
      info.truncated = true;
      continue;
    }
    const value = decodeName(reader.bytes, platform, start, length)
      .replace(/\0/g, "")
      .trim();
    if (!value) continue;
    const score = platform === 3 ? (language === 0x409 ? 6 : 5) : platform === 0 ? 4 : platform === 1 && encoding === 0 ? 3 : 1;
    const previous = best.get(id);
    if (!previous || score > previous.score) best.set(id, { score, value });
    if (!namesById.has(id)) namesById.set(id, value);
  }

  for (const { key, id } of NAME_IDS) {
    const entry = best.get(id);
    if (entry) info.names[key] = entry.value;
  }
}

const MAX_CODEPOINTS = 100_000;
/** Ceilings on how much work a cmap may ask for, so a hostile table cannot hang the tab. */
const MAX_CMAP_WORK = 0x110000;
const MAX_CMAP_SEGMENTS = 8_192;
const MALFORMED_CMAP = "The character map (cmap) is malformed, so the character list is incomplete.";

function readCmap(reader: Reader, offset: number, info: FontInfo): number[] {
  const count = reader.u16(offset + 2);
  if (!reader.has(offset + 4, count * 8)) info.truncated = true;

  let best = -1;
  let bestScore = -1;
  for (let i = 0; i < count && i < 0x100; i++) {
    const record = offset + 4 + i * 8;
    if (!reader.has(record, 8)) break;
    const platform = reader.u16(record);
    const encoding = reader.u16(record + 2);
    const at = offset + reader.u32(record + 4);
    if (!reader.has(at, 4)) continue;
    const format = reader.u16(at);
    const formatScore = format === 12 ? 3 : format === 4 ? 2 : format === 6 ? 1 : 0;
    const platformScore =
      platform === 3 && encoding === 10
        ? 6
        : platform === 0 && encoding >= 4
          ? 5
          : platform === 3 && encoding === 1
            ? 4
            : platform === 0 || (platform === 3 && encoding === 0)
              ? 3
              : platform === 1 && encoding === 0
                ? 1
                : 0;
    const score = platformScore * 10 + formatScore;
    if (score > bestScore) {
      bestScore = score;
      best = at;
    }
  }
  if (best < 0) return [];

  const covered = new Set<number>();
  const add = (codepoint: number) => {
    if (codepoint > 0x10ffff || (codepoint >= 0xd800 && codepoint <= 0xdfff)) return;
    if (covered.size < MAX_CODEPOINTS) covered.add(codepoint);
  };
  // Every segment may cost its whole span, so the spend is counted before the walk.
  let work = 0;
  const budget = (span: number): boolean => {
    if (work + span > MAX_CMAP_WORK) {
      info.note = MALFORMED_CMAP;
      return false;
    }
    work += span;
    return true;
  };

  const format = reader.u16(best);
  if (format === 4) {
    const segX2 = reader.u16(best + 6);
    const claimed = segX2 >> 1;
    if (claimed > MAX_CMAP_SEGMENTS) info.note = MALFORMED_CMAP;
    const segments = Math.min(claimed, MAX_CMAP_SEGMENTS);
    const endCodes = best + 14;
    const startCodes = endCodes + segX2 + 2;
    const deltas = startCodes + segX2;
    const rangeOffsets = deltas + segX2;
    if (!reader.has(rangeOffsets, segX2)) info.truncated = true;
    for (let i = 0; i < segments && covered.size < MAX_CODEPOINTS; i++) {
      const end = reader.u16(endCodes + i * 2);
      const start = reader.u16(startCodes + i * 2);
      if (start > end || start === 0xffff) continue;
      if (!budget(end - start + 1)) break;
      const delta = reader.i16(deltas + i * 2);
      const rangeOffset = reader.u16(rangeOffsets + i * 2);
      for (let codepoint = start; codepoint <= end; codepoint++) {
        let glyph: number;
        if (rangeOffset === 0) {
          glyph = (codepoint + delta) & 0xffff;
        } else {
          const address = rangeOffsets + i * 2 + rangeOffset + (codepoint - start) * 2;
          if (!reader.has(address, 2)) {
            info.truncated = true;
            break;
          }
          glyph = reader.u16(address);
          if (glyph) glyph = (glyph + delta) & 0xffff;
        }
        if (glyph) add(codepoint);
      }
    }
  } else if (format === 12 || format === 13) {
    const groups = reader.u32(best + 12);
    if (!reader.has(best + 16, groups * 12)) info.truncated = true;
    if (groups > MAX_CMAP_SEGMENTS) info.note = MALFORMED_CMAP;
    const total = Math.min(groups, MAX_CMAP_SEGMENTS);
    for (let i = 0; i < total && covered.size < MAX_CODEPOINTS; i++) {
      const group = best + 16 + i * 12;
      if (!reader.has(group, 12)) {
        info.truncated = true;
        break;
      }
      const start = reader.u32(group);
      const end = Math.min(reader.u32(group + 4), 0x10ffff);
      if (start > end) continue;
      if (!budget(end - start + 1)) break;
      for (let codepoint = start; codepoint <= end && covered.size < MAX_CODEPOINTS; codepoint++) add(codepoint);
    }
  } else if (format === 6) {
    const first = reader.u16(best + 6);
    const total = reader.u16(best + 8);
    for (let i = 0; i < total; i++) {
      const address = best + 10 + i * 2;
      if (!reader.has(address, 2)) {
        info.truncated = true;
        break;
      }
      if (reader.u16(address)) add(first + i);
    }
  } else if (format === 0) {
    for (let i = 0; i < 256; i++) if (reader.u8(best + 6 + i)) add(i);
  }

  return [...covered].sort((a, b) => a - b);
}

const AXIS_NAMES: Record<string, string> = {
  wght: "Weight",
  wdth: "Width",
  opsz: "Optical size",
  slnt: "Slant",
  ital: "Italic",
  GRAD: "Grade",
  XOPQ: "Thick stroke",
  YOPQ: "Thin stroke",
  XTRA: "Counter width",
  YTRA: "Counter height",
  YTAS: "Ascender",
  YTDE: "Descender",
  YTLC: "Lowercase height",
  YTUC: "Uppercase height",
  CASL: "Casual",
  CRSV: "Cursive",
  MONO: "Monospace",
  SOFT: "Softness",
  WONK: "Wonky",
  BNCE: "Bounce",
  EDPT: "Extrusion depth",
  INFN: "Informality",
  SPAC: "Spacing",
};

function readFvar(reader: Reader, offset: number, namesById: Map<number, string>, info: FontInfo): void {
  if (reader.u16(offset) !== 1) return;
  const axesOffset = reader.u16(offset + 4);
  const axisCount = reader.u16(offset + 8);
  const axisSize = reader.u16(offset + 10);
  const instanceCount = reader.u16(offset + 12);
  const instanceSize = reader.u16(offset + 14);
  if (!axisCount || axisCount > 64 || axisSize < 20) return;

  const axesAt = offset + axesOffset;
  const axes: FontAxis[] = [];
  for (let i = 0; i < axisCount; i++) {
    const record = axesAt + i * axisSize;
    if (!reader.has(record, 20)) {
      info.truncated = true;
      break;
    }
    const tag = reader.tag(record);
    const nameId = reader.u16(record + 18);
    const min = reader.fixed(record + 4);
    const max = reader.fixed(record + 12);
    if (max <= min) continue;
    axes.push({ tag, name: namesById.get(nameId) || AXIS_NAMES[tag] || tag, min, default: reader.fixed(record + 8), max });
  }
  info.axes = axes;
  info.isVariable = axes.length > 0;
  if (!info.isVariable || instanceSize < 4 + axes.length * 4) return;

  const instancesAt = axesAt + axisCount * axisSize;
  const total = Math.min(instanceCount, 256);
  for (let i = 0; i < total; i++) {
    const record = instancesAt + i * instanceSize;
    if (!reader.has(record, 4 + axes.length * 4)) {
      info.truncated = true;
      break;
    }
    const nameId = reader.u16(record);
    const coordinates: Record<string, number> = {};
    axes.forEach((axis, j) => {
      coordinates[axis.tag] = reader.fixed(record + 4 + j * 4);
    });
    info.instances.push({ name: namesById.get(nameId) || `Instance ${i + 1}`, coordinates });
  }
}

function readFeatures(reader: Reader, offset: number, length: number, features: string[]): void {
  if (reader.u16(offset) !== 1) return;
  const listOffset = reader.u16(offset + 6);
  if (!listOffset) return;
  const list = offset + listOffset;
  // FeatureList has no header of its own: a count, then six bytes per record.
  if (!reader.has(list, 2)) return;
  const count = reader.u16(list);
  if (count > 0x1000) return;
  for (let i = 0; i < count; i++) {
    const record = list + 2 + i * 6;
    if (record + 6 > offset + length || !reader.has(record, 6)) break;
    const tag = reader.tag(record);
    if (/^[A-Za-z0-9]{4}$/.test(tag) && !features.includes(tag)) features.push(tag);
  }
}

// ---------------------------------------------------------------- embedding + samples

export function embeddingLabel(fsType: number): string {
  const base =
    fsType & 0x0002
      ? "Restricted licence: embedding is not allowed"
      : fsType & 0x0004
        ? "Preview and print embedding allowed"
        : fsType & 0x0008
          ? "Editable embedding allowed"
          : "Installable embedding allowed";
  const extras = [fsType & 0x0100 ? "no subsetting" : "", fsType & 0x0200 ? "bitmap embedding only" : ""].filter(Boolean);
  return extras.length ? `${base} · ${extras.join(" · ")}` : base;
}

export interface SamplePreset {
  label: string;
  text: string;
  script: string;
  rtl?: boolean;
}

export const SAMPLE_PRESETS: SamplePreset[] = [
  { label: "Latin", script: "Latin", text: "The quick brown fox jumps over the lazy dog" },
  { label: "Digits", script: "Latin", text: "0123456789 1,234.56 −7 ×8 ÷2 = 0.5 42%" },
  { label: "Punctuation", script: "Latin", text: "!?.,;: ' \" “ ” ‘ ’ ( ) [ ] { } — – … / \ @ & * #" },
  { label: "Currency", script: "Latin", text: "$ € £ ¥ ₹ ₽ ₩ ₴ ₺ ₪ ₫ ₱ ฿" },
  { label: "Greek & Cyrillic", script: "Greek", text: "Ελληνικά · Русский текст" },
  { label: "Devanagari", script: "Devanagari", text: "नमस्ते दुनिया, यह एक फ़ॉन्ट नमूना है।" },
  { label: "Arabic", script: "Arabic", rtl: true, text: "مرحبا بالعالم، هذا نموذج نص." },
  { label: "Hebrew", script: "Hebrew", rtl: true, text: "שלום עולם, זו דוגמה לטקסט." },
  { label: "Thai", script: "Thai", text: "สวัสดีชาวโลก นี่คือตัวอย่างข้อความ" },
  { label: "Hangul", script: "Hangul", text: "안녕하세요 세계, 이것은 글꼴 견본입니다." },
  { label: "Kana", script: "Kana", text: "こんにちは世界、これはフォントの見本です。" },
  { label: "CJK", script: "Han", text: "你好世界，这是一个字体示例。漢字の見本" },
  { label: "Emoji", script: "Emoji", text: "😀 😃 😄 😁 🎉 🚀 ❤️ 👍" },
];

const RTL_SCRIPTS = new Set(["Arabic", "Hebrew", "Syriac", "Thaana", "NKo", "Adlam", "Mandaic", "Samaritan"]);

export interface FontSample {
  text: string;
  rtl: boolean;
  script: string;
  latinMissing: boolean;
}

/** Pick something worth typing in this font: the first preset it can draw, else its own glyphs. */
export function sampleFor(info: Pick<FontInfo, "codepoints" | "hasLatin">): FontSample {
  const covered = new Set(info.codepoints);
  for (const preset of SAMPLE_PRESETS) {
    const chars = [...preset.text].filter((char) => char.trim());
    if (!chars.length) continue;
    const drawn = chars.filter((char) => covered.has(char.codePointAt(0)!)).length;
    if (drawn / chars.length >= 0.6) {
      return { text: preset.text, rtl: !!preset.rtl, script: preset.script, latinMissing: !info.hasLatin };
    }
  }

  const first = info.codepoints.slice(0, 40);
  const text = first.map((codepoint) => String.fromCodePoint(codepoint)).join("");
  return { text, rtl: false, script: "this font", latinMissing: !info.hasLatin };
}

// ---------------------------------------------------------------- Unicode blocks

/** Enough of the block list to label a character map without shipping a dataset. Sorted below. */
const BLOCK_TABLE: [string, number, number][] = [
  ["Basic Latin", 0x0000, 0x007f],
  ["Latin-1 Supplement", 0x0080, 0x00ff],
  ["Latin Extended-A", 0x0100, 0x017f],
  ["Latin Extended-B", 0x0180, 0x024f],
  ["IPA Extensions", 0x0250, 0x02af],
  ["Spacing Modifier Letters", 0x02b0, 0x02ff],
  ["Combining Diacritical Marks", 0x0300, 0x036f],
  ["Greek and Coptic", 0x0370, 0x03ff],
  ["Cyrillic", 0x0400, 0x04ff],
  ["Cyrillic Supplement", 0x0500, 0x052f],
  ["Armenian", 0x0530, 0x058f],
  ["Hebrew", 0x0590, 0x05ff],
  ["Arabic", 0x0600, 0x06ff],
  ["Syriac", 0x0700, 0x074f],
  ["Arabic Supplement", 0x0750, 0x077f],
  ["Thaana", 0x0780, 0x07bf],
  ["NKo", 0x07c0, 0x07ff],
  ["Samaritan", 0x0800, 0x083f],
  ["Mandaic", 0x0840, 0x085f],
  ["Arabic Extended-A", 0x08a0, 0x08ff],
  ["Devanagari", 0x0900, 0x097f],
  ["Bengali", 0x0980, 0x09ff],
  ["Gurmukhi", 0x0a00, 0x0a7f],
  ["Gujarati", 0x0a80, 0x0aff],
  ["Oriya", 0x0b00, 0x0b7f],
  ["Tamil", 0x0b80, 0x0bff],
  ["Telugu", 0x0c00, 0x0c7f],
  ["Kannada", 0x0c80, 0x0cff],
  ["Malayalam", 0x0d00, 0x0d7f],
  ["Sinhala", 0x0d80, 0x0dff],
  ["Thai", 0x0e00, 0x0e7f],
  ["Lao", 0x0e80, 0x0eff],
  ["Tibetan", 0x0f00, 0x0fff],
  ["Myanmar", 0x1000, 0x109f],
  ["Georgian", 0x10a0, 0x10ff],
  ["Hangul Jamo", 0x1100, 0x11ff],
  ["Ethiopic", 0x1200, 0x137f],
  ["Cherokee", 0x13a0, 0x13ff],
  ["Unified Canadian Aboriginal Syllabics", 0x1400, 0x167f],
  ["Ogham", 0x1680, 0x169f],
  ["Runic", 0x16a0, 0x16ff],
  ["Tagalog", 0x1700, 0x171f],
  ["Hanunoo", 0x1720, 0x173f],
  ["Buhid", 0x1740, 0x175f],
  ["Tagbanwa", 0x1760, 0x177f],
  ["Khmer", 0x1780, 0x17ff],
  ["Mongolian", 0x1800, 0x18af],
  ["Limbu", 0x1900, 0x194f],
  ["Tai Le", 0x1950, 0x197f],
  ["New Tai Lue", 0x1980, 0x19df],
  ["Buginese", 0x1a00, 0x1a1f],
  ["Tai Tham", 0x1a20, 0x1aaf],
  ["Combining Diacritical Marks Extended", 0x1ab0, 0x1aff],
  ["Balinese", 0x1b00, 0x1b7f],
  ["Sundanese", 0x1b80, 0x1bbf],
  ["Batak", 0x1bc0, 0x1bff],
  ["Lepcha", 0x1c00, 0x1c4f],
  ["Ol Chiki", 0x1c50, 0x1c7f],
  ["Cyrillic Extended-C", 0x1c80, 0x1c8f],
  ["Georgian Extended", 0x1c90, 0x1cbf],
  ["Sundanese Supplement", 0x1cc0, 0x1ccf],
  ["Vedic Extensions", 0x1cd0, 0x1cff],
  ["Phonetic Extensions", 0x1d00, 0x1d7f],
  ["Phonetic Extensions Supplement", 0x1d80, 0x1dbf],
  ["Combining Diacritical Marks Supplement", 0x1dc0, 0x1dff],
  ["Latin Extended Additional", 0x1e00, 0x1eff],
  ["Greek Extended", 0x1f00, 0x1fff],
  ["General Punctuation", 0x2000, 0x206f],
  ["Superscripts and Subscripts", 0x2070, 0x209f],
  ["Currency Symbols", 0x20a0, 0x20cf],
  ["Combining Diacritical Marks for Symbols", 0x20d0, 0x20ff],
  ["Letterlike Symbols", 0x2100, 0x214f],
  ["Number Forms", 0x2150, 0x218f],
  ["Arrows", 0x2190, 0x21ff],
  ["Mathematical Operators", 0x2200, 0x22ff],
  ["Miscellaneous Technical", 0x2300, 0x23ff],
  ["Control Pictures", 0x2400, 0x243f],
  ["Optical Character Recognition", 0x2440, 0x245f],
  ["Enclosed Alphanumerics", 0x2460, 0x24ff],
  ["Box Drawing", 0x2500, 0x257f],
  ["Block Elements", 0x2580, 0x259f],
  ["Geometric Shapes", 0x25a0, 0x25ff],
  ["Miscellaneous Symbols", 0x2600, 0x26ff],
  ["Dingbats", 0x2700, 0x27bf],
  ["Miscellaneous Mathematical Symbols-A", 0x27c0, 0x27ef],
  ["Supplemental Arrows-A", 0x27f0, 0x27ff],
  ["Braille Patterns", 0x2800, 0x28ff],
  ["Supplemental Arrows-B", 0x2900, 0x297f],
  ["Miscellaneous Mathematical Symbols-B", 0x2980, 0x29ff],
  ["Supplemental Mathematical Operators", 0x2a00, 0x2aff],
  ["Miscellaneous Symbols and Arrows", 0x2b00, 0x2bff],
  ["Glagolitic", 0x2c00, 0x2c5f],
  ["Latin Extended-C", 0x2c60, 0x2c7f],
  ["Coptic", 0x2c80, 0x2cff],
  ["Georgian Supplement", 0x2d00, 0x2d2f],
  ["Tifinagh", 0x2d30, 0x2d7f],
  ["Ethiopic Extended", 0x2d80, 0x2ddf],
  ["Cyrillic Extended-A", 0x2de0, 0x2dff],
  ["Supplemental Punctuation", 0x2e00, 0x2e7f],
  ["CJK Radicals Supplement", 0x2e80, 0x2eff],
  ["Kangxi Radicals", 0x2f00, 0x2fdf],
  ["Ideographic Description Characters", 0x2ff0, 0x2fff],
  ["CJK Symbols and Punctuation", 0x3000, 0x303f],
  ["Hiragana", 0x3040, 0x309f],
  ["Katakana", 0x30a0, 0x30ff],
  ["Bopomofo", 0x3100, 0x312f],
  ["Hangul Compatibility Jamo", 0x3130, 0x318f],
  ["Kanbun", 0x3190, 0x319f],
  ["Bopomofo Extended", 0x31a0, 0x31bf],
  ["CJK Strokes", 0x31c0, 0x31ef],
  ["Katakana Phonetic Extensions", 0x31f0, 0x31ff],
  ["Enclosed CJK Letters and Months", 0x3200, 0x32ff],
  ["CJK Compatibility", 0x3300, 0x33ff],
  ["CJK Unified Ideographs Extension A", 0x3400, 0x4dbf],
  ["Yijing Hexagram Symbols", 0x4dc0, 0x4dff],
  ["CJK Unified Ideographs", 0x4e00, 0x9fff],
  ["Yi Syllables", 0xa000, 0xa48f],
  ["Yi Radicals", 0xa490, 0xa4cf],
  ["Lisu", 0xa4d0, 0xa4ff],
  ["Vai", 0xa500, 0xa63f],
  ["Cyrillic Extended-B", 0xa640, 0xa69f],
  ["Bamum", 0xa6a0, 0xa6ff],
  ["Modifier Tone Letters", 0xa700, 0xa71f],
  ["Latin Extended-D", 0xa720, 0xa7ff],
  ["Syloti Nagri", 0xa800, 0xa82f],
  ["Common Indic Number Forms", 0xa830, 0xa83f],
  ["Phags-pa", 0xa840, 0xa87f],
  ["Saurashtra", 0xa880, 0xa8df],
  ["Devanagari Extended", 0xa8e0, 0xa8ff],
  ["Kayah Li", 0xa900, 0xa92f],
  ["Rejang", 0xa930, 0xa95f],
  ["Hangul Jamo Extended-A", 0xa960, 0xa97f],
  ["Javanese", 0xa980, 0xa9df],
  ["Myanmar Extended-B", 0xa9e0, 0xa9ff],
  ["Cham", 0xaa00, 0xaa5f],
  ["Myanmar Extended-A", 0xaa60, 0xaa7f],
  ["Tai Viet", 0xaa80, 0xaadf],
  ["Meetei Mayek Extensions", 0xaae0, 0xaaff],
  ["Ethiopic Extended-A", 0xab00, 0xab2f],
  ["Latin Extended-E", 0xab30, 0xab6f],
  ["Cherokee Supplement", 0xab70, 0xabbf],
  ["Meetei Mayek", 0xabc0, 0xabff],
  ["Hangul Syllables", 0xac00, 0xd7af],
  ["Hangul Jamo Extended-B", 0xd7b0, 0xd7ff],
  ["Private Use Area", 0xe000, 0xf8ff],
  ["CJK Compatibility Ideographs", 0xf900, 0xfaff],
  ["Alphabetic Presentation Forms", 0xfb00, 0xfb4f],
  ["Arabic Presentation Forms-A", 0xfb50, 0xfdff],
  ["Variation Selectors", 0xfe00, 0xfe0f],
  ["Vertical Forms", 0xfe10, 0xfe1f],
  ["Combining Half Marks", 0xfe20, 0xfe2f],
  ["CJK Compatibility Forms", 0xfe30, 0xfe4f],
  ["Small Form Variants", 0xfe50, 0xfe6f],
  ["Arabic Presentation Forms-B", 0xfe70, 0xfeff],
  ["Halfwidth and Fullwidth Forms", 0xff00, 0xffef],
  ["Specials", 0xfff0, 0xffff],
  ["Emoticons", 0x1f600, 0x1f64f],
  ["Miscellaneous Symbols and Pictographs", 0x1f300, 0x1f5ff],
  ["Transport and Map Symbols", 0x1f680, 0x1f6ff],
  ["Supplemental Symbols and Pictographs", 0x1f900, 0x1f9ff],
  ["Symbols and Pictographs Extended-A", 0x1fa70, 0x1faff],
];

const UNICODE_BLOCKS = BLOCK_TABLE.sort((a, b) => a[1] - b[1]);

const hex = (codepoint: number) => codepoint.toString(16).toUpperCase().padStart(4, "0");

function blockOf(codepoint: number): [string, number, number] | null {
  let low = 0;
  let high = UNICODE_BLOCKS.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const block = UNICODE_BLOCKS[mid]!;
    if (codepoint < block[1]) high = mid - 1;
    else if (codepoint > block[2]) low = mid + 1;
    else return block;
  }
  return null;
}

export function coverBlocks(codepoints: number[]): CoveredBlock[] {
  const blocks: CoveredBlock[] = [];
  for (const codepoint of codepoints) {
    const hit = blockOf(codepoint);
    const last = blocks[blocks.length - 1];
    if (hit) {
      if (last && last.name === hit[0]) last.count += 1;
      else blocks.push({ name: hit[0], start: hit[1], end: hit[2], count: 1 });
    } else if (last && last.name === "" && codepoint === last.end + 1) {
      last.end = codepoint;
      last.count += 1;
    } else {
      blocks.push({ name: "", start: codepoint, end: codepoint, count: 1 });
    }
  }
  for (const block of blocks) {
    if (!block.name) block.name = block.start === block.end ? `U+${hex(block.start)}` : `U+${hex(block.start)}–U+${hex(block.end)}`;
  }
  return blocks;
}
