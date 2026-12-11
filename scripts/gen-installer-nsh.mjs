// Generates build/installer.nsh. Every registered extension gets its own ProgID and keeps the
// icon and type name of the app that owned the format before UniView; the fallback is a
// per-family icon under resources\filetypes (see scripts/gen-filetype-icons.mjs).
//
//   node scripts/gen-installer-nsh.mjs [--out <path>]

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(__filename), "..");
const DEFAULT_OUT = join(ROOT, "build", "installer.nsh");

// ext: file extension without the dot. family: fallback icon in build/filetypes. typeName: only
// used when no previous handler supplies one.
export const FILE_TYPES = [
  { ext: "pdf", family: "pdf", typeName: "PDF document" },
  { ext: "docx", family: "word", typeName: "Microsoft Word document" },
  { ext: "docm", family: "word", typeName: "Microsoft Word macro-enabled document" },
  { ext: "dotx", family: "word", typeName: "Microsoft Word template" },
  { ext: "xlsx", family: "sheet", typeName: "Microsoft Excel worksheet" },
  { ext: "xlsm", family: "sheet", typeName: "Microsoft Excel macro-enabled worksheet" },
  { ext: "xlsb", family: "sheet", typeName: "Microsoft Excel binary worksheet" },
  { ext: "xls", family: "sheet", typeName: "Microsoft Excel 97-2003 worksheet" },
  { ext: "ods", family: "sheet", typeName: "OpenDocument spreadsheet" },
  { ext: "csv", family: "sheet", typeName: "CSV file" },
  { ext: "tsv", family: "sheet", typeName: "TSV file" },
  { ext: "pptx", family: "slides", typeName: "Microsoft PowerPoint presentation" },
  { ext: "pptm", family: "slides", typeName: "Microsoft PowerPoint macro-enabled presentation" },
  { ext: "ppsx", family: "slides", typeName: "Microsoft PowerPoint slide show" },
  { ext: "potx", family: "slides", typeName: "Microsoft PowerPoint template" },
  { ext: "epub", family: "ebook", typeName: "EPUB book" },
  { ext: "md", family: "markdown", typeName: "Markdown document" },
  { ext: "markdown", family: "markdown", typeName: "Markdown document" },
  { ext: "png", family: "image", typeName: "PNG image" },
  { ext: "jpg", family: "image", typeName: "JPEG image" },
  { ext: "jpeg", family: "image", typeName: "JPEG image" },
  { ext: "gif", family: "image", typeName: "GIF image" },
  { ext: "webp", family: "image", typeName: "WebP image" },
  { ext: "bmp", family: "image", typeName: "Bitmap image" },
  { ext: "svg", family: "image", typeName: "SVG image" },
  { ext: "tif", family: "image", typeName: "TIFF image" },
  { ext: "tiff", family: "image", typeName: "TIFF image" },
  { ext: "avif", family: "image", typeName: "AVIF image" },
  { ext: "ico", family: "image", typeName: "Icon" },
  { ext: "mp4", family: "video", typeName: "MP4 video" },
  { ext: "m4v", family: "video", typeName: "M4V video" },
  { ext: "mov", family: "video", typeName: "QuickTime video" },
  { ext: "webm", family: "video", typeName: "WebM video" },
  { ext: "mkv", family: "video", typeName: "Matroska video" },
  { ext: "ogv", family: "video", typeName: "Ogg video" },
  { ext: "mpeg", family: "video", typeName: "MPEG video" },
  { ext: "mpg", family: "video", typeName: "MPEG video" },
  { ext: "avi", family: "video", typeName: "AVI video" },
  { ext: "wmv", family: "video", typeName: "Windows Media video" },
  { ext: "flv", family: "video", typeName: "Flash video" },
  { ext: "3gp", family: "video", typeName: "3GPP video" },
  { ext: "3g2", family: "video", typeName: "3GPP2 video" },
  { ext: "m2ts", family: "video", typeName: "Blu-ray video" },
  { ext: "mts", family: "video", typeName: "AVCHD video" },
  { ext: "mp3", family: "audio", typeName: "MP3 audio" },
  { ext: "m4a", family: "audio", typeName: "M4A audio" },
  { ext: "aac", family: "audio", typeName: "AAC audio" },
  { ext: "wav", family: "audio", typeName: "WAV audio" },
  { ext: "ogg", family: "audio", typeName: "Ogg audio" },
  { ext: "opus", family: "audio", typeName: "Opus audio" },
  { ext: "flac", family: "audio", typeName: "FLAC audio" },
  { ext: "wave", family: "audio", typeName: "WAV audio" },
  { ext: "oga", family: "audio", typeName: "Ogg audio" },
  { ext: "weba", family: "audio", typeName: "WebM audio" },
  { ext: "wma", family: "audio", typeName: "Windows Media audio" },
  { ext: "aiff", family: "audio", typeName: "AIFF audio" },
  { ext: "aif", family: "audio", typeName: "AIFF audio" },
  { ext: "amr", family: "audio", typeName: "AMR audio" },
  { ext: "zip", family: "archive", typeName: "ZIP archive" },
  { ext: "cbz", family: "archive", typeName: "Comic book archive" },
  { ext: "json", family: "json", typeName: "JSON file" },
  { ext: "txt", family: "text", typeName: "Text document" },
  { ext: "log", family: "text", typeName: "Log file" },
  { ext: "ttf", family: "font", typeName: "TrueType font" },
  { ext: "otf", family: "font", typeName: "OpenType font" },
  { ext: "woff", family: "font", typeName: "Web font" },
  { ext: "woff2", family: "font", typeName: "Web font" },
  { ext: "doc", family: "word", typeName: "Microsoft Word 97-2003 document" },
  { ext: "ppt", family: "slides", typeName: "Microsoft PowerPoint 97-2003 presentation" },
];

