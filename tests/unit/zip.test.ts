import { describe, expect, it } from "vitest";
import { zipSync, strToU8 } from "fflate";
import {
  buildZipFolderTree,
  clipName,
  dosDateTime,
  folderChain,
  folderOfName,
  formatZipDate,
  listZip,
  MAX_SHOWN_NAME,
  MAX_TREE_DEPTH,
  MAX_ZIP_ENTRIES,
  readZipEntries,
  readZipEntriesFromSource,
  readZipEntryFromSource,
  readZipListing,
  readZipListingFromSource,
  ZipPackage,
  decodeText,
  resolvePath,
  type ZipEntry,
  type ZipRangeSource,
} from "../../src/core/zip";
import { CorruptFileError } from "../../src/core/errors";
import { hexRows } from "../../src/core/hex";

/** A range source over fixed bytes that records every range it is asked for. */
function rangeSource(bytes: Uint8Array) {
  const calls: [number, number][] = [];
  const source: ZipRangeSource & { calls: [number, number][] } = {
    size: bytes.byteLength,
    calls,
    readRange: async (start, end) => {
      calls.push([start, end]);
      return bytes.slice(start, end).buffer as ArrayBuffer;
    },
  };
  return source;
}

/** Rewrite fields of one central-directory entry. */
function patchCentral(zip: Uint8Array, name: string, patch: (v: DataView, at: number) => void): Uint8Array {
  const b = zip.slice();
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = strToU8(name);
  for (let i = 0; i + 46 <= b.length; i++) {
    if (v.getUint32(i, true) !== 0x02014b50) continue;
    if (v.getUint16(i + 28, true) !== n.length) continue;
    let same = true;
    for (let k = 0; k < n.length; k++) if (b[i + 46 + k] !== n[k]) { same = false; break; }
    if (same) patch(v, i);
  }
  return b;
}

/** Append an archive comment to a zip that has none. */
function withComment(zip: Uint8Array, comment: string): Uint8Array {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0; i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  const text = strToU8(comment);
  const out = new Uint8Array(zip.length + text.length);
  out.set(zip);
  out.set(text, zip.length);
  new DataView(out.buffer).setUint16(eocd + 20, text.length, true);
  return out;
}

/**
 * A ZIP64 archive whose central directory holds one million distinct tiny records and no local
 * entries: enough to prove the listing is capped before the table ever sees it.
 */
function millionEntryArchive(): Uint8Array {
  const COUNT = 1_000_000;
  const NAME_LEN = 6; // "000000" … "999999"
  const CD_SIZE = COUNT * (46 + NAME_LEN);
  const out = new Uint8Array(CD_SIZE + 56 + 20 + 22);
  const v = new DataView(out.buffer);
  let p = 0;
  for (let i = 0; i < COUNT; i++) {
    v.setUint32(p, 0x02014b50, true);
    v.setUint16(p + 28, NAME_LEN, true);
    let rest = i;
    for (let k = NAME_LEN - 1; k >= 0; k--) {
      out[p + 46 + k] = 48 + (rest % 10);
      rest = Math.floor(rest / 10);
    }
    p += 46 + NAME_LEN;
  }
  // ZIP64 end record, then the locator and the saturated classic record.
  v.setUint32(p, 0x06064b50, true);
  v.setBigUint64(p + 4, 44n, true);
  v.setUint16(p + 12, 45, true);
  v.setUint16(p + 14, 45, true);
  v.setBigUint64(p + 24, BigInt(COUNT), true);
  v.setBigUint64(p + 32, BigInt(COUNT), true);
  v.setBigUint64(p + 40, BigInt(CD_SIZE), true);
  v.setBigUint64(p + 48, 0n, true);
  const locator = p + 56;
  v.setUint32(locator, 0x07064b50, true);
  v.setBigUint64(locator + 8, BigInt(p), true);
  v.setUint32(locator + 16, 1, true);
  const eocd = locator + 20;
  v.setUint32(eocd, 0x06054b50, true);
  v.setUint16(eocd + 8, 0xffff, true);
  v.setUint16(eocd + 10, 0xffff, true);
  v.setUint32(eocd + 12, 0xffffffff, true);
  v.setUint32(eocd + 16, 0xffffffff, true);
  return out;
}

