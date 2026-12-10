// Font metadata/coverage reader. Fixtures: one real font (pdf.js's Liberation Sans) plus tiny synthetic
// sfnt files built here, so every table path can be exercised without shipping binaries.
import fs from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { embeddingLabel, extractFace, parseFontInfo, sampleFor } from "../../src/core/font-info";

const REAL_FONT = path.join(process.cwd(), "node_modules", "pdfjs-dist", "standard_fonts", "LiberationSans-Regular.ttf");
const real = new Uint8Array(fs.readFileSync(REAL_FONT));

// ---------------------------------------------------------------- test-only font builder

const ascii4 = (s: string) => {
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) out[i] = s.charCodeAt(i) || 0x20;
  return out;
};

const fixed = (n: number) => Math.round(n * 65536);

function utf16be(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[i * 2] = c >> 8;
    out[i * 2 + 1] = c & 0xff;
  }
  return out;
}

function nameTable(names: Record<number, string>): Uint8Array {
  const ids = Object.keys(names).map(Number).sort((a, b) => a - b);
  const strings = ids.map((id) => utf16be(names[id] ?? ""));
  const header = 6 + ids.length * 12;
  const out = new Uint8Array(header + strings.reduce((n, s) => n + s.length, 0));
  const v = new DataView(out.buffer);
  v.setUint16(0, 0);
  v.setUint16(2, ids.length);
  v.setUint16(4, header);
  let offset = 0;
  ids.forEach((id, i) => {
    const record = 6 + i * 12;
    const s = strings[i]!;
    v.setUint16(record, 3);
    v.setUint16(record + 2, 1);
    v.setUint16(record + 4, 0x409);
    v.setUint16(record + 6, id);
    v.setUint16(record + 8, s.length);
    v.setUint16(record + 10, offset);
    out.set(s, header + offset);
    offset += s.length;
  });
  return out;
}

function headTable(unitsPerEm = 1000, macStyle = 0): Uint8Array {
  const out = new Uint8Array(54);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x00010000);
  v.setUint32(12, 0x5f0f3cf5);
  v.setUint16(18, unitsPerEm);
  v.setUint16(44, macStyle);
  return out;
}

function maxpTable(glyphs = 100): Uint8Array {
  const out = new Uint8Array(32);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, glyphs);
  return out;
}

function os2Table(opts: { fsType?: number; weight?: number; cap?: number; x?: number } = {}): Uint8Array {
  const out = new Uint8Array(96);
  const v = new DataView(out.buffer);
  v.setUint16(0, 4);
  v.setUint16(4, opts.weight ?? 400);
  v.setUint16(6, 5);
  v.setUint16(8, opts.fsType ?? 0);
  v.setInt16(68, 800);
  v.setInt16(70, -200);
  v.setInt16(86, opts.x ?? 500);
  v.setInt16(88, opts.cap ?? 700);
  return out;
}

function cmapTable(subtable: Uint8Array, platform: number, encoding: number): Uint8Array {
  const out = new Uint8Array(12 + subtable.length);
  const v = new DataView(out.buffer);
  v.setUint16(0, 0);
  v.setUint16(2, 1);
  v.setUint16(4, platform);
  v.setUint16(6, encoding);
  v.setUint32(8, 12);
  out.set(subtable, 12);
  return out;
}

function cmapFormat4(ranges: [number, number][]): Uint8Array {
  const segs = ranges.length + 1;
  const out = new Uint8Array(16 + segs * 8);
  const v = new DataView(out.buffer);
  const pow = 2 ** Math.floor(Math.log2(segs));
  v.setUint16(0, 4);
  v.setUint16(2, out.length);
  v.setUint16(4, 0);
  v.setUint16(6, segs * 2);
  v.setUint16(8, pow * 2);
  v.setUint16(10, Math.log2(pow));
  v.setUint16(12, segs * 2 - pow * 2);
  const endCode = 14;
  const startCode = endCode + segs * 2 + 2;
  const idDelta = startCode + segs * 2;
  ranges.forEach(([start, end], i) => {
    v.setUint16(endCode + i * 2, end);
    v.setUint16(startCode + i * 2, start);
    v.setUint16(idDelta + i * 2, (1 - start) & 0xffff);
  });
  v.setUint16(endCode + (segs - 1) * 2, 0xffff);
  v.setUint16(startCode + (segs - 1) * 2, 0xffff);
  v.setUint16(idDelta + (segs - 1) * 2, 1);
  return cmapTable(out, 3, 1);
}

