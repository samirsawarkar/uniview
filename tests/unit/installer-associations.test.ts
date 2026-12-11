import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";

const EXPECTED_EXTENSIONS = [
  "pdf", "docx", "docm", "dotx", "xlsx", "xlsm", "xlsb", "xls", "ods", "csv", "tsv",
  "pptx", "pptm", "ppsx", "potx", "epub", "md", "markdown", "png", "jpg", "jpeg",
  "gif", "webp", "bmp", "svg", "tif", "tiff", "avif", "ico", "mp4", "m4v", "mov",
  "webm", "mkv", "ogv", "mpeg", "mpg", "avi", "wmv", "flv", "3gp", "3g2", "m2ts", "mts",
  "mp3", "m4a", "aac", "wav", "ogg", "opus", "flac",
  "wave", "oga", "weba", "wma", "aiff", "aif", "amr", "zip",
  "cbz", "json", "txt", "log", "ttf", "otf", "woff", "woff2", "doc", "ppt",
];

describe("installer: Windows file associations in build/installer.nsh", () => {
  it("registers the exact list of file associations in both customInstall and customUnInstall", async () => {
    const nshPath = path.resolve(process.cwd(), "build", "installer.nsh");
    const content = await fs.readFile(nshPath, "utf-8");

    const installMatch = content.match(/!macro customInstall([\s\S]*?)!macroend/);
    expect(installMatch, "build/installer.nsh must contain customInstall macro").toBeTruthy();
    // customInstall registers each extension through one macro; expand its body once per !insertmacro call.
    const macro = content.match(/!macro UniViewRegisterExt EXT FAMILY TYPE_NAME([\s\S]*?)!macroend/);
    expect(macro, "build/installer.nsh must define the UniViewRegisterExt macro").toBeTruthy();
    const calls = [...installMatch![1]!.matchAll(/!insertmacro UniViewRegisterExt (\S+)/g)].map((c) => c[1]!);
    const installBody = calls.map((ext) => macro![1]!.replaceAll("${EXT}", ext)).join("\n");

    const uninstallMatch = content.match(/!macro customUnInstall([\s\S]*?)!macroend/);
    expect(uninstallMatch, "build/installer.nsh must contain customUnInstall macro").toBeTruthy();
    const uninstallBody = uninstallMatch![1]!;

    // Extract all extensions registered in FileAssociations capabilities
    const fileAssocRegex = /"Software\\UniView\\Capabilities\\FileAssociations"\s+"\.([a-zA-Z0-9]+)"/g;
    const installedFileAssocs = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = fileAssocRegex.exec(installBody)) !== null) {
      installedFileAssocs.add(m[1]!.toLowerCase());
    }

    // Extract all extensions registered in OpenWithProgids
    const openWithInstallRegex = /"Software\\Classes\\\.([a-zA-Z0-9]+)\\OpenWithProgids"/g;
    const installedOpenWith = new Set<string>();
    while ((m = openWithInstallRegex.exec(installBody)) !== null) {
      installedOpenWith.add(m[1]!.toLowerCase());
    }

    // Extract all ProgID classes registered
    const progIdClassRegex = /"Software\\Classes\\UniView\.([a-zA-Z0-9]+)"/g;
    const installedProgIds = new Set<string>();
    while ((m = progIdClassRegex.exec(installBody)) !== null) {
      installedProgIds.add(m[1]!.toLowerCase());
    }

    // Extract all extensions cleaned up in uninstall OpenWithProgids
    const openWithUninstallRegex = /"Software\\Classes\\\.([a-zA-Z0-9]+)\\OpenWithProgids"/g;
    const uninstalledOpenWith = new Set<string>();
    while ((m = openWithUninstallRegex.exec(uninstallBody)) !== null) {
      uninstalledOpenWith.add(m[1]!.toLowerCase());
    }

    // Extract all ProgID classes deleted in uninstall
    const uninstalledProgIds = new Set<string>();
    while ((m = progIdClassRegex.exec(uninstallBody)) !== null) {
      uninstalledProgIds.add(m[1]!.toLowerCase());
    }

    expect(EXPECTED_EXTENSIONS.length).toBe(69);

    // Older per-user builds left UniView.Document in .ext\OpenWithProgids; both hives must be
    // cleaned on install and uninstall, or Windows keeps offering a dead ProgID.
    const legacyCleanup = (body: string): Map<string, Set<string>> => {
      const re = /DeleteRegValue (HKCU|HKLM) "Software\\Classes\\\.([a-zA-Z0-9]+)\\OpenWithProgids" "UniView\.Document"/g;
      const seen = new Map<string, Set<string>>();
      let c: RegExpExecArray | null;
      while ((c = re.exec(body)) !== null) {
        const ext = c[2]!.toLowerCase();
        const hives = seen.get(ext) ?? new Set<string>();
        hives.add(c[1]!);
        seen.set(ext, hives);
      }
      return seen;
    };

    for (const [macroName, body] of [
      ["customInstall", installMatch![1]!],
      ["customUnInstall", uninstallBody],
    ] as const) {
      const cleaned = legacyCleanup(body);
      for (const ext of EXPECTED_EXTENSIONS) {
        expect(
          [...(cleaned.get(ext) ?? new Set<string>())].sort(),
          `Extension .${ext} must have the stale UniView.Document OpenWithProgids value deleted from HKCU and HKLM in ${macroName}`
        ).toEqual(["HKCU", "HKLM"]);
      }
      expect(body, macroName).toContain('DeleteRegKey HKCU "Software\\Classes\\UniView.Document"');
      expect(body, macroName).toContain('DeleteRegKey HKLM "Software\\Classes\\UniView.Document"');
    }

    for (const ext of EXPECTED_EXTENSIONS) {
      expect(
        installedFileAssocs.has(ext),
        `Extension .${ext} must be registered in Capabilities\\FileAssociations in customInstall`
      ).toBe(true);

      expect(
        installedOpenWith.has(ext),
        `Extension .${ext} must be registered in OpenWithProgids in customInstall`
      ).toBe(true);

      expect(
        installedProgIds.has(ext),
        `Extension .${ext} must have ProgID class UniView.${ext} in customInstall`
      ).toBe(true);

      expect(
        uninstalledOpenWith.has(ext),
        `Extension .${ext} must be removed from OpenWithProgids in customUnInstall`
      ).toBe(true);

      expect(
        uninstalledProgIds.has(ext),
        `Extension .${ext} ProgID class UniView.${ext} must be deleted in customUnInstall`
      ).toBe(true);
    }
  });
});
