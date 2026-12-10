import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { strToU8, zipSync } from "fflate";
import { TabView } from "../../src/ui/TabView";
import { MAX_ZIP_ENTRIES } from "../../src/core/zip";
import type { Detection, FileSource } from "../../src/core/types";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** An Office/EPUB archive whose first local header claims a data descriptor, hiding later names from the head. */
function descriptorZip(marker: string): Uint8Array {
  const files: Record<string, Uint8Array> = { "aaa.bin": strToU8("x"), [marker]: strToU8("<root/>") };
  if (marker === "META-INF/container.xml") files["OEBPS/content.opf"] = strToU8("<package/>");
  const bytes = zipSync(files);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  v.setUint16(6, v.getUint16(6, true) | 0x08, true);
  v.setUint32(18, 0, true);
  return bytes;
}

/** A descriptor-hidden ZIP with `MAX_ZIP_ENTRIES` dummy entries before the marker. */
function deepDescriptorZip(marker: string): Uint8Array {
  const base = descriptorZip(marker);
  const bv = new DataView(base.buffer, base.byteOffset, base.byteLength);
  let eocd = base.length - 22;
  while (eocd >= 0 && bv.getUint32(eocd, true) !== 0x06054b50) eocd--;
  const cdOffset = bv.getUint32(eocd + 16, true);
  const cdSize = bv.getUint32(eocd + 12, true);
  const localPart = base.subarray(0, cdOffset);
  const origCd = base.subarray(cdOffset, cdOffset + cdSize);

  const dummyCount = MAX_ZIP_ENTRIES;
  const nameLen = 6;
  const dummyRecSize = 46 + nameLen;
  const totalCdSize = dummyCount * dummyRecSize + origCd.length;
  const totalCount = dummyCount + 2;
  const out = new Uint8Array(localPart.length + totalCdSize + 98);
  out.set(localPart, 0);
  const v = new DataView(out.buffer);
  let p = localPart.length;
  for (let i = 0; i < dummyCount; i++) {
    v.setUint32(p, 0x02014b50, true);
    v.setUint16(p + 28, nameLen, true);
    const s = i.toString(36).padStart(nameLen, "0");
    for (let k = 0; k < nameLen; k++) out[p + 46 + k] = s.charCodeAt(k);
    p += dummyRecSize;
  }
  out.set(origCd, p);
  p += origCd.length;

  const zip64EocdOffset = p;
  v.setUint32(p, 0x06064b50, true);
  v.setBigUint64(p + 4, 44n, true);
  v.setBigUint64(p + 24, BigInt(totalCount), true);
  v.setBigUint64(p + 32, BigInt(totalCount), true);
  v.setBigUint64(p + 40, BigInt(totalCdSize), true);
  v.setBigUint64(p + 48, BigInt(localPart.length), true);
  p += 56;
  v.setUint32(p, 0x07064b50, true);
  v.setBigUint64(p + 8, BigInt(zip64EocdOffset), true);
  v.setUint32(p + 16, 1, true);
  p += 20;
  v.setUint32(p, 0x06054b50, true);
  v.setUint16(p + 10, 0xffff, true);
  v.setUint32(p + 12, 0xffffffff, true);
  v.setUint32(p + 16, 0xffffffff, true);
  return out;
}

describe("TabView ZIP classification", () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function classify(bytes: Uint8Array, id: string): Promise<Detection | null> {
    const source: FileSource = {
      id,
      name: "sample.zip",
      size: bytes.byteLength,
      readAll: async () => {
        throw new Error("readAll must not be used to classify an archive");
      },
      readRange: async (start, end) => bytes.slice(start, end).buffer as ArrayBuffer,
      url: async () => "blob:zip",
      release() {},
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    let detected: Detection | null = null;
    await act(async () => {
      root.render(
        <TabView
          source={source}
          onDetected={(d) => {
            detected = d;
          }}
          onReady={() => {}}
          onOpen={() => {}}
        />,
      );
    });
    for (let i = 0; i < 100 && !detected; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
    }
    return detected;
  }

  it.each([
    ["word/document.xml", "docx"],
    ["xl/workbook.xml", "sheet"],
    ["ppt/presentation.xml", "pptx"],
    ["META-INF/container.xml", "epub"],
  ] as const)("classifies %s as %s from its central directory without reading the whole file", async (marker, expectedKind) => {
    const detected = await classify(descriptorZip(marker), `descriptor-${expectedKind}`);
    expect(detected).toMatchObject({ kind: expectedKind, by: "container" });
  });

  it("classifies a package whose marker lies beyond MAX_ZIP_ENTRIES", async () => {
    const detected = await classify(deepDescriptorZip("word/document.xml"), "deep-docx");
    expect(detected).toMatchObject({ kind: "docx", by: "container" });
  });
});