function cmapFormat12(ranges: [number, number][]): Uint8Array {
  const out = new Uint8Array(16 + ranges.length * 12);
  const v = new DataView(out.buffer);
  v.setUint16(0, 12);
  v.setUint32(4, out.length);
  v.setUint32(12, ranges.length);
  ranges.forEach(([start, end], i) => {
    const g = 16 + i * 12;
    v.setUint32(g, start);
    v.setUint32(g + 4, end);
    v.setUint32(g + 8, 1);
  });
  return cmapTable(out, 3, 10);
}

function fvarTable(axes: { tag: string; min: number; def: number; max: number }[], instances: { nameId: number; coords: number[] }[]): Uint8Array {
  const axisSize = 20;
  const instanceSize = 4 + axes.length * 4;
  const header = 16;
  const out = new Uint8Array(header + axes.length * axisSize + instances.length * instanceSize);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, header);
  v.setUint16(6, 2);
  v.setUint16(8, axes.length);
  v.setUint16(10, axisSize);
  v.setUint16(12, instances.length);
  v.setUint16(14, instanceSize);
  let o = header;
  for (const axis of axes) {
    out.set(ascii4(axis.tag), o);
    v.setInt32(o + 4, fixed(axis.min));
    v.setInt32(o + 8, fixed(axis.def));
    v.setInt32(o + 12, fixed(axis.max));
    o += axisSize;
  }
  for (const instance of instances) {
    v.setUint16(o, instance.nameId);
    o += 4;
    for (const coord of instance.coords) {
      v.setInt32(o, fixed(coord));
      o += 4;
    }
  }
  return out;
}

/** A format 4 cmap whose segments all claim [0x20, 0xFFFE]: reading it naively walks ~10^9 codepoints. */
function hostileCmapFormat4(segments: number): Uint8Array {
  const segs = segments + 1;
  const out = new Uint8Array(16 + segs * 8);
  const v = new DataView(out.buffer);
  v.setUint16(0, 4);
  v.setUint16(2, out.length & 0xffff);
  v.setUint16(6, segs * 2);
  const endCode = 14;
  const startCode = endCode + segs * 2 + 2;
  const idDelta = startCode + segs * 2;
  for (let i = 0; i < segments; i++) {
    v.setUint16(endCode + i * 2, 0xfffe);
    v.setUint16(startCode + i * 2, 0x20);
    v.setUint16(idDelta + i * 2, (1 - 0x20) & 0xffff);
  }
  // The mandatory 0xFFFF terminator segment.
  v.setUint16(endCode + segments * 2, 0xffff);
  v.setUint16(startCode + segments * 2, 0xffff);
  v.setUint16(idDelta + segments * 2, 1);
  return cmapTable(out, 3, 1);
}

/** A format 12/13 cmap of `groups` ranges over the surrogate block, which never fills the codepoint cap. */
function hostileCmapGroups(format: 12 | 13, groups: number): Uint8Array {
  const out = new Uint8Array(16 + groups * 12);
  const v = new DataView(out.buffer);
  v.setUint16(0, format);
  v.setUint32(4, out.length);
  v.setUint32(12, groups);
  for (let i = 0; i < groups; i++) {
    const g = 16 + i * 12;
    v.setUint32(g, 0xd800);
    v.setUint32(g + 4, 0xdfff);
    v.setUint32(g + 8, 1);
  }
  return cmapTable(out, 3, 10);
}

/** A WOFF with one table whose declared uncompressed length is a lie. */
function oneTableWoff(tag: string, data: Uint8Array, originalLength: number): Uint8Array {
  const offset = 44 + 20;
  const size = offset + ((data.length + 3) & ~3);
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set(ascii4("wOFF"), 0);
  v.setUint32(4, 0x00010000);
  v.setUint32(8, size);
  v.setUint16(12, 1);
  v.setUint32(16, size);
  v.setUint16(20, 1);
  out.set(ascii4(tag), 44);
  v.setUint32(48, offset);
  v.setUint32(52, data.length);
  v.setUint32(56, originalLength);
  out.set(data, offset);
  return out;
}

function featureTable(tags: string[]): Uint8Array {
  const featureList = 10;
  const out = new Uint8Array(featureList + 2 + tags.length * 6);
  const v = new DataView(out.buffer);
  v.setUint16(0, 1);
  v.setUint16(2, 0);
  v.setUint16(6, featureList);
  v.setUint16(featureList, tags.length);
  tags.forEach((tag, i) => out.set(ascii4(tag), featureList + 2 + i * 6));
  return out;
}

