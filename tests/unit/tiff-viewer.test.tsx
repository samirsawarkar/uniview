import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import TiffViewer, { isBigTiff } from "../../src/viewers/TiffViewer";
import type { Detection, FileSource } from "../../src/core/types";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tiffDetection: Detection = {
  kind: "tiff",
  label: "TIFF image",
  ext: "tif",
  by: "signature",
};

describe("TiffViewer", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("detects BigTIFF headers", () => {
    const le = new Uint8Array([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00, 0x00, 0x00]).buffer;
    const be = new Uint8Array([0x4d, 0x4d, 0x00, 0x2b, 0x00, 0x08, 0x00, 0x00]).buffer;
    const std = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]).buffer;
    expect(isBigTiff(le)).toBe(true);
    expect(isBigTiff(be)).toBe(true);
    expect(isBigTiff(std)).toBe(false);
  });

  it("shows a clear card with View as hex for BigTIFF", async () => {
    const onFallback = vi.fn();
    const bigTiffBytes = new Uint8Array([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00, 0x00, 0x00]);
    const source: FileSource = {
      id: "huge.tif",
      name: "huge.tif",
      size: bigTiffBytes.length,
      url: async () => "blob:mock-huge",
      readAll: async () => bigTiffBytes.buffer,
      readRange: async () => new ArrayBuffer(0),
      release: () => {},
    };

    await act(async () => {
      root.render(
        <TiffViewer
          source={source}
          detection={tiffDetection}
          onReady={vi.fn()}
          onOpen={vi.fn()}
          onFallback={onFallback}
        />,
      );
    });

    expect(container.textContent).toContain("BigTIFF");
    const hexBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("View as hex"),
    );
    expect(hexBtn).not.toBeUndefined();
    await act(async () => {
      hexBtn!.click();
    });
    expect(onFallback).toHaveBeenCalledWith("binary");
  });
});