const SHCHANGE = 'System::Call "shell32::SHChangeNotify(i, i, p, p) (0x08000000, 0, 0, 0)"';

const REGISTER_MACRO = `
; Registers one extension. FAMILY selects the fallback icon; TYPE_NAME is used only when no
; previous handler supplies one.
!macro UniViewRegisterExt EXT FAMILY TYPE_NAME
  StrCpy $0 ""
  ReadRegStr $0 HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.\${EXT}\\UserChoice" "ProgId"
  StrCmp $0 "" u_\${EXT}_hkcr
  StrCpy $1 $0 8
  StrCmp $1 "UniView." u_\${EXT}_hkcr
  Goto u_\${EXT}_prev
u_\${EXT}_hkcr:
  ReadRegStr $0 HKCR ".\${EXT}" ""
u_\${EXT}_prev:
  StrCpy $1 $0 8
  StrCmp $1 "UniView." u_\${EXT}_ignore
  Goto u_\${EXT}_type
u_\${EXT}_ignore:
  StrCpy $0 ""
u_\${EXT}_type:
  StrCpy $3 ""
  StrCmp $0 "" u_\${EXT}_default_type
  ReadRegStr $3 HKCR "$0" ""
  StrCmp $3 "" u_\${EXT}_default_type
  Goto u_\${EXT}_type_ready
u_\${EXT}_default_type:
  StrCpy $3 "\${TYPE_NAME}"
u_\${EXT}_type_ready:
  StrCpy $2 ""
  StrCmp $0 "" u_\${EXT}_fallback
  ReadRegStr $2 HKCR "$0\\DefaultIcon" ""
  StrCmp $2 "" u_\${EXT}_appicon
  StrCmp $2 "%1" u_\${EXT}_appicon
  Goto u_\${EXT}_icon_ready
u_\${EXT}_appicon:
  ReadRegStr $2 HKCR "$0\\Application" "ApplicationIcon"
  StrCmp $2 "" u_\${EXT}_fallback
  Goto u_\${EXT}_icon_ready
u_\${EXT}_fallback:
  StrCpy $2 "$INSTDIR\\resources\\filetypes\\\${FAMILY}.ico"
u_\${EXT}_icon_ready:
  StrCmp $0 "" u_\${EXT}_friendly_done
  ReadRegStr $1 HKCR "$0" "FriendlyTypeName"
  StrCmp $1 "" u_\${EXT}_friendly_done
  WriteRegStr SHELL_CONTEXT "Software\\Classes\\UniView.\${EXT}" "FriendlyTypeName" "$1"
u_\${EXT}_friendly_done:
  WriteRegStr SHELL_CONTEXT "Software\\Classes\\UniView.\${EXT}" "" "$3"
  WriteRegExpandStr SHELL_CONTEXT "Software\\Classes\\UniView.\${EXT}\\DefaultIcon" "" "$2"
  WriteRegStr SHELL_CONTEXT "Software\\Classes\\UniView.\${EXT}\\shell\\open\\command" "" '"$appExe" "%1"'
  WriteRegStr SHELL_CONTEXT "Software\\UniView\\Capabilities\\FileAssociations" ".\${EXT}" "UniView.\${EXT}"
  WriteRegNone SHELL_CONTEXT "Software\\Classes\\.\${EXT}\\OpenWithProgids" "UniView.\${EXT}"
  WriteRegStr SHELL_CONTEXT "Software\\UniView\\PrevHandlers\\.\${EXT}" "ProgId" "$0"
  WriteRegStr SHELL_CONTEXT "Software\\UniView\\PrevHandlers\\.\${EXT}" "Icon" "$2"
!macroend
`;

