import { describe, it, expect } from "vitest";
import {
  MAX_CONTENT_PX,
  MAX_NEEDLE_BYTES,
  asciiChar,
  findBytes,
  formatSelection,
  hexPair,
  hexRows,
  inspectBytes,
  parseHexNeedle,
  parseOffset,
  rowScrollTop,
  rowWindow,
  textNeedle,
} from "../../src/core/hex";
import { searchBytes } from "../../src/viewers/hex/hex-search";
import type { FileSource } from "../../src/core/types";

const bytes = (...values: number[]) => new Uint8Array(values);

function sourceOf(bytesIn: Uint8Array): FileSource {
  return {
    id: "hex",
    name: "t.bin",
    size: bytesIn.byteLength,
    readAll: async () => bytesIn.buffer.slice(0) as ArrayBuffer,
    readRange: async (start: number, end: number) => bytesIn.buffer.slice(start, end) as ArrayBuffer,
    url: async () => "blob:hex",
    release: () => {},
  };
}

describe("hexRows", () => {
  it("keeps the classic dump text, padded offsets and a gap at the halfway byte", () => {
    const rows = hexRows(bytes(0x48, 0x69, 0x00, 0xff), 16);
    // 12 missing byte slots of three spaces, the halfway gap, then the ASCII separator.
    expect(rows).toEqual([`00000010  48 69 00 ff${" ".repeat(38)} |Hi..|`]);
  });

  it("takes a bytes-per-row setting", () => {
    const rows = hexRows(new Uint8Array(16), 0, 8);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.startsWith("00000000  00 00 00 00  00 00 00 00")).toBe(true);
    expect(rows[1]!.startsWith("00000008  00")).toBe(true);
  });
});

describe("byte formatting", () => {
  it("prints two-digit lowercase hex and a printable-only ASCII column", () => {
    expect(hexPair(0x0a)).toBe("0a");
    expect(hexPair(0xff)).toBe("ff");
    expect(asciiChar(0x41)).toBe("A");
    expect(asciiChar(0x1f)).toBe(".");
    expect(asciiChar(0x7f)).toBe(".");
    expect(asciiChar(0xe9)).toBe(".");
  });

  it("copies the selection as hex, spaced hex, ASCII, a C array and base64", () => {
    const sample = bytes(0x48, 0x69, 0x00, 0xff);
    expect(formatSelection(sample, "hex")).toBe("486900ff");
    expect(formatSelection(sample, "spaced")).toBe("48 69 00 ff");
    expect(formatSelection(sample, "ascii")).toBe("Hi..");
    expect(formatSelection(sample, "c")).toBe("0x48, 0x69, 0x00, 0xff");
    expect(formatSelection(sample, "base64")).toBe("SGkA/w==");
  });
});

describe("parseOffset", () => {
  it("accepts hex with 0x, bare hex with letters, and plain decimal", () => {
    expect(parseOffset("0x1a")).toBe(26);
    expect(parseOffset(" 0X1A ")).toBe(26);
    expect(parseOffset("1A2B")).toBe(6699);
    expect(parseOffset("6699")).toBe(6699);
    expect(parseOffset("0")).toBe(0);
  });

  it("rejects garbage instead of guessing", () => {
    expect(parseOffset("")).toBeNull();
    expect(parseOffset("nope")).toBeNull();
    expect(parseOffset("-5")).toBeNull();
    expect(parseOffset("0xzz")).toBeNull();
  });
});

describe("search needles", () => {
  it("parses hex byte strings, tolerating spaces, commas and 0x prefixes", () => {
    expect(parseHexNeedle("DE AD BE EF")).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(parseHexNeedle("deadbeef")).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(parseHexNeedle("0xde, 0xad")).toEqual([0xde, 0xad]);
    expect(parseHexNeedle("de adb")).toBeNull();
    expect(parseHexNeedle("")).toBeNull();
    expect(parseHexNeedle("zz")).toBeNull();
  });

  it("encodes text as UTF-8 or UTF-16LE", () => {
    expect(textNeedle("Hi", "utf-8")).toEqual([0x48, 0x69]);
    expect(textNeedle("Hi", "utf-16le")).toEqual([0x48, 0x00, 0x69, 0x00]);
    expect(textNeedle("é", "utf-8")).toEqual([0xc3, 0xa9]);
  });
});

