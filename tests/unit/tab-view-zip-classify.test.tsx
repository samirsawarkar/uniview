import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { strToU8, zipSync } from "fflate";
import { TabView } from "../../src/ui/TabView";
import type { Detection, FileSource } from "../../src/core/types";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** An Office archive whose first local header claims a data descriptor, hiding later names from the head. */
function descriptorZip(): Uint8Array {
  const bytes = zipSync({ "aaa.bin": strToU8("x"), "word/document.xml": strToU8("<w:document/>") });
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  v.setUint16(6, v.getUint16(6, true) | 0x08, true);
  v.setUint32(18, 0, true);
  return bytes;
}

describe("TabView ZIP classification", () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("classifies a ZIP from its central directory without reading the whole file", async () => {
    const bytes = descriptorZip();
    const source: FileSource = {
      id: "descriptor-docx",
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
    expect(detected).toMatchObject({ kind: "docx", by: "container" });
  });
});
