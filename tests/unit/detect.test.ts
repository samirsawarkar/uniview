import { describe, expect, it } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { detect, extOf, looksLikeText, zipLocalNames, classifyZipEntries } from "../../src/core/detect";

const bytes = (...xs: number[]) => new Uint8Array(xs);
const text = (s: string) => new TextEncoder().encode(s);

describe("extOf", () => {
  it("handles ordinary, missing, dotfile and path names", () => {
    expect(extOf("Report.PDF")).toBe("pdf");
    expect(extOf("C:\\a\\b\\photo.jpeg")).toBe("jpeg");
    expect(extOf("README")).toBe("");
    expect(extOf(".gitignore")).toBe("gitignore");
    expect(extOf("archive.tar.gz")).toBe("gz");
    expect(extOf("trailing.")).toBe("");
  });
});

describe("detect by signature", () => {
  it.each([
    ["x.bin", text("%PDF-1.7\n"), "pdf"],
    ["x", bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), "image"],
    ["x", bytes(0xff, 0xd8, 0xff, 0xe0), "image"],
    ["x", text("GIF89a...."), "image"],
    ["x", bytes(0x49, 0x49, 0x2a, 0x00), "tiff"],
    ["x", text("OggS\0\0\0"), "audio"],
    ["x.ogv", text("OggS\0\0\0"), "video"],
    ["x", text("fLaC\0\0"), "audio"],
    ["x", text("ID3\u0004\0"), "audio"],
    ["x", text("wOF2abcd"), "font"],
    ["x", bytes(0x1a, 0x45, 0xdf, 0xa3), "video"],
  ])("%s -> %s", (name, head, kind) => {
    expect(detect(name, head).kind).toBe(kind);
  });

  it("reads MP4, AVIF and HEIC brands", () => {
    const ftyp = (brand: string) => new Uint8Array([0, 0, 0, 0x18, ...text("ftyp" + brand)]);
    expect(detect("clip", ftyp("isom")).kind).toBe("video");
    expect(detect("song.m4a", ftyp("M4A ")).kind).toBe("audio");
    expect(detect("pic", ftyp("avif")).kind).toBe("image");
    const heic = detect("pic.heic", ftyp("heic"));
    expect(heic.kind).toBe("binary");
    expect(heic.label).toMatch(/HEIC/);
  });

  it("recognises .ttc/.otc collections by extension and ttcf signature", () => {
    const ttcf = new Uint8Array([0x74, 0x74, 0x63, 0x66, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02]);
    expect(detect("Fonts.ttc", ttcf).kind).toBe("font");
    expect(detect("Fonts.otc", ttcf).kind).toBe("font");
    const noExt = detect("noext", ttcf);
    expect(noExt.kind).toBe("font");
    expect(noExt.by).toBe("signature");
  });

  it("recognises .ttc/.otc by extension when the head has no ttcf signature", () => {
    for (const name of ["Fonts.ttc", "Fonts.otc", "FONTS.TTC"]) {
      const d = detect(name, new Uint8Array(0));
      expect(d.kind).toBe("font");
      expect(d.by).toBe("extension");
    }
    const truncated = detect("Fonts.ttc", bytes(0x00, 0x01, 0x00, 0x00, 0x00, 0x05));
    expect(truncated.kind).toBe("font");
  });

  it("lets the signature win over a wrong extension", () => {
    const d = detect("photo.pdf", bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a));
    expect(d.kind).toBe("image");
    expect(d.by).toBe("signature");
  });

  it("detects MPEG-TS by sync bytes and keeps .ts as TypeScript", () => {
    const ts = new Uint8Array(400);
    ts[0] = ts[188] = ts[376] = 0x47;
    expect(detect("movie.ts", ts).kind).toBe("video");
    const code = detect("app.ts", text("export const x: number = 1;\n"));
    expect(code.kind).toBe("text");
    expect(code.language).toBe("typescript");
  });

  it("splits camera .ts/.mts/.m2ts video from TypeScript sources by content", () => {
    // 188-byte transport stream packets (plain TS).
    const ts188 = new Uint8Array(400);
    ts188[0] = ts188[188] = ts188[376] = 0x47;
    // 192-byte packets with the sync byte at offset 4: what AVCHD/Blu-ray cameras write.
    const m2ts = new Uint8Array(400);
    m2ts[4] = m2ts[196] = m2ts[388] = 0x47;

    for (const name of ["clip.ts", "clip.mts", "clip.m2ts"]) expect(detect(name, ts188).kind, name).toBe("video");
    for (const name of ["clip.mts", "clip.m2ts"]) expect(detect(name, m2ts).kind, name).toBe("video");

    for (const name of ["mod.mts", "mod.ts"]) {
      const code = detect(name, text("export const x: number = 1;\n"));
      expect(code.kind, name).toBe("text");
      expect(code.language, name).toBe("typescript");
    }
  });

  it("keeps TypeScript with 'G' at offsets 4, 196 and 388 out of the video branch", () => {
    // Three 0x47 bytes at the 192-byte packet offsets were enough to call this video; the bytes are
    // printable source, so the sync pattern is a coincidence.
    const filler = text("export const grid: number[][] = [[1, 2], [3, 4]];\n");
    const source = new Uint8Array(600);
    for (let i = 0; i < source.length; i++) source[i] = filler[i % filler.length]!;
    source[4] = source[196] = source[388] = 0x47;
    for (const name of ["src/main.ts", "src/main.mts", "src/main"]) {
      expect(detect(name, source).kind, name).toBe("text");
    }
  });

  it("needs five packets before trusting a transport-stream sync pattern", () => {
    // 800 bytes has room for 5 x 188-byte packets; 3 sync bytes are not a stream.
    for (const stride of [188, 192]) {
      const b = new Uint8Array(800);
      const start = stride === 188 ? 0 : 4;
      b[start] = b[start + stride] = b[start + stride * 2] = 0x47;
      expect(detect("clip", b).kind, `${stride}`).not.toBe("video");
      b[start + stride * 3] = b[start + stride * 4] = 0x47;
      expect(detect("clip", b).kind, `${stride}`).toBe("video");
    }
  });

  it("ignores a sync pattern in a buffer shorter than three packets", () => {
    // 188-byte packets: one packet, and two packets (a third sync byte would need 377 bytes).
    for (const [len, syncs] of [[188, [0]], [376, [0, 188]]] as const) {
      const b = new Uint8Array(len);
      for (const at of syncs) b[at] = 0x47;
      expect(detect("clip", b).kind, `188/${len}`).not.toBe("video");
    }
    // 192-byte packets starting at offset 4: one packet, and two packets (388 bytes).
    for (const [len, syncs] of [[196, [4]], [388, [4, 196]]] as const) {
      const b = new Uint8Array(len);
      for (const at of syncs) b[at] = 0x47;
      expect(detect("clip", b).kind, `192/${len}`).not.toBe("video");
    }
  });
});