describe("findBytes", () => {
  const three = new Uint8Array([..."abcabcabc"].map((c) => c.charCodeAt(0)));
  const hay = new Uint8Array([..."abcabCabc"].map((c) => c.charCodeAt(0)));

  it("finds every occurrence from an offset, with a limit", () => {
    const needle = textNeedle("abc", "utf-8");
    expect(findBytes(three, needle)).toEqual([0, 3, 6]);
    expect(findBytes(three, needle, { from: 1 })).toEqual([3, 6]);
    expect(findBytes(three, needle, { limit: 2 })).toEqual([0, 3]);
  });

  it("optionally ignores ASCII case and never matches an empty needle", () => {
    expect(findBytes(hay, textNeedle("ABC", "utf-8"), { ignoreAsciiCase: true })).toEqual([0, 3, 6]);
    expect(findBytes(hay, textNeedle("ABC", "utf-8"))).toEqual([]);
    expect(findBytes(new Uint8Array([..."xxABC"].map((c) => c.charCodeAt(0))), textNeedle("ABC", "utf-8"))).toEqual([2]);
    expect(findBytes(hay, new Uint8Array())).toEqual([]);
  });

  it("scans 1 MB with a 1,024-byte needle without the naive quadratic walk", () => {
    const haystack = new Uint8Array(1024 * 1024).fill(0x41);
    const needle = new Uint8Array(1024).fill(0x41);
    needle[1023] = 0x42; // AAAA…AB is the worst case for a byte-by-byte scanner.
    const started = performance.now();
    expect(findBytes(haystack, needle)).toEqual([]);
    // ~1 s naive, a few ms with a linear matcher; 400 ms leaves room for a slow machine.
    expect(performance.now() - started).toBeLessThan(400);
  });
});

describe("searchBytes", () => {
  it("streams the file in chunks and still catches matches across chunk boundaries", async () => {
    const text = "needle---needle"; // second hit starts at 9, straddles a 8-byte chunk boundary
    const source = sourceOf(new Uint8Array([...text].map((c) => c.charCodeAt(0))));
    const result = await searchBytes(source, textNeedle("needle", "utf-8"), { chunk: 8 });
    expect(result.hits).toEqual([0, 9]);
    expect(result.cancelled).toBe(false);
  });

  it("reports a match that starts in one chunk and ends in the next, exactly once", async () => {
    // "needle" starts at 3 (chunk 1 is bytes 0–7) and ends at 9 (chunk 2 is byte 8).
    const text = "xxxneedle";
    const source = sourceOf(new Uint8Array([...text].map((c) => c.charCodeAt(0))));
    const result = await searchBytes(source, textNeedle("needle", "utf-8"), { chunk: 8 });
    expect(result.hits).toEqual([3]);
  });

  it("caps the needle at 1,024 bytes with a clear message", async () => {
    expect(MAX_NEEDLE_BYTES).toBe(1024);
    const source = sourceOf(new Uint8Array(64));
    await expect(searchBytes(source, new Array(1025).fill(0x41))).rejects.toThrow(
      "Search needle is 1025 bytes; the limit is 1024 bytes",
    );
  });

  it("lets findBytes alone enforce the needle limit", async () => {
    let reads = 0;
    const source: FileSource = {
      ...sourceOf(new Uint8Array(64)),
      readRange: async (start, end) => {
        reads += 1;
        return new ArrayBuffer(Math.max(0, end - start));
      },
    };
    await expect(searchBytes(source, new Array(MAX_NEEDLE_BYTES + 1).fill(0x41), { chunk: 8 })).rejects.toThrow(
      `Search needle is ${MAX_NEEDLE_BYTES + 1} bytes; the limit is ${MAX_NEEDLE_BYTES} bytes`,
    );
    // The limit lives in findBytes, so searchBytes has already read its first chunk.
    expect(reads).toBe(1);
  });

  it("reports progress and stops when cancelled", async () => {
    const source = sourceOf(new Uint8Array(64).fill(0x41));
    const progress: number[] = [];
    const ctrl = new AbortController();
    const result = await searchBytes(source, textNeedle("A", "utf-8"), {
      chunk: 16,
      signal: ctrl.signal,
      onProgress: (scanned, total) => {
        progress.push(scanned);
        expect(total).toBe(64);
        if (scanned === 16) ctrl.abort();
      },
    });
    expect(progress).toEqual([16]);
    expect(result.cancelled).toBe(true);
    expect(result.scanned).toBe(16);
    expect(result.hits).toHaveLength(16);
  });
});