function sfnt(tables: Record<string, Uint8Array>, flavor = 0x00010000): Uint8Array {
  const tags = Object.keys(tables).sort();
  const count = tags.length;
  let size = 12 + count * 16;
  const offsets: number[] = [];
  for (const tag of tags) {
    offsets.push(size);
    size += (tables[tag]!.length + 3) & ~3;
  }
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  v.setUint32(0, flavor);
  v.setUint16(4, count);
  const pow = 2 ** Math.floor(Math.log2(count));
  v.setUint16(6, pow * 16);
  v.setUint16(8, Math.log2(pow));
  v.setUint16(10, count * 16 - pow * 16);
  tags.forEach((tag, i) => {
    const record = 12 + i * 16;
    out.set(ascii4(tag), record);
    v.setUint32(record + 8, offsets[i]!);
    v.setUint32(record + 12, tables[tag]!.length);
    out.set(tables[tag]!, offsets[i]!);
  });
  return out;
}

function smallFont(names: Record<number, string>, extra: Record<string, Uint8Array> = {}, cmap = cmapFormat4([[0x41, 0x5a]])): Uint8Array {
  return sfnt({ name: nameTable(names), head: headTable(), maxp: maxpTable(), "OS/2": os2Table(), cmap, ...extra });
}

/** A .ttc where table offsets are absolute from the file start, as the format requires. */
function ttc(faces: Record<string, Uint8Array>[]): Uint8Array {
  const blobs = faces.map((face) => sfnt(face));
  const header = 12 + blobs.length * 4;
  const bases: number[] = [];
  let size = header;
  for (const blob of blobs) {
    bases.push(size);
    size += blob.length;
  }
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set(ascii4("ttcf"), 0);
  v.setUint32(4, 0x00010000);
  v.setUint32(8, blobs.length);
  blobs.forEach((blob, i) => {
    const base = bases[i]!;
    v.setUint32(12 + i * 4, base);
    out.set(blob, base);
    const count = v.getUint16(base + 4);
    for (let j = 0; j < count; j++) {
      const offsetAt = base + 12 + j * 16 + 8;
      v.setUint32(offsetAt, v.getUint32(offsetAt) + base);
    }
  });
  return out;
}

function sfntTables(bytes: Uint8Array): { tag: string; data: Uint8Array }[] {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = v.getUint16(4);
  return Array.from({ length: count }, (_, i) => {
    const record = 12 + i * 16;
    const tag = String.fromCharCode(bytes[record]!, bytes[record + 1]!, bytes[record + 2]!, bytes[record + 3]!);
    const offset = v.getUint32(record + 8);
    const length = v.getUint32(record + 12);
    return { tag, data: bytes.subarray(offset, offset + length) };
  });
}

const deflate = (data: Uint8Array) => new Uint8Array(deflateSync(data));

async function toWoff(bytes: Uint8Array): Promise<Uint8Array> {
  const tables = sfntTables(bytes);
  const compressed = await Promise.all(
    tables.map(async (table) => {
      const z = await deflate(table.data);
      return z.length < table.data.length ? z : table.data;
    }),
  );
  let size = 44 + tables.length * 20;
  const entries = tables.map((table, i) => {
    const data = compressed[i]!;
    const entry = { tag: table.tag, offset: size, compLength: data.length, origLength: table.data.length, data };
    size += (data.length + 3) & ~3;
    return entry;
  });
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set(ascii4("wOFF"), 0);
  v.setUint32(4, 0x00010000);
  v.setUint32(8, size);
  v.setUint16(12, tables.length);
  v.setUint32(16, bytes.length);
  v.setUint16(20, 1);
  v.setUint32(24, 0);
  v.setUint32(28, 0);
  v.setUint32(32, 0);
  v.setUint32(36, 0);
  v.setUint32(40, 0);
  entries.forEach((entry, i) => {
    const record = 44 + i * 20;
    out.set(ascii4(entry.tag), record);
    v.setUint32(record + 4, entry.offset);
    v.setUint32(record + 8, entry.compLength);
    v.setUint32(record + 12, entry.origLength);
    out.set(entry.data, entry.offset);
  });
  return out;
}

// ---------------------------------------------------------------- the real font

