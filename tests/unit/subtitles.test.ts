import { describe, expect, it } from "vitest";
import {
  SubtitleError,
  cueAt,
  decodeSubtitleBytes,
  detectSubtitleFormat,
  parseSubtitles,
  shiftCues,
} from "../../src/core/subtitles";

const bytesOf = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer as ArrayBuffer;

const utf16leBytes = (s: string): ArrayBuffer => {
  const buf = new Uint8Array(2 + s.length * 2);
  new DataView(buf.buffer).setUint16(0, 0xfeff, true);
  for (let i = 0; i < s.length; i++) {
    new DataView(buf.buffer).setUint16(2 + i * 2, s.charCodeAt(i), true);
  }
  return buf.buffer;
};

const utf16beBytes = (s: string): ArrayBuffer => {
  const buf = new Uint8Array(2 + s.length * 2);
  buf[0] = 0xfe;
  buf[1] = 0xff;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    buf[2 + i * 2] = c >> 8;
    buf[3 + i * 2] = c & 0xff;
  }
  return buf.buffer;
};

describe("decodeSubtitleBytes", () => {
  it("decodes UTF-8 with and without a BOM", () => {
    expect(decodeSubtitleBytes(bytesOf("héllo"))).toBe("héllo");
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new Uint8Array(bytesOf("héllo"))]);
    expect(decodeSubtitleBytes(withBom.buffer as ArrayBuffer)).toBe("héllo");
  });

  it("decodes UTF-16LE and UTF-16BE via their BOMs", () => {
    expect(decodeSubtitleBytes(utf16leBytes("café"))).toBe("café");
    expect(decodeSubtitleBytes(utf16beBytes("café"))).toBe("café");
  });

  it("falls back to windows-1252 when the bytes are not valid UTF-8", () => {
    const bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9]); // "café" in windows-1252
    expect(decodeSubtitleBytes(bytes.buffer as ArrayBuffer)).toBe("café");
  });
});

describe("detectSubtitleFormat", () => {
  it("detects by content before extension", () => {
    expect(detectSubtitleFormat("WEBVTT\n\n00:00.000 --> 00:01.000\nHi")).toBe("vtt");
    expect(detectSubtitleFormat("WEBVTT\n\n00:00.000 --> 00:01.000\nHi", "clip.srt")).toBe("vtt");
    expect(detectSubtitleFormat("[Script Info]\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hi")).toBe("ass");
    expect(detectSubtitleFormat("1\n00:00:01,000 --> 00:00:02,000\nHi")).toBe("srt");
  });

  it("falls back to the extension", () => {
    expect(detectSubtitleFormat("gibberish", "Movie.VTT")).toBe("vtt");
    expect(detectSubtitleFormat("gibberish", "movie.srt")).toBe("srt");
    expect(detectSubtitleFormat("gibberish", "C:\\subs\\movie.SSA")).toBe("ass");
    expect(detectSubtitleFormat("gibberish", "notes.txt")).toBeNull();
    expect(detectSubtitleFormat("gibberish")).toBeNull();
  });
});

describe("SRT", () => {
  it("parses CRLF, missing indexes, dot milliseconds, tags and blank lines", () => {
    const srt = [
      "1\r",
      "00:00:01,000 --> 00:00:03,500\r",
      '<i>Hello</i> <font color="#fff">world</font>\r',
      "{\\an8}Second line\r",
      "\r",
      "\r",
      "00:00:04.5 --> 00:00:06.000\r",
      "No index, dot separator   ",
    ].join("\n");

    const cues = parseSubtitles(bytesOf(srt));
    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({ start: 1, end: 3.5, text: "Hello world\nSecond line" });
    expect(cues[1]).toEqual({ start: 4.5, end: 6, text: "No index, dot separator" });
  });

  it("drops empty and zero-length cues and sorts stably by start", () => {
    const srt = [
      "5",
      "00:00:05,000 --> 00:00:05,000",
      "empty duration",
      "",
      "6",
      "00:00:06,000 --> 00:00:07,000",
      "<i> </i>",
      "",
      "2",
      "00:00:02,000 --> 00:00:03,000",
      "second",
      "",
      "1",
      "00:00:02,000 --> 00:00:04,000",
      "first",
    ].join("\n");

    const cues = parseSubtitles(bytesOf(srt));
    // Both start at 2; a stable sort keeps the file order.
    expect(cues.map((c) => c.text)).toEqual(["second", "first"]);
  });
});

