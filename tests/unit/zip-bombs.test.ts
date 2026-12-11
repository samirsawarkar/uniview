// Adversarial archives from the Codex re-review (aes run aes-d9f453e8d014, finding 1).
import { describe, expect, it } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { assertZipWithinBudget, listZip, MAX_PACKAGE_BYTES, MAX_ZIP_ENTRIES, readZipEntries, readZipEntriesFromSource, readZipListingFromSource, ZipPackage } from "../../src/core/zip";
import type { FileSource } from "../../src/core/types";
import { CorruptFileError } from "../../src/core/errors";

/** Rewrite the declared uncompressed size of every central-directory entry named `name`. */
function forgeDeclaredSize(zip: Uint8Array, name: string, size: number): Uint8Array {
  const b = zip.slice();
  const v = new DataView(b.buffer);
  const n = strToU8(name);
  for (let i = 0; i + 46 < b.length; i++) {
    if (v.getUint32(i, true) !== 0x02014b50) continue;
    const len = v.getUint16(i + 28, true);
    const got = b.subarray(i + 46, i + 46 + len);
    if (len === n.length && got.every((c, k) => c === n[k])) v.setUint32(i + 24, size, true);
  }
  return b;
}

/** Concatenate two archives' entries so the same name appears twice (central directory of the first + second). */
function duplicateNames(): Uint8Array {
  const a = zipSync({ "x.bin": new Uint8Array(400_000) }, { level: 9 });
  // Build an archive with two entries, then rename the second to collide with the first.
  const two = zipSync({ "x.bin": new Uint8Array(400_000), "y.bin": new Uint8Array(400_000) }, { level: 9 });
  const b = two.slice();
  for (let i = 0; i + 5 < b.length; i++) if (b[i] === 0x79 && b[i + 1] === 0x2e && b[i + 2] === 0x62 && b[i + 3] === 0x69 && b[i + 4] === 0x6e) b[i] = 0x78; // y.bin -> x.bin
  void a;
  return b;
}

