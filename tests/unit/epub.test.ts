import { describe, expect, it } from "vitest";
import { strToU8, unzipSync, zipSync } from "fflate";
import { parseEpub, chapterHtml } from "../../src/core/epub";
import { CorruptFileError } from "../../src/core/errors";
import { makeEpub, makeZip } from "../../scripts/fixture-builders.mjs";

/** Add an encryption.xml to the standard fixture book. */
function encryptedEpub(algorithm: string): Uint8Array {
  const files = unzipSync(makeEpub());
  files["META-INF/encryption.xml"] = strToU8(
    `<?xml version="1.0"?><encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="${algorithm}"/><enc:CipherData><enc:CipherReference URI="OEBPS/text/ch1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>`,
  );
  return zipSync(files, { level: 6 });
}

/** The fixture book with its cover declared only by the EPUB 2 guide. */
function guideCoverEpub(): Uint8Array {
  const files = unzipSync(makeEpub());
  const opf = new TextDecoder().decode(files["OEBPS/content.opf"]!);
  files["OEBPS/content.opf"] = strToU8(
    opf.replace("</package>", '<guide><reference type="cover" href="images/dot.png" title="Cover"/></guide></package>'),
  );
  return zipSync(files, { level: 6 });
}

describe("parseEpub", () => {
  const book = parseEpub(makeEpub());

  it("reads metadata, spine and nav TOC", () => {
    expect(book.title).toBe("The Test Book");
    expect(book.author).toBe("A. Author");
    expect(book.spine.map((s) => s.part)).toEqual(["OEBPS/text/ch1.xhtml", "OEBPS/text/ch2.xhtml"]);
    expect(book.toc.map((t) => [t.title, t.href])).toEqual([
      ["Chapter One", "OEBPS/text/ch1.xhtml"],
      ["Chapter Two", "OEBPS/text/ch2.xhtml"],
    ]);
  });

  it("builds a script-free chapter with inlined CSS and rewritten resources", () => {
    const html = chapterHtml(book, "OEBPS/text/ch1.xhtml", (p) => `blob:test/${p}`);
    expect(html).toContain("It was a bright cold day.");
    expect(html).toContain('src="blob:test/OEBPS/images/dot.png"');
    expect(html).toContain("color: rgb(180, 0, 0)");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("window.hacked");
    expect(html).toContain("default-src 'none'");
  });

  it("rejects archives that are not books", () => {
    expect(() => parseEpub(makeZip())).toThrow(CorruptFileError);
  });

  it("detects DRM but allows books that only obfuscate fonts", () => {
    expect(parseEpub(encryptedEpub("http://www.w3.org/2001/04/xmlenc#aes128-cbc")).drm).toBe(true);
    const fontOnly = parseEpub(encryptedEpub("http://www.idpf.org/2008/embedding"));
    expect(fontOnly.drm).toBeFalsy();
    expect(fontOnly.obfuscatedFonts).toBe(true);
  });

  it("gives each chapter the reading theme and spacing hooks", () => {
    const html = chapterHtml(book, "OEBPS/text/ch1.xhtml", (p) => `blob:test/${p}`);
    expect(html).toContain('html[data-uv-theme="sepia"]');
    expect(html).toContain('html[data-uv-theme="dark"]');
    expect(html).toContain("--uv-lh");
  });

  it("takes the cover from the declared guide when the manifest declares none", () => {
    expect(parseEpub(guideCoverEpub()).coverPart).toBe("OEBPS/images/dot.png");
  });
});
