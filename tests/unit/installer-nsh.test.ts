import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { detect } from "../../src/core/detect";

const ROOT = process.cwd();
const INSTALLER = path.join(ROOT, "build", "installer.nsh");
const ICONS = path.join(ROOT, "build", "filetypes");

// Every extension the installer registers today. Keep in sync with FILE_TYPES in
// scripts/gen-installer-nsh.mjs.
const EXTENSIONS = [
  "pdf", "docx", "docm", "dotx", "xlsx", "xlsm", "xlsb", "xls", "ods", "csv", "tsv",
  "pptx", "pptm", "ppsx", "potx", "epub", "md", "markdown", "png", "jpg", "jpeg",
  "gif", "webp", "bmp", "svg", "tif", "tiff", "avif", "ico", "mp4", "m4v", "mov",
  "webm", "mkv", "ogv", "mpeg", "mpg", "avi", "wmv", "flv", "3gp", "3g2", "m2ts", "mts",
  "mp3", "m4a", "aac", "wav", "ogg", "opus", "flac",
  "wave", "oga", "weba", "wma", "aiff", "aif", "amr",
  "zip", "cbz", "json", "txt", "log", "ttf", "otf", "woff", "woff2", "doc", "ppt",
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

function registerMacro(content: string): string {
  const match = content.match(/!macro UniViewRegisterExt[^\n]*\n([\s\S]*?)!macroend/);
  expect(match, "build/installer.nsh must define the UniViewRegisterExt macro").toBeTruthy();
  return match![1]!;
}

function blockMarkers(body: string): string[] {
  return [...body.matchAll(/^ {2}; \.([a-z0-9]+) \(([a-z]+)\)$/gm)].map((m) => m[1]!);
}

interface Registration {
  ext: string;
  family: string;
  typeName: string;
}

function registrations(install: string): Registration[] {
  return [...install.matchAll(/^ {2}!insertmacro UniViewRegisterExt ([a-z0-9]+) ([a-z]+) "([^"]+)"$/gm)].map(
    (m) => ({ ext: m[1]!, family: m[2]!, typeName: m[3]! })
  );
}