describe("WebVTT", () => {
  it("skips NOTE, STYLE and REGION, strips tags, decodes entities and settings", () => {
    const vtt = [
      "WEBVTT - English",
      "Kind: captions",
      "",
      "NOTE this is a comment",
      "",
      "STYLE",
      "::cue { color: white }",
      "",
      "REGION",
      "id:fred width:40%",
      "",
      "intro",
      "00:01.000 --> 00:03.000 align:start position:10%",
      "<v Bob>Hello &amp; welcome</v>",
      "",
      "00:00:04.500 --> 00:00:06.000",
      "<c.yellow>Second</c> line",
      "",
      "00:07.000 --> 00:08.000",
      "&lt;i&gt; &amp; &gt; &nbsp;done",
    ].join("\r\n");

    const cues = parseSubtitles(bytesOf(vtt), "movie.vtt");
    expect(cues).toHaveLength(3);
    expect(cues[0]).toEqual({ start: 1, end: 3, text: "Hello & welcome" });
    expect(cues[1]).toEqual({ start: 4.5, end: 6, text: "Second line" });
    expect(cues[2]).toEqual({ start: 7, end: 8, text: "<i> & > \u00a0done" });
  });
});

describe("ASS/SSA", () => {
  const header = [
    "[Script Info]",
    "Title: Test",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  it("uses the Format order and keeps commas inside Text", () => {
    const ass = [
      ...header,
      "Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,Hello, world\\NSecond line",
      "Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,{\\i1}Italic{\\i0} and\\hline",
      "Dialogue: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 0",
    ].join("\n");

    const cues = parseSubtitles(bytesOf(ass), "subs.ass");
    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({ start: 1, end: 3.5, text: "Hello, world\nSecond line" });
    expect(cues[1]).toEqual({ start: 4, end: 5, text: "Italic and line" });
  });

  it("finds Start, End and Text at any position in a custom Format line", () => {
    const ass = [
      "[Script Info]",
      "[Events]",
      "Format: Layer, End, Start, Style, Text",
      "Dialogue: 0,0:00:03.00,0:00:01.00,Default,Hi, there",
    ].join("\n");

    const cues = parseSubtitles(bytesOf(ass));
    expect(cues).toEqual([{ start: 1, end: 3, text: "Hi, there" }]);
  });

  it("parses SSA files that omit the Format line", () => {
    const ssa = [
      "[Script Info]",
      "[Events]",
      "Dialogue: Marked=0,0:00:08.00,0:00:09.00,Default,,0,0,0,,SSA line",
    ].join("\n");

    const cues = parseSubtitles(bytesOf(ssa), "old.ssa");
    expect(cues).toEqual([{ start: 8, end: 9, text: "SSA line" }]);
  });
});

describe("cueAt", () => {
  const cues = [
    { start: 0, end: 10, text: "A" },
    { start: 2, end: 4, text: "B" },
    { start: 3, end: 6, text: "C" },
    { start: 10, end: 12, text: "D" },
  ];

  it("returns every overlapping cue in start order", () => {
    expect(cueAt(cues, 3).map((c) => c.text)).toEqual(["A", "B", "C"]);
    expect(cueAt(cues, 4).map((c) => c.text)).toEqual(["A", "C"]);
    expect(cueAt(cues, 10).map((c) => c.text)).toEqual(["D"]);
    expect(cueAt(cues, -1)).toEqual([]);
    expect(cueAt(cues, 99)).toEqual([]);
  });
});

describe("shiftCues", () => {
  it("returns shifted copies without mutating the input", () => {
    const cues = [
      { start: 0, end: 1, text: "a" },
      { start: 2, end: 3, text: "b" },
    ];
    const shifted = shiftCues(cues, 1.5);
    expect(shifted).toEqual([
      { start: 1.5, end: 2.5, text: "a" },
      { start: 3.5, end: 4.5, text: "b" },
    ]);
    expect(cues[0]!.start).toBe(0);
  });
});

describe("parseSubtitles limits and errors", () => {
  it("throws SubtitleError for input that holds no subtitles", () => {
    expect(() => parseSubtitles(new Uint8Array([0xff, 0x00, 0x01, 0x02]).buffer as ArrayBuffer)).toThrow(SubtitleError);
    expect(() => parseSubtitles(new ArrayBuffer(0))).toThrow(SubtitleError);
  });

  it("throws SubtitleError for files over 20 MB", () => {
    expect(() => parseSubtitles(new ArrayBuffer(20 * 1024 * 1024 + 1))).toThrow(SubtitleError);
  });

  it("parses a 50,000-cue file in under 500 ms", () => {
    const blocks: string[] = [];
    for (let i = 1; i <= 50_000; i++) {
      const start = i * 2;
      const hh = String(Math.floor(start / 3600)).padStart(2, "0");
      const mm = String(Math.floor(start / 60) % 60).padStart(2, "0");
      const ss = String(start % 60).padStart(2, "0");
      blocks.push(`${i}\n${hh}:${mm}:${ss},000 --> ${hh}:${mm}:${ss},900\nLine ${i}`);
    }
    const srt = blocks.join("\n\n");

    const started = performance.now();
    const cues = parseSubtitles(bytesOf(srt));
    const elapsed = performance.now() - started;

    expect(cues).toHaveLength(50_000);
    expect(cues[0]).toEqual({ start: 2, end: 2.9, text: "Line 1" });
    expect(elapsed).toBeLessThan(500);
  });
});
