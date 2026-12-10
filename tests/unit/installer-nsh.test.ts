import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const INSTALLER = path.join(ROOT, "build", "installer.nsh");
const ICONS = path.join(ROOT, "build", "filetypes");

// Every extension the installer registers today. Keep in sync with FILE_TYPES in
// scripts/gen-installer-nsh.mjs.
const EXTENSIONS = [
  "pdf", "docx", "docm", "dotx", "xlsx", "xlsm", "xlsb", "xls", "ods", "csv", "tsv",
  "pptx", "pptm", "ppsx", "potx", "epub", "md", "markdown", "png", "jpg", "jpeg",
  "gif", "webp", "bmp", "svg", "tif", "tiff", "avif", "ico", "mp4", "m4v", "mov",
  "webm", "mkv", "ogv", "mp3", "m4a", "aac", "wav", "ogg", "opus", "flac", "zip",
  "cbz", "json", "txt", "log", "ttf", "otf", "woff", "woff2", "doc", "ppt",
];

const FAMILIES = [
  "pdf", "word", "sheet", "slides", "ebook", "image", "video", "audio",
  "text", "code", "markdown", "json", "archive", "font", "generic",
];

const ICON_SIZES = [16, 24, 32, 48, 64, 256];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SHCHANGE = 'System::Call "shell32::SHChangeNotify(i, i, p, p) (0x08000000, 0, 0, 0)"';

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

function macroBody(content: string, name: "customInstall" | "customUnInstall"): string {
  const match = content.match(new RegExp(String.raw`!macro ${name}([\s\S]*?)!macroend`));
  expect(match, `build/installer.nsh must contain ${name}`).toBeTruthy();
  return match![1]!;
}

function blockMarkers(body: string): string[] {
  return [...body.matchAll(/^ {2}; \.([a-z0-9]+) \(([a-z]+)\)$/gm)].map((m) => m[1]!);
}

function generateInto(dir: string): string {
  const out = path.join(dir, "installer.nsh");
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "gen-installer-nsh.mjs"), out], {
    cwd: ROOT,
    stdio: "pipe",
  });
  return readFileSync(out, "utf8");
}