describe("zip", () => {
  const data = zipSync({ "a.txt": strToU8("alpha"), "dir/": new Uint8Array(0), "dir/b.txt": strToU8("beta beta") });

  it("lists entries without inflating", () => {
    const entries = listZip(data);
    expect(entries.map((e) => e.name)).toEqual(["a.txt", "dir/", "dir/b.txt"]);
    expect(entries[1]!.isDirectory).toBe(true);
    expect(entries[2]!.size).toBe(9);
  });

  it("reads only wanted entries", () => {
    const out = readZipEntries(data, (n) => n === "dir/b.txt");
    expect([...out.keys()]).toEqual(["dir/b.txt"]);
    expect(decodeText(out.get("dir/b.txt")!)).toBe("beta beta");
  });

  it("resolves part names case-insensitively and caches", () => {
    const pkg = new ZipPackage(data);
    expect(pkg.text("A.TXT")).toBe("alpha");
    expect(pkg.has("missing")).toBe(false);
    expect(pkg.bytesOf("missing")).toBeUndefined();
  });

  it("rejects garbage with a CorruptFileError", () => {
    expect(() => listZip(new Uint8Array([1, 2, 3, 4]))).toThrow(CorruptFileError);
  });

  it("keeps the method, CRC, modified time and local offset from the central directory", () => {
    let zip: Uint8Array = zipSync({ "s.bin": [strToU8("stored"), { level: 0 }], "d.txt": strToU8("deflated") });
    // 2024-05-17 14:05:00 as DOS date/time.
    zip = patchCentral(zip, "s.bin", (v, at) => {
      v.setUint16(at + 12, (14 << 11) | (5 << 5), true);
      v.setUint16(at + 14, ((2024 - 1980) << 9) | (5 << 5) | 17, true);
      v.setUint32(at + 16, 0x11223344, true);
    });
    const [stored, deflated] = listZip(zip);
    expect(stored!.method).toBe(0);
    expect(deflated!.method).toBe(8);
    expect(stored!.crc).toBe(0x11223344);
    expect(stored!.localOffset).toBe(0);
    expect(formatZipDate(stored!.modified)).toBe("2024-05-17 14:05");
  });

  it("converts DOS date fields to local time and treats an unset date as unknown", () => {
    expect(dosDateTime((14 << 11) | (5 << 5), ((2024 - 1980) << 9) | (5 << 5) | 17)).toBe(new Date(2024, 4, 17, 14, 5, 0).getTime());
    expect(dosDateTime(0, 0)).toBe(0);
    expect(formatZipDate(0)).toBe("");
  });

  it("reads the file list from ranges without the whole archive", async () => {
    const big = zipSync({
      "padding.bin": [new Uint8Array(300_000), { level: 0 }],
      "docs/readme.txt": strToU8("hello"),
    });
    const source = rangeSource(withComment(big, "release build"));
    const listing = await readZipListingFromSource(source);
    expect(listing.entries.map((e) => e.name)).toEqual(["padding.bin", "docs/readme.txt"]);
    expect(listing.comment).toBe("release build");
    const read = source.calls.reduce((n, [start, end]) => n + (end - start), 0);
    expect(read).toBeLessThan(big.byteLength / 2);
  });

  it("lists the same entries from a source as in memory", async () => {
    const zip = withComment(zipSync({ "a.txt": strToU8("alpha"), "dir/b.txt": strToU8("beta") }), "note");
    const source = rangeSource(zip);
    const fromSource = await readZipListingFromSource(source);
    expect(fromSource).toEqual(readZipListing(zip));
    expect(fromSource.entries.map((e) => e.name)).toEqual(["a.txt", "dir/b.txt"]);
  });

  it("reads one entry through ranges, matching the in-memory reader", async () => {
    const zip = zipSync({ "s.txt": [strToU8("stored bytes"), { level: 0 }], "d.txt": strToU8("deflated bytes") });
    const source = rangeSource(zip);
    const entries = await readZipListingFromSource(source);
    const before = source.calls.length;
    const stored = await readZipEntryFromSource(source, entries.entries[0]!);
    const deflated = await readZipEntryFromSource(source, entries.entries[1]!);
    expect(decodeText(stored)).toBe("stored bytes");
    expect(decodeText(deflated)).toBe("deflated bytes");
    // Only the entry itself was read, never the whole file.
    expect(source.calls.length).toBe(before + 4);
  });

  it("refuses an entry that exceeds the remaining budget", async () => {
    const zip = zipSync({ "big.txt": new Uint8Array(100_000) });
    const source = rangeSource(zip);
    const entry = (await readZipListingFromSource(source)).entries[0]!;
    await expect(readZipEntryFromSource(source, entry, 10)).rejects.toThrow(/expands to more than/);
  });

  it("reads several entries under one shared budget, so a multi-entry bomb stops", async () => {
    const oneAndAHalf = new Uint8Array(1_500_000);
    const zip = zipSync({ "a.bin": [oneAndAHalf, { level: 0 }], "b.bin": [oneAndAHalf, { level: 0 }] });
    const source = rangeSource(zip);
    const entries = (await readZipListingFromSource(source)).entries;
    await expect(readZipEntriesFromSource(source, entries, 2 * 1024 * 1024)).rejects.toThrow(/expands to more than/);
  });

  it("caps a million-record central directory and reports how many records there are", async () => {
    const source = rangeSource(millionEntryArchive());
    const started = performance.now();
    const listing = await readZipListingFromSource(source);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(listing.entries).toHaveLength(MAX_ZIP_ENTRIES);
    expect(listing.totalEntries).toBe(1_000_000);
    expect(listing.entries[0]!.name).toBe("000000");
    expect(listing.entries.at(-1)!.name).toBe(String(MAX_ZIP_ENTRIES - 1).padStart(6, "0"));
  });

  it("reports a file too short to hold an end record", async () => {
    const source: ZipRangeSource = { size: 10, readRange: async () => new ArrayBuffer(10) };
    await expect(readZipListingFromSource(source)).rejects.toThrow(/end-of-central-directory/);
  });
});

