import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import TiffViewer, { isBigTiff } from "../../src/viewers/TiffViewer";
import type { Detection, FileSource } from "../../src/core/types";

// Page decoding is utif2's job; the viewer's job is switching pages and drawing the right one.
const utif = vi.hoisted(() => ({
  decode: vi.fn(),
  decodeImage: vi.fn(),
  toRGBA8: vi.fn(),
}));
vi.mock("utif2", () => utif);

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
    vi.unstubAllGlobals();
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

  it("switches to the second page of a multi-page TIFF and draws it", async () => {
    utif.decode.mockReturnValue([
      { t256: [4], t257: [3] },
      { t256: [8], t257: [6] },
    ]);
    utif.toRGBA8.mockImplementation((ifd: { t256: number[]; t257: number[] }) =>
      new Uint8Array(ifd.t256[0]! * ifd.t257[0]! * 4),
    );
    const putImageData = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ putImageData } as never);
    // jsdom ships no ImageData; the canvas draw just needs the plain record.
    class MockImageData {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    }
    vi.stubGlobal("ImageData", MockImageData);

    const page2Source: FileSource = {
      id: "scan.tif",
      name: "scan.tif",
      size: 12,
      url: async () => "blob:mock-scan",
      readAll: async () => new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0, 0, 0xff, 0xff]).buffer,
      readRange: async () => new ArrayBuffer(0),
      release: () => {},
    };

    await act(async () => {
      root.render(
        <TiffViewer source={page2Source} detection={tiffDetection} onReady={vi.fn()} onOpen={vi.fn()} />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const first = container.querySelector("canvas")!;
    expect([first.width, first.height]).toEqual([4, 3]);
    expect(container.textContent).toContain("Page 1 of 2");

    const page2 = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Page 2")!;
    expect(page2).not.toBeUndefined();
    await act(async () => {
      page2.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const second = container.querySelector("canvas")!;
    expect([second.width, second.height]).toEqual([8, 6]);
    expect(container.textContent).toContain("Page 2 of 2");
    const drawn = putImageData.mock.calls.at(-1)![0] as ImageData;
    expect(drawn.width).toBe(8);
    expect(drawn.height).toBe(6);
    expect(drawn.data.length).toBe(8 * 6 * 4);
    expect(utif.toRGBA8).toHaveBeenCalledTimes(2);
  });
});