describe("installer.nsh generator", () => {
  let generated: string;

  beforeAll(() => {
    const dir = mkdtempSync(path.join(tmpdir(), "uniview-installer-"));
    try {
      generated = generateInto(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("commits exactly what the generator writes", () => {
    expect(readFileSync(INSTALLER, "utf8")).toBe(generated);
  });

  it("writes one block per extension in install and uninstall", () => {
    const install = macroBody(generated, "customInstall");
    const uninstall = macroBody(generated, "customUnInstall");
    expect(blockMarkers(install)).toEqual(EXTENSIONS);
    expect(blockMarkers(uninstall)).toEqual(EXTENSIONS);
  });

  it("reads the previous owner from UserChoice then HKCR and ignores UniView classes", () => {
    const install = macroBody(generated, "customInstall");
    for (const ext of EXTENSIONS) {
      expect(install, ext).toContain(
        `ReadRegStr $0 HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.${ext}\\UserChoice" "ProgId"`
      );
      expect(install, ext).toContain(`ReadRegStr $0 HKCR ".${ext}" ""`);
    }
    expect(count(install, "StrCpy $1 $0 8")).toBe(EXTENSIONS.length);
    expect(count(install, 'StrCmp $1 "UniView."')).toBe(EXTENSIONS.length);
  });

  it("copies the previous handler icon and writes fallbacks as REG_EXPAND_SZ", () => {
    const install = macroBody(generated, "customInstall");
    expect(count(install, 'ReadRegStr $2 HKCR "$0\\DefaultIcon" ""')).toBe(EXTENSIONS.length);
    expect(count(install, 'StrCmp $2 "%1"')).toBe(EXTENSIONS.length);
    expect(count(install, 'ReadRegStr $2 HKCR "$0\\Application" "ApplicationIcon"')).toBe(EXTENSIONS.length);
    expect(count(install, "WriteRegExpandStr SHELL_CONTEXT")).toBe(EXTENSIONS.length);
    expect(install).not.toMatch(/DefaultIcon"\s+""\s+"\$appExe/);
    expect(install).not.toContain("$appExe,0");

    const markers = [...install.matchAll(/^ {2}; \.([a-z0-9]+) \(([a-z]+)\)$/gm)];
    markers.forEach((marker, index) => {
      const block = install.slice(marker.index, markers[index + 1]?.index ?? install.length);
      expect(block, marker[1]).toContain(`$INSTDIR\\resources\\filetypes\\${marker[2]}.ico`);
    });
  });

  it("copies the previous type name and FriendlyTypeName, never a generic UniView document name", () => {
    const install = macroBody(generated, "customInstall");
    expect(generated).not.toContain("UniView document");
    expect(count(install, 'ReadRegStr $3 HKCR "$0" ""')).toBe(EXTENSIONS.length);
    expect(count(install, 'ReadRegStr $1 HKCR "$0" "FriendlyTypeName"')).toBe(EXTENSIONS.length);
    for (const ext of EXTENSIONS) {
      expect(count(install, `"Software\\Classes\\UniView.${ext}" "" "$3"`), ext).toBe(1);
    }
  });

  it("records the previous handler and keeps the existing command, capabilities and OpenWithProgids", () => {
    const install = macroBody(generated, "customInstall");
    for (const ext of EXTENSIONS) {
      expect(count(install, `"Software\\UniView\\PrevHandlers\\.${ext}" "ProgId" "$0"`), ext).toBe(1);
      expect(count(install, `"Software\\UniView\\PrevHandlers\\.${ext}" "Icon" "$2"`), ext).toBe(1);
      expect(count(install, `"Software\\Classes\\UniView.${ext}\\shell\\open\\command" "" '"$appExe" "%1"'`), ext).toBe(1);
      expect(count(install, `"Software\\UniView\\Capabilities\\FileAssociations" ".${ext}" "UniView.${ext}"`), ext).toBe(1);
      expect(count(install, `"Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.${ext}"`), ext).toBe(1);
      expect(count(install, `"Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.Document"`), ext).toBe(1);
    }
  });

  it("deletes the old UniView.Document class in HKCU and HKLM", () => {
    const install = macroBody(generated, "customInstall");
    expect(install).toContain('DeleteRegKey HKCU "Software\\Classes\\UniView.Document"');
    expect(install).toContain('DeleteRegKey HKLM "Software\\Classes\\UniView.Document"');
  });

  it("never writes HKCR defaults or UserChoice", () => {
    expect(generated).not.toMatch(/WriteReg\w*\s+HKCR\b/i);
    expect(generated).not.toMatch(/WriteReg\w*[^\r\n]*FileExts/i);
  });

  it("uninstall removes every class, OpenWithProgids value, capability and recorded handler", () => {
    const uninstall = macroBody(generated, "customUnInstall");
    for (const ext of EXTENSIONS) {
      expect(count(uninstall, `DeleteRegKey SHELL_CONTEXT "Software\\Classes\\UniView.${ext}"`), ext).toBe(1);
      expect(count(uninstall, `DeleteRegValue SHELL_CONTEXT "Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.${ext}"`), ext).toBe(1);
    }
    expect(uninstall).toContain('DeleteRegValue SHELL_CONTEXT "Software\\RegisteredApplications" "UniView"');
    expect(uninstall).toContain('DeleteRegKey SHELL_CONTEXT "Software\\UniView\\Capabilities"');
    expect(uninstall).toContain('DeleteRegKey SHELL_CONTEXT "Software\\UniView\\PrevHandlers"');
  });

  it("refreshes Explorer icons at the end of both macros", () => {
    expect(macroBody(generated, "customInstall").trimEnd().endsWith(SHCHANGE)).toBe(true);
    expect(macroBody(generated, "customUnInstall").trimEnd().endsWith(SHCHANGE)).toBe(true);
  });
});

describe("fallback file type icons", () => {
  it("ships one ICO per family, each with six PNG images", () => {
    expect(readdirSync(ICONS).sort()).toEqual(FAMILIES.map((family) => `${family}.ico`).sort());

    for (const family of FAMILIES) {
      const buf = readFileSync(path.join(ICONS, `${family}.ico`));
      expect(buf.readUInt16LE(0), `${family}: ICONDIR reserved`).toBe(0);
      expect(buf.readUInt16LE(2), `${family}: ICONDIR type`).toBe(1);
      const images = buf.readUInt16LE(4);
      expect(images, `${family}: image count`).toBe(ICON_SIZES.length);

      for (let i = 0; i < images; i++) {
        const entry = 6 + i * 16;
        const width = buf.readUInt8(entry) || 256;
        const height = buf.readUInt8(entry + 1) || 256;
        expect(width, `${family}: width`).toBe(ICON_SIZES[i]);
        expect(height, `${family}: height`).toBe(ICON_SIZES[i]);
        const size = buf.readUInt32LE(entry + 8);
        const offset = buf.readUInt32LE(entry + 12);
        expect(size, `${family} ${width}px: byte count`).toBeGreaterThan(0);
        expect(offset + size, `${family} ${width}px: bounds`).toBeLessThanOrEqual(buf.length);
        expect(buf.subarray(offset, offset + 8), `${family} ${width}px: PNG`).toEqual(PNG_SIGNATURE);
      }
    }
  });

  it("references an existing icon for every family the installer uses", () => {
    const install = macroBody(readFileSync(INSTALLER, "utf8"), "customInstall");
    const referenced = new Set([...install.matchAll(/resources\\filetypes\\([a-z]+)\.ico/g)].map((m) => m[1]!));
    const used = new Set([...install.matchAll(/^ {2}; \.[a-z0-9]+ \(([a-z]+)\)$/gm)].map((m) => m[1]!));
    expect([...referenced].sort()).toEqual([...used].sort());
    for (const family of referenced) expect(FAMILIES).toContain(family);
  });
});