describe("bounded ZIP extraction", () => {
  it("lists a duplicated name once and inflates it once", () => {
    const zip = duplicateNames();
    expect(listZip(zip).map((e) => e.name)).toEqual(["x.bin"]);
    expect(() => readZipEntries(zip, () => true, 500_000)).not.toThrow();
    expect([...readZipEntries(zip, () => true, 500_000).values()][0]!.length).toBe(400_000);
  });

  it("refuses a stored entry larger than it declares", () => {
    const zip = forgeDeclaredSize(zipSync({ "s.bin": [new Uint8Array(100_000), { level: 0 }] }), "s.bin", 1);
    expect(() => new ZipPackage(zip, 10).bytesOf("s.bin")).toThrow(CorruptFileError);
    expect(() => new ZipPackage(zip).bytesOf("s.bin")).toThrow(/larger than this archive says/);
  });

  it("stops inflating a deflated entry that lies about its size, before finishing", () => {
    const zip = forgeDeclaredSize(zipSync({ "d.bin": new Uint8Array(5_000_000) }, { level: 9 }), "d.bin", 10);
    expect(() => new ZipPackage(zip).bytesOf("d.bin")).toThrow(/larger than this archive says/);
  });

  it("enforces the package budget on real output, not declarations", () => {
    const big = new Uint8Array(600_000);
    const zip = forgeDeclaredSize(forgeDeclaredSize(zipSync({ "a.bin": big, "b.bin": big }, { level: 9 }), "a.bin", 600_000), "b.bin", 600_000);
    const pkg = new ZipPackage(zip, 1_000_000);
    expect(pkg.bytesOf("a.bin")!.length).toBe(600_000);
    expect(() => pkg.bytesOf("b.bin")).toThrow(/expands to more than/);
  });

  it("assertZipWithinBudget proves a whole archive before a library inflates it", () => {
    const ok = zipSync({ "a.txt": strToU8("hello"), "b.txt": strToU8("world") });
    expect(assertZipWithinBudget(ok)).toBe(10);
    const bomb = zipSync({ "a.bin": new Uint8Array(3_000_000), "b.bin": new Uint8Array(3_000_000) }, { level: 9 });
    expect(() => assertZipWithinBudget(bomb, 4_000_000)).toThrow(CorruptFileError);
  });

  it("rejects truncated archives clearly", () => {
    const zip = zipSync({ "a.txt": strToU8("hello") });
    expect(() => listZip(zip.subarray(0, zip.length - 10))).toThrow(CorruptFileError);
    expect(() => listZip(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0]))).toThrow(/end-of-central-directory/);
  });

  it("assertZipWithinBudget checks entries beyond MAX_ZIP_ENTRIES", () => {
    // Build 1 real bomb entry at offset 0, then 200,000 dummy CD entries, then the bomb's CD entry at index 200,000.
    const bombZip = zipSync({ "bomb.bin": new Uint8Array(5_000_000) }, { level: 9 });
    const bombV = new DataView(bombZip.buffer, bombZip.byteOffset, bombZip.byteLength);
    // Find EOCD of bombZip to get its CD offset/size
    let bombEocd = bombZip.length - 22;
    while (bombEocd >= 0 && bombV.getUint32(bombEocd, true) !== 0x06054b50) bombEocd--;
    const bombCdOffset = bombV.getUint32(bombEocd + 16, true);
    const bombCdSize = bombV.getUint32(bombEocd + 12, true);
    const bombLocal = bombZip.subarray(0, bombCdOffset);
    const bombCd = bombZip.subarray(bombCdOffset, bombCdOffset + bombCdSize);

    // 200,000 dummy stored empty entries: 6-byte unique name, 52-byte CD record each.
    const dummyCount = MAX_ZIP_ENTRIES;
    const nameLen = 6;
    const dummyCdRecSize = 46 + nameLen;
    const totalCdSize = dummyCount * dummyCdRecSize + bombCd.length;
    const totalCount = dummyCount + 1;
    // ZIP64 EOCD (56) + ZIP64 locator (20) + classic EOCD (22) = 98 bytes
    const out = new Uint8Array(bombLocal.length + totalCdSize + 98);
    out.set(bombLocal, 0);
    const v = new DataView(out.buffer);
    let p = bombLocal.length;
    for (let i = 0; i < dummyCount; i++) {
      v.setUint32(p, 0x02014b50, true);
      v.setUint16(p + 28, nameLen, true);
      const s = i.toString(36).padStart(nameLen, "0");
      for (let k = 0; k < nameLen; k++) out[p + 46 + k] = s.charCodeAt(k);
      p += dummyCdRecSize;
    }
    out.set(bombCd, p);
    p += bombCd.length;

    const zip64EocdOffset = p;
    v.setUint32(p, 0x06064b50, true);
    v.setBigUint64(p + 4, 44n, true);
    v.setBigUint64(p + 24, BigInt(totalCount), true);
    v.setBigUint64(p + 32, BigInt(totalCount), true);
    v.setBigUint64(p + 40, BigInt(totalCdSize), true);
    v.setBigUint64(p + 48, BigInt(bombLocal.length), true);
    p += 56;

    v.setUint32(p, 0x07064b50, true);
    v.setBigUint64(p + 8, BigInt(zip64EocdOffset), true);
    v.setUint32(p + 16, 1, true);
    p += 20;

    v.setUint32(p, 0x06054b50, true);
    v.setUint16(p + 10, 0xffff, true);
    v.setUint32(p + 12, 0xffffffff, true);
    v.setUint32(p + 16, 0xffffffff, true);

    expect(() => assertZipWithinBudget(out, 4_000_000)).toThrow(CorruptFileError);
  });

  it("enforces the shared 1 GB budget across multi-file Save/open", async () => {
    // 3 entries of 400 MB each = 1.2 GB > MAX_PACKAGE_BYTES (1 GB), each < MAX_ENTRY_BYTES (512 MB).
    const partSize = 400 * 1024 * 1024;
    const single = zipSync({ "p1.bin": new Uint8Array(partSize) }, { level: 9 });
    const sv = new DataView(single.buffer, single.byteOffset, single.byteLength);
    let eocd = single.length - 22;
    while (eocd >= 0 && sv.getUint32(eocd, true) !== 0x06054b50) eocd--;
    const cdOffset = sv.getUint32(eocd + 16, true);
    const cdSize = sv.getUint32(eocd + 12, true);
    const localRec = single.subarray(0, cdOffset);
    const cdRec = single.subarray(cdOffset, cdOffset + cdSize);

    const out = new Uint8Array(localRec.length * 3 + cdRec.length * 3 + 22);
    const v = new DataView(out.buffer);
    let p = 0;
    const offsets: number[] = [];
    for (let i = 0; i < 3; i++) {
      offsets.push(p);
      out.set(localRec, p);
      out[p + 30 + 1] = 0x31 + i; // p1.bin, p2.bin, p3.bin
      p += localRec.length;
    }
    const totalCdOffset = p;
    for (let i = 0; i < 3; i++) {
      out.set(cdRec, p);
      out[p + 46 + 1] = 0x31 + i;
      v.setUint32(p + 42, offsets[i]!, true);
      p += cdRec.length;
    }
    v.setUint32(p, 0x06054b50, true);
    v.setUint16(p + 8, 3, true);
    v.setUint16(p + 10, 3, true);
    v.setUint32(p + 12, cdRec.length * 3, true);
    v.setUint32(p + 16, totalCdOffset, true);

    const source: FileSource = {
      id: "multi-1gb",
      name: "multi.zip",
      size: out.byteLength,
      readAll: async () => out.buffer as ArrayBuffer,
      readRange: async (start, end) => out.slice(start, end).buffer as ArrayBuffer,
      url: async () => "blob:multi",
      release() {},
    };
    const listing = await readZipListingFromSource(source);
    await expect(readZipEntriesFromSource(source, listing.entries, MAX_PACKAGE_BYTES)).rejects.toThrow(CorruptFileError);
  }, 30_000);
});