describe("inspectBytes", () => {
  const value = (rows: ReturnType<typeof inspectBytes>, label: string) =>
    rows.find((row) => row.label === label)?.value;

  it("decodes integers in both endiannesses from the bytes it is given", () => {
    const rows = inspectBytes(bytes(0x01, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00));
    expect(value(rows, "int8")).toBe("1");
    expect(value(rows, "uint16 LE")).toBe("513");
    expect(value(rows, "uint16 BE")).toBe("258");
    expect(value(rows, "int32 LE")).toBe("513");
    expect(value(rows, "uint64 LE")).toBe("513");
  });

  it("shows a dash for widths the selection cannot fill yet", () => {
    const rows = inspectBytes(bytes(0x41, 0x42));
    expect(value(rows, "int8")).toBe("65");
    expect(value(rows, "float32 LE")).toBe("—");
    expect(value(rows, "uint64 BE")).toBe("—");
  });

  it("decodes floats, a UTF-8 character and a FILETIME timestamp", () => {
    const one = inspectBytes(bytes(0x00, 0x00, 0x80, 0x3f));
    expect(value(one, "float32 LE")).toBe("1");

    const eAcute = inspectBytes(bytes(0xc3, 0xa9));
    expect(value(eAcute, "UTF-8 char")).toBe("é");
    expect(value(eAcute, "Code point")).toBe("U+00E9");

    // 116444736000000000 hundred-nanosecond ticks after 1601 = the Unix epoch.
    const filetime = bytes(0x00, 0x80, 0x3e, 0xd5, 0xde, 0xb1, 0x9d, 0x01);
    expect(value(inspectBytes(filetime), "Windows FILETIME")).toBe("1970-01-01T00:00:00.000Z");
  });
});

describe("rowWindow", () => {
  const base = { viewHeight: 600, zoom: 1, rowHeight: 20, maxContentPx: MAX_CONTENT_PX };

  it("maps the scrollbar onto rows one-to-one while the file is small", () => {
    const top = rowWindow({ ...base, totalRows: 100, scrollTop: 0 });
    expect(top.firstRow).toBe(0);
    expect(top.count).toBe(34);
    expect(top.padPx).toBe(0);

    const scrolled = rowWindow({ ...base, totalRows: 100, scrollTop: 200 });
    expect(scrolled.firstRow).toBe(8); // 2 overscan rows above the viewport top row 10
    expect(scrolled.padPx).toBe(160);
    expect(scrolled.spacerPx).toBe(2000);
  });

  it("still reaches the last row of a file too big for the browser's scroll height", () => {
    const totalRows = 10_000_000; // 160 MB at 16 bytes per row
    const spacerPx = MAX_CONTENT_PX;
    const maxScroll = spacerPx - base.viewHeight;
    const end = rowWindow({ ...base, totalRows, scrollTop: maxScroll });
    expect(end.firstRow).toBeGreaterThan(totalRows - 40);
    expect(end.firstRow + end.count).toBe(totalRows);
    expect(end.padPx).toBeLessThanOrEqual(spacerPx);
    expect(rowWindow({ ...base, totalRows, scrollTop: 0 }).firstRow).toBe(0);
  });

  it("gives the window more rows when zoomed out", () => {
    const zoomedOut = rowWindow({ ...base, totalRows: 100, scrollTop: 0, zoom: 0.5 });
    expect(zoomedOut.count).toBe(64);
  });

  it("puts the window where the scroll position is, with no blank gap deep in a 4 GB file", () => {
    const totalRows = 268_435_456; // 4 GB at 16 bytes per row
    const maxScroll = MAX_CONTENT_PX - base.viewHeight;
    for (const fraction of [0.25, 0.5, 0.75, 0.99]) {
      const scrollTop = maxScroll * fraction;
      const win = rowWindow({ ...base, totalRows, scrollTop });
      // padPx and scrollTop share one mapping, so the first rendered row sits at the viewport top
      // (compressed scroll space makes two overscan rows sub-pixel).
      expect(win.padPx - scrollTop).toBeLessThanOrEqual(1);
      expect(win.padPx - scrollTop).toBeGreaterThanOrEqual(-2 * base.rowHeight);
    }
  });

  it("keeps the caret row inside the viewport after a go-to deep in a 4 GB file", () => {
    const totalRows = 268_435_456;
    const rowIndex = 0xf0000000 / 16; // Ctrl+G 0xF0000000 at 16 bytes per row
    const top = rowScrollTop({ ...base, totalRows, rowIndex });
    const win = rowWindow({ ...base, totalRows, scrollTop: top });
    const caretTop = win.padPx + (rowIndex - win.firstRow) * base.rowHeight - top;
    expect(caretTop).toBeGreaterThanOrEqual(0);
    expect(caretTop).toBeLessThan(base.viewHeight);
  });

  it("puts a row back where rowWindow finds it, past the scroll cap too", () => {
    const totalRows = 268_435_456; // 4 GB at 16 bytes per row
    for (const rowIndex of [123_456_789, 251_658_240, totalRows - 1]) {
      const top = rowScrollTop({ ...base, totalRows, rowIndex });
      const win = rowWindow({ ...base, totalRows, scrollTop: top });
      expect(win.firstRow).toBeLessThanOrEqual(rowIndex);
      expect(win.firstRow + win.count).toBeGreaterThan(rowIndex);
    }
    const smallTop = rowScrollTop({ ...base, totalRows: 100, rowIndex: 50 });
    expect(smallTop).toBe(700);
    expect(rowWindow({ ...base, totalRows: 100, scrollTop: smallTop }).firstRow).toBe(33);
  });
});