function uninstallBlock({ ext, family }) {
  return `
  ; .${ext} (${family})
  DeleteRegValue HKCU "Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.Document"
  DeleteRegValue HKLM "Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.Document"
  DeleteRegValue SHELL_CONTEXT "Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.${ext}"
  DeleteRegKey SHELL_CONTEXT "Software\\Classes\\UniView.${ext}"`;
}

export function generateInstallerNsh() {
  const install = FILE_TYPES.map(
    ({ ext, family, typeName }) =>
      `  ; .${ext} (${family})\n` +
      `  DeleteRegValue HKCU "Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.Document"\n` +
      `  DeleteRegValue HKLM "Software\\Classes\\.${ext}\\OpenWithProgids" "UniView.Document"\n` +
      `  !insertmacro UniViewRegisterExt ${ext} ${family} "${typeName}"`
  ).join("\n");
  const uninstall = FILE_TYPES.map(uninstallBlock).join("\n");

  return `; Generated by scripts/gen-installer-nsh.mjs. Do not edit by hand.
; Registers one ProgID per extension and keeps the previous handler's icon and type name.
; Fallback icons come from resources\\filetypes, copied there from build\\filetypes by electron-builder.
${REGISTER_MACRO}
!macro customInstall
  WriteRegStr SHELL_CONTEXT "Software\\RegisteredApplications" "UniView" "Software\\UniView\\Capabilities"
  WriteRegStr SHELL_CONTEXT "Software\\UniView\\Capabilities" "ApplicationName" "UniView"
  WriteRegStr SHELL_CONTEXT "Software\\UniView\\Capabilities" "ApplicationDescription" "View documents and other files with UniView."

  ; Older builds registered one UniView.Document class for every format and left its value in
  ; each extension's OpenWithProgids. Clean both hives regardless of install mode.
  DeleteRegKey HKCU "Software\\Classes\\UniView.Document"
  DeleteRegKey HKLM "Software\\Classes\\UniView.Document"
${install}

  ${SHCHANGE}
!macroend

!macro customUnInstall
${uninstall}

  DeleteRegValue SHELL_CONTEXT "Software\\RegisteredApplications" "UniView"
  DeleteRegKey SHELL_CONTEXT "Software\\UniView\\Capabilities"
  DeleteRegKey SHELL_CONTEXT "Software\\UniView\\PrevHandlers"
  DeleteRegKey HKCU "Software\\Classes\\UniView.Document"
  DeleteRegKey HKLM "Software\\Classes\\UniView.Document"
  ${SHCHANGE}
!macroend
`;
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--out")) {
    console.error("Usage: node scripts/gen-installer-nsh.mjs [--out <path>]");
    process.exit(1);
  }
  const out = args.length ? resolve(args[1]) : DEFAULT_OUT;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, generateInstallerNsh());
  console.log(`Generated: ${out}`);
}