describe("parseFontInfo on a real TrueType font", () => {
  it("reads the name, head, OS/2 and maxp metadata", async () => {
    const info = await parseFontInfo(real);
    expect(info.valid).toBe(true);
    expect(info.truncated).toBe(false);
    expect(info.format).toBe("TrueType");
    expect(info.faceCount).toBe(1);
    expect(info.names.family).toBe("Liberation Sans");
    expect(info.names.subfamily).toBe("Regular");
    expect(info.names.postScriptName).toBe("LiberationSans");
    expect(info.names.version).toBe("Version 1.07.4");
    expect(info.names.designer).toBe("Steve Matteson");
    expect(info.names.manufacturer).toBe("Ascender Corporation");
    expect(info.names.copyright).toContain("Red Hat");
    expect(info.names.licence).toContain("Liberation");
    expect(info.unitsPerEm).toBe(2048);
    expect(info.glyphCount).toBe(681);
    expect(info.fsType).toBe(0);
    expect(info.embedding).toBe(embeddingLabel(0));
    expect(info.weightClass).toBe(400);
    expect(info.capHeight).toBe(1409);
    expect(info.xHeight).toBe(1082);
  });

  it("lists the OpenType feature tags and says it is not variable", async () => {
    const info = await parseFontInfo(real);
    expect(info.features).toContain("kern");
    expect(info.isVariable).toBe(false);
    expect(info.axes).toEqual([]);
  });

  it("reads cmap coverage and groups it into Unicode blocks", async () => {
    const info = await parseFontInfo(real);
    expect(info.codepoints.length).toBeGreaterThan(600);
    expect(info.codepoints).toContain(0x41);
    expect(info.codepoints).toContain(0x20ac);
    expect(info.blocks.map((b) => b.name)).toContain("Basic Latin");
    expect(info.blocks.map((b) => b.name)).toContain("Latin-1 Supplement");
    const latin = info.blocks.find((b) => b.name === "Basic Latin");
    expect(latin?.count).toBeGreaterThan(80);
    expect(info.hasLatin).toBe(true);
    expect(sampleFor(info)).toEqual({ text: "The quick brown fox jumps over the lazy dog", rtl: false, script: "Latin", latinMissing: false });
  });
});

// ---------------------------------------------------------------- tables and edge cases

describe("parseFontInfo for script coverage", () => {
  it("offers a Devanagari sample and says Latin is missing", async () => {
    const devanagari = await parseFontInfo(smallFont({ 1: "Devanagari Test", 2: "Regular" }, {}, cmapFormat4([[0x0900, 0x097f]])));
    expect(devanagari.hasLatin).toBe(false);
    expect(devanagari.blocks.map((b) => b.name)).toContain("Devanagari");
    const sample = sampleFor(devanagari);
    expect(sample.script).toBe("Devanagari");
    expect(sample.latinMissing).toBe(true);
    expect(sample.text).toMatch(/[\u0900-\u097f]/);
  });

  it("marks Arabic samples as right-to-left", async () => {
    const arabic = await parseFontInfo(smallFont({ 1: "Arabic Test", 2: "Regular" }, {}, cmapFormat4([[0x0600, 0x06ff]])));
    const sample = sampleFor(arabic);
    expect(sample.script).toBe("Arabic");
    expect(sample.rtl).toBe(true);
    expect(sample.latinMissing).toBe(true);
  });

  it("reads supplementary-plane coverage from a format 12 cmap", async () => {
    const emoji = await parseFontInfo(smallFont({ 1: "Emoji Test", 2: "Regular" }, {}, cmapFormat12([[0x1f600, 0x1f64f]])));
    expect(emoji.codepoints).toContain(0x1f600);
    expect(emoji.blocks.map((b) => b.name)).toContain("Emoticons");
    expect(emoji.hasLatin).toBe(false);
  });
});

describe("parseFontInfo for variable fonts", () => {
  it("reads fvar axes and named instances", async () => {
    const variable = await parseFontInfo(
      smallFont({ 1: "Variable Test", 2: "Regular", 256: "Weight", 257: "Bold" }, {
        fvar: fvarTable([{ tag: "wght", min: 100, def: 400, max: 900 }], [{ nameId: 257, coords: [700] }]),
      }),
    );
    expect(variable.isVariable).toBe(true);
    expect(variable.axes).toEqual([{ tag: "wght", name: "Weight", min: 100, default: 400, max: 900 }]);
    expect(variable.instances).toEqual([{ name: "Bold", coordinates: { wght: 700 } }]);
  });
});

describe("parseFontInfo features and embedding", () => {
  it("lists unique feature tags from GSUB and GPOS", async () => {
    const font = await parseFontInfo(
      smallFont({ 1: "Features Test", 2: "Regular" }, { GSUB: featureTable(["liga", "smcp", "liga"]), GPOS: featureTable(["kern"]) }),
    );
    expect(font.features).toEqual(["liga", "smcp", "kern"]);
  });

  it("decodes the fsType embedding permission", async () => {
    const restricted = await parseFontInfo(sfnt({ name: nameTable({ 1: "Restricted", 2: "Regular" }), head: headTable(), maxp: maxpTable(), "OS/2": os2Table({ fsType: 0x0002 }), cmap: cmapFormat4([[0x41, 0x5a]]) }));
    expect(restricted.fsType).toBe(2);
    expect(restricted.embedding).toContain("Restricted");
    expect(embeddingLabel(0)).toContain("Installable");
    expect(embeddingLabel(0x0104)).toContain("no subsetting");
  });
});