describe("detect ZIP containers", () => {
  const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])), { level: 0 });

  it("classifies OOXML and EPUB by their parts, not their names", () => {
    expect(detect("noext", zip({ "[Content_Types].xml": "<x/>", "word/document.xml": "<w/>" })).kind).toBe("docx");
    expect(detect("noext", zip({ "[Content_Types].xml": "<x/>", "xl/workbook.xml": "<w/>" })).kind).toBe("sheet");
    expect(detect("noext", zip({ "[Content_Types].xml": "<x/>", "ppt/presentation.xml": "<p/>" })).kind).toBe("pptx");
    expect(detect("book.zip", zip({ mimetype: "application/epub+zip", "META-INF/container.xml": "<c/>" })).kind).toBe("epub");
    expect(detect("plain.zip", zip({ "a.txt": "hello" })).kind).toBe("zip");
  });

  it("falls back to an Office extension when local headers do not reveal the type", () => {
    expect(detect("deck.pptx", zip({ "a.bin": "x" })).kind).toBe("pptx");
  });

  it("lists local header names", () => {
    expect(zipLocalNames(zip({ "a.txt": "1", "b/c.txt": "2" }))).toEqual(["a.txt", "b/c.txt"]);
    expect(classifyZipEntries(["META-INF/container.xml", "OEBPS/content.opf"])).toBe("epub");
  });
});

describe("detect legacy Office (CFB)", () => {
  const cfb = (...extra: number[]) => new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...extra]);
  it("routes .xls to the sheet viewer and .doc/.ppt to legacy", () => {
    expect(detect("old.xls", cfb()).kind).toBe("sheet");
    expect(detect("old.doc", cfb()).kind).toBe("legacy-office");
    expect(detect("old.ppt", cfb()).label).toMatch(/PowerPoint/);
  });
});

describe("detect by extension and content", () => {
  it("uses extensions for text-like and media types", () => {
    expect(detect("notes.md", text("# hi")).kind).toBe("markdown");
    expect(detect("data.csv", text("a,b\n1,2")).kind).toBe("sheet");
    expect(detect("main.py", text("print(1)")).language).toBe("python");
    expect(detect("song.mp3", new Uint8Array(0)).kind).toBe("audio");
  });

  it("guesses JSON, SVG, text and binary from content", () => {
    expect(detect("noext", text('{"a": [1, 2]}')).kind).toBe("json");
    expect(detect("noext", text('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>')).kind).toBe("image");
    expect(detect("noext", text("just words\nand more")).kind).toBe("text");
    expect(detect("noext", bytes(0, 1, 2, 3, 0, 255)).kind).toBe("binary");
  });

  it("shows a text file with a media extension as text", () => {
    expect(detect("fake.png", text("this is not a png")).kind).toBe("text");
  });
});

describe("looksLikeText", () => {
  it("accepts UTF-8 cut mid-character and Latin-1, rejects NUL bytes", () => {
    const euro = text("price: 10€");
    expect(looksLikeText(euro.subarray(0, euro.length - 1))).toBe(true);
    expect(looksLikeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x20, 0x6f, 0x6b]))).toBe(true);
    expect(looksLikeText(new Uint8Array([0x61, 0x00, 0x62]))).toBe(false);
    expect(looksLikeText(new Uint8Array([0xff, 0xfe, 0x61, 0x00]))).toBe(true);
  });
});

describe("detect view specs", () => {
  const empty = new Uint8Array(0);

  it("detects .uview.json as viewspec", () => {
    expect(detect("x.uview.json", empty).kind).toBe("viewspec");
  });

  it("detects .UVIEW.JSON case-insensitively as viewspec", () => {
    expect(detect("X.UVIEW.JSON", empty).kind).toBe("viewspec");
  });

  it("detects .json as json", () => {
    expect(detect("x.json", empty).kind).toBe("json");
  });

  it("detects uview.json without dot prefix part as json", () => {
    expect(detect("uview.json", empty).kind).toBe("json");
  });

  it("detects .receipt.json as receipt", () => {
    // Mutation: failing to recognize .receipt.json as review receipt format
    expect(detect("task.receipt.json", empty).kind).toBe("receipt");
  });

  it("detects .RECEIPT.JSON case-insensitively as receipt", () => {
    // Mutation: case-sensitive .receipt.json check failing on uppercase names
    expect(detect("TASK.RECEIPT.JSON", empty).kind).toBe("receipt");
  });
});