describe("buildZipFolderTree", () => {
  /** A listed entry, as the central-directory parser would produce it. */
  function ent(name: string): ZipEntry {
    return {
      name,
      size: 0,
      compressedSize: 0,
      isDirectory: name.endsWith("/"),
      method: 0,
      crc: 0,
      modified: 0,
      localOffset: 0,
    };
  }

  it("builds children and rolls file counts up every level in one pass", () => {
    const tree = buildZipFolderTree([
      ent("docs/a.txt"),
      ent("docs/deep/b.txt"),
      ent("docs/deep/c.txt"),
      ent("empty/"),
    ]);
    expect([...tree.folders].sort()).toEqual(["docs", "docs/deep", "empty"]);
    expect(tree.children.get("")).toEqual(["docs", "empty"]);
    expect(tree.children.get("docs")).toEqual(["docs/deep"]);
    expect(tree.children.get("docs/deep")).toBeUndefined();
    expect(tree.counts.get("docs")).toBe(3);
    expect(tree.counts.get("docs/deep")).toBe(2);
    expect(tree.counts.get("empty")).toBeUndefined();
    expect(tree.files).toBe(3);
  });

  it("caps the tree depth so a 60 KB name with thousands of segments stays cheap", () => {
    const name = `${"a/".repeat(30_000)}x`;
    const started = performance.now();
    const tree = buildZipFolderTree([ent(name)]);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(300);
    expect(tree.folders.size).toBe(MAX_TREE_DEPTH);
    expect(tree.files).toBe(1);
    // Every shown folder contains the file; nothing below the cap is materialised.
    expect([...tree.counts.values()]).toEqual(Array.from({ length: MAX_TREE_DEPTH }, () => 1));
    const place = folderOfName(name);
    expect(place.flattened).toBe(true);
    expect(place.folder).toBe(Array.from({ length: MAX_TREE_DEPTH }, () => "a").join("/"));
    expect(tree.counts.get(place.folder)).toBe(1);
    expect(folderChain(name)).toHaveLength(MAX_TREE_DEPTH);
  });

  it("places a file at exactly the depth cap in the deepest folder, unflattened", () => {
    const name = `${Array.from({ length: MAX_TREE_DEPTH }, () => "dir").join("/")}/x.txt`;
    const place = folderOfName(name);
    expect(place.flattened).toBe(false);
    expect(place.folder).toBe(Array.from({ length: MAX_TREE_DEPTH }, () => "dir").join("/"));
  });

  it("sorts 50,000 entries at depth 20 in linear time", () => {
    const prefix = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("/");
    const entries: ZipEntry[] = Array.from({ length: 50_000 }, (_, i) => ent(`${prefix}/f${i}.txt`));
    const started = performance.now();
    const tree = buildZipFolderTree(entries);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(2000);
    expect(tree.files).toBe(50_000);
    expect(tree.folders.size).toBe(20);
    expect(tree.counts.get("l1")).toBe(50_000);
    expect(tree.counts.get(prefix)).toBe(50_000);
    expect(tree.children.get("")).toEqual(["l1"]);
  });

  it("clips only what is shown, keeping the raw name for extraction", () => {
    const raw = `${"z".repeat(MAX_SHOWN_NAME)}tail`;
    const shown = clipName(raw);
    expect(shown).toHaveLength(MAX_SHOWN_NAME + 1);
    expect(shown.endsWith("…")).toBe(true);
    expect(raw.endsWith("tail")).toBe(true);
    expect(clipName("short.txt")).toBe("short.txt");
  });
});

describe("decodeText", () => {
  it("honours BOMs and falls back to Windows-1252", () => {
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]))).toBe("hi");
    expect(decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toBe("café");
  });
});

describe("resolvePath", () => {
  it("joins relative targets, handles .., absolute paths, anchors and escapes", () => {
    expect(resolvePath("ppt/slides/slide1.xml", "../media/image1.png")).toBe("ppt/media/image1.png");
    expect(resolvePath("OEBPS/text/ch1.xhtml", "../images/a%20b.jpg")).toBe("OEBPS/images/a b.jpg");
    expect(resolvePath("word/document.xml", "/word/media/x.png")).toBe("word/media/x.png");
    expect(resolvePath("OEBPS/toc.ncx", "ch2.xhtml#sec1")).toBe("OEBPS/ch2.xhtml");
  });
});

describe("hexRows", () => {
  it("formats offset, hex and ASCII columns", () => {
    const rows = hexRows(new Uint8Array([0x48, 0x69, 0x00, 0xff]), 16);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(/^00000010  48 69 00 ff/);
    expect(rows[0]).toMatch(/\|Hi\.\.\|$/);
  });
});