describe("broken and compressed containers", () => {
  it("survives a truncated font instead of throwing", async () => {
    const half = real.slice(0, Math.floor(real.length / 2));
    const info = await parseFontInfo(half);
    expect(info.valid).toBe(true);
    expect(info.truncated).toBe(true);
  });

  it("rejects bytes that are not a font", async () => {
    const info = await parseFontInfo(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]));
    expect(info.valid).toBe(false);
    expect(info.truncated).toBe(false);
    expect(info.names.family).toBe("");
    expect(info.codepoints).toEqual([]);
  });

  it("explains that WOFF2 metadata cannot be read without a Brotli decoder", async () => {
    const bytes = new Uint8Array(48);
    bytes.set(ascii4("wOF2"));
    const info = await parseFontInfo(bytes);
    expect(info.valid).toBe(true);
    expect(info.format).toBe("WOFF2");
    expect(info.note).toContain("Brotli");
  });

  it("decompresses WOFF tables and parses them", async () => {
    const info = await parseFontInfo(await toWoff(real));
    expect(info.valid).toBe(true);
    expect(info.format).toBe("WOFF");
    expect(info.names.family).toBe("Liberation Sans");
    expect(info.codepoints).toContain(0x41);
    expect(info.unitsPerEm).toBe(2048);
  });
});

describe("hostile and oversized input", () => {
  it("bounds a hostile format 4 cmap instead of walking a billion codepoints", async () => {
    const bytes = smallFont({ 1: "Hostile", 2: "Regular" }, {}, hostileCmapFormat4(16_000));
    const started = performance.now();
    const info = await parseFontInfo(bytes);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(200);
    expect(info.note.toLowerCase()).toContain("malformed");
    expect(info.note.toLowerCase()).toContain("cmap");
  });

  it("bounds hostile format 12 and 13 group tables the same way", async () => {
    for (const format of [12, 13] as const) {
      const bytes = smallFont({ 1: "Hostile", 2: "Regular" }, {}, hostileCmapGroups(format, 100_000));
      const started = performance.now();
      const info = await parseFontInfo(bytes);
      const elapsed = performance.now() - started;

      expect(elapsed, `format ${format}`).toBeLessThan(200);
      expect(info.note.toLowerCase(), `format ${format}`).toContain("malformed");
    }
  });

  it("refuses a WOFF table that inflates far past its declared length", async () => {
    const compressed = deflate(new Uint8Array(32 * 1024 * 1024));
    expect(compressed.length).toBeLessThan(64 * 1024);

    const started = performance.now();
    const info = await parseFontInfo(oneTableWoff("name", compressed, 64));
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(info.valid).toBe(true);
    expect(info.note).toMatch(/decompress/i);
  });
});

describe("collections", () => {
  const one = { name: nameTable({ 1: "TTC One", 2: "Regular" }), head: headTable(), maxp: maxpTable(), "OS/2": os2Table(), cmap: cmapFormat4([[0x41, 0x5a]]) };
  const two = { name: nameTable({ 1: "TTC Two", 2: "Bold" }), head: headTable(), maxp: maxpTable(), "OS/2": os2Table({ weight: 700 }), cmap: cmapFormat4([[0x61, 0x7a]]) };

  it("reads a chosen face from a .ttc", async () => {
    const info = await parseFontInfo(ttc([one, two]), 1);
    expect(info.format).toBe("Collection");
    expect(info.faceCount).toBe(2);
    expect(info.names.family).toBe("TTC Two");
    expect(info.codepoints).toContain(0x61);
  });

  it("extracts one face into a standalone font", async () => {
    const collection = ttc([one, two]);
    const extracted = extractFace(collection, 1);
    expect(extracted.length).toBeLessThan(collection.length);
    const info = await parseFontInfo(extracted);
    expect(info.format).toBe("TrueType");
    expect(info.faceCount).toBe(1);
    expect(info.names.family).toBe("TTC Two");
    expect(info.codepoints).toContain(0x61);
  });

  it("leaves a plain font untouched", () => {
    expect(extractFace(real, 0).length).toBe(real.length);
  });
});