function generateInto(dir: string): string {
  const out = path.join(dir, "installer.nsh");
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "gen-installer-nsh.mjs"), "--out", out], {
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

  it("rejects unknown arguments instead of writing a file named after them", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "uniview-installer-"));
    try {
      expect(() =>
        execFileSync(process.execPath, [path.join(ROOT, "scripts", "gen-installer-nsh.mjs"), "--help"], {
          cwd: dir,
          stdio: "pipe",
        })
      ).toThrow();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defines one registration macro and registers every extension with it", () => {
    expect(count(generated, "!macro UniViewRegisterExt EXT FAMILY TYPE_NAME")).toBe(1);
    const install = macroBody(generated, "customInstall");
    expect(blockMarkers(install)).toEqual(EXTENSIONS);
    expect(registrations(install).map((registration) => registration.ext)).toEqual(EXTENSIONS);
  });

  it("writes one uninstall block per extension", () => {
    expect(blockMarkers(macroBody(generated, "customUnInstall"))).toEqual(EXTENSIONS);
  });

  it("reads the previous owner from UserChoice then HKCR and ignores UniView classes", () => {
    const register = registerMacro(generated);
    expect(register).toContain(
      'ReadRegStr $0 HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.${EXT}\\UserChoice" "ProgId"'
    );
    expect(register).toContain('ReadRegStr $0 HKCR ".${EXT}" ""');
    expect(count(register, "StrCpy $1 $0 8")).toBe(2);
    expect(count(register, 'StrCmp $1 "UniView."')).toBe(2);
  });

  it("falls back to the HKCR default handler when UserChoice still names a UniView class", () => {
    const register = registerMacro(generated);
    // A UniView.* UserChoice must jump to the HKCR ".ext" read instead of blanking the ProgID,
    // otherwise the previous (system) handler and its icon are lost.
    expect(register).toContain(
      [
        '  ReadRegStr $0 HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.${EXT}\\UserChoice" "ProgId"',
        '  StrCmp $0 "" u_${EXT}_hkcr',
        "  StrCpy $1 $0 8",
        '  StrCmp $1 "UniView." u_${EXT}_hkcr',
        "  Goto u_${EXT}_prev",
        "u_${EXT}_hkcr:",
        '  ReadRegStr $0 HKCR ".${EXT}" ""',
      ].join("\n")
    );
    // The system handler is ignored only when it is empty or also a UniView class.
    expect(register).toContain(
      [
        "u_${EXT}_prev:",
        "  StrCpy $1 $0 8",
        '  StrCmp $1 "UniView." u_${EXT}_ignore',
        "  Goto u_${EXT}_type",
        "u_${EXT}_ignore:",
        '  StrCpy $0 ""',
      ].join("\n")
    );
  });

  it("copies the previous handler icon or ApplicationIcon and writes fallbacks as REG_EXPAND_SZ", () => {
    const register = registerMacro(generated);
    expect(count(register, 'ReadRegStr $2 HKCR "$0\\DefaultIcon" ""')).toBe(1);
    expect(count(register, 'StrCmp $2 "%1"')).toBe(1);
    expect(count(register, 'ReadRegStr $2 HKCR "$0\\Application" "ApplicationIcon"')).toBe(1);
    expect(register).toContain('StrCpy $2 "$INSTDIR\\resources\\filetypes\\${FAMILY}.ico"');
    expect(count(register, "WriteRegExpandStr SHELL_CONTEXT")).toBe(1);
    expect(generated).not.toMatch(/DefaultIcon"\s+""\s+"\$appExe/);
    expect(generated).not.toContain("$appExe,0");

    const install = macroBody(generated, "customInstall");
    const markers = [...install.matchAll(/^ {2}; \.([a-z0-9]+) \(([a-z]+)\)$/gm)];
    markers.forEach((marker, index) => {
      const block = install.slice(marker.index, markers[index + 1]?.index ?? install.length);
      expect(block, marker[1]).toContain(`!insertmacro UniViewRegisterExt ${marker[1]} ${marker[2]} "`);
    });
  });

  it("copies the previous type name and FriendlyTypeName, never a generic UniView document name", () => {
    const register = registerMacro(generated);
    expect(generated).not.toContain("UniView document");
    expect(count(register, 'ReadRegStr $3 HKCR "$0" ""')).toBe(1);
    expect(count(register, 'ReadRegStr $1 HKCR "$0" "FriendlyTypeName"')).toBe(1);
    expect(register).toContain('StrCpy $3 "${TYPE_NAME}"');
    for (const registration of registrations(macroBody(generated, "customInstall"))) {
      expect(registration.typeName, registration.ext).not.toBe("");
      expect(registration.typeName, registration.ext).not.toBe("UniView document");
    }
  });

  it("records the previous handler and keeps the existing command, capabilities and OpenWithProgids", () => {
    const register = registerMacro(generated);
    expect(count(register, '"Software\\UniView\\PrevHandlers\\.${EXT}" "ProgId" "$0"')).toBe(1);
    expect(count(register, '"Software\\UniView\\PrevHandlers\\.${EXT}" "Icon" "$2"')).toBe(1);
    expect(count(register, `"Software\\Classes\\UniView.\${EXT}\\shell\\open\\command" "" '"$appExe" "%1"'`)).toBe(1);
    expect(count(register, '"Software\\UniView\\Capabilities\\FileAssociations" ".${EXT}" "UniView.${EXT}"')).toBe(1);
    expect(count(register, '"Software\\Classes\\.${EXT}\\OpenWithProgids" "UniView.${EXT}"')).toBe(1);
    expect(register).not.toContain("UniView.Document");
  });

  it("deletes the old UniView.Document class in HKCU and HKLM on install and uninstall", () => {
    for (const name of ["customInstall", "customUnInstall"] as const) {
      const body = macroBody(generated, name);
      expect(body, name).toContain('DeleteRegKey HKCU "Software\\Classes\\UniView.Document"');
      expect(body, name).toContain('DeleteRegKey HKLM "Software\\Classes\\UniView.Document"');
    }
  });

  it("deletes the stale UniView.Document OpenWithProgids value for every extension in both hives", () => {
    const install = macroBody(generated, "customInstall");
    for (const ext of EXTENSIONS) {
      for (const hive of ["HKCU", "HKLM"]) {
        expect(
          count(install, `DeleteRegValue ${hive} "Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.Document"`),
          `${hive} .${ext}`
        ).toBe(1);
      }
    }
  });

  it("never writes HKCR defaults or UserChoice", () => {
    expect(generated).not.toMatch(/WriteReg\w*\s+HKCR\b/i);
    expect(generated).not.toMatch(/WriteReg\w*[^\r\n]*FileExts/i);
  });

  it("only deletes its own values from the shared OpenWithProgids key", () => {
    for (const hive of ["HKCU", "HKLM", "SHELL_CONTEXT"]) {
      expect(generated).not.toContain(`DeleteRegKey ${hive} "Software\\Classes\\.`);
    }
    const deletes = generated
      .split("\n")
      .filter((line) => line.trimStart().startsWith("DeleteRegValue") && line.includes("\\OpenWithProgids"));
    expect(deletes.length).toBe(EXTENSIONS.length * 5);
    for (const line of deletes) expect(line).toMatch(/"UniView\.(?:Document|[a-z0-9]+)"$/);
  });

  it("uninstall removes every class, OpenWithProgids value, capability and recorded handler", () => {
    const uninstall = macroBody(generated, "customUnInstall");
    for (const ext of EXTENSIONS) {
      expect(count(uninstall, `DeleteRegKey SHELL_CONTEXT "Software\\Classes\\UniView.${ext}"`), ext).toBe(1);
      expect(count(uninstall, `DeleteRegValue SHELL_CONTEXT "Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.${ext}"`), ext).toBe(1);
      for (const hive of ["HKCU", "HKLM"]) {
        expect(
          count(uninstall, `DeleteRegValue ${hive} "Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.Document"`),
          `${hive} .${ext}`
        ).toBe(1);
      }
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

describe("installer covers every media extension detect.ts recognises", () => {
  // detect.ts labels these as audio, but the FFmpeg media pipeline cannot play them: MIDI is a score
  // for a synthesiser, not audio samples, and its demuxers (smf, libopenmpt) are not in
  // FORMAT_WHITELIST in electron/lib/ffmpeg-media.mjs. Registering them would hand UniView a file it
  // can only refuse, so they are deliberately left out of the installer.
  const NOT_PLAYABLE_BY_MEDIA_PIPELINE = new Set(["mid", "midi"]);

  // The two sets are read from the source so a new video/audio extension in detect.ts cannot be
  // added without the installer registering it too.
  function mediaExtensions(setName: "VIDEO_EXTS" | "AUDIO_EXTS"): string[] {
    const source = readFileSync(path.join(ROOT, "src", "core", "detect.ts"), "utf8");
    const set = source.match(new RegExp(`const ${setName} = new Set\\(\\[([^\\]]*)\\]\\)`));
    expect(set, `src/core/detect.ts must define ${setName}`).toBeTruthy();
    return [...set![1]!.matchAll(/"([a-z0-9]+)"/g)]
      .map((m) => m[1]!)
      .filter((ext) => !NOT_PLAYABLE_BY_MEDIA_PIPELINE.has(ext));
  }

  it("registers every detect.ts video and audio extension with the matching icon family", () => {
    const install = macroBody(readFileSync(INSTALLER, "utf8"), "customInstall");
    const byExt = new Map(registrations(install).map((registration) => [registration.ext, registration]));

    for (const [setName, family] of [
      ["VIDEO_EXTS", "video"],
      ["AUDIO_EXTS", "audio"],
    ] as const) {
      const extensions = mediaExtensions(setName);
      // Sanity check on the parse: detect.ts really classifies each of them as this family.
      for (const ext of extensions) expect(detect(`file.${ext}`, new Uint8Array(0)).kind, ext).toBe(family);
      expect(extensions.length).toBeGreaterThan(10);

      for (const ext of extensions) {
        const registration = byExt.get(ext);
        expect(registration, `.${ext} must be registered in build/installer.nsh`).toBeTruthy();
        expect(registration!.family, `.${ext} icon family`).toBe(family);
      }
    }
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
    const installer = readFileSync(INSTALLER, "utf8");
    const install = macroBody(installer, "customInstall");
    const used = new Set(registrations(install).map((registration) => registration.family));
    expect(used.size).toBeGreaterThan(0);
    expect(registerMacro(installer)).toContain("$INSTDIR\\resources\\filetypes\\${FAMILY}.ico");
    for (const family of used) expect(FAMILIES).toContain(family);
  });
});
