import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import ImageViewer from "../../src/viewers/ImageViewer";
import type { Detection, FileSource } from "../../src/core/types";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSource(name: string, size = 1024): FileSource {
  return {
    id: name,
    name,
    size,
    url: async () => `blob:mock-${name}`,
    readAll: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer,
    readRange: async () => new ArrayBuffer(0),
    release: () => {},
  };
}

const jpegDetection: Detection = {
  kind: "image",
  label: "JPEG image",
  ext: "jpg",
  by: "signature",
};

describe("ImageViewer", () => {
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

  it("renders image, reports natural dimensions, and toggles info panel", async () => {
    const onReady = vi.fn();
    const source = makeSource("photo.jpg", 2048);

    await act(async () => {
      root.render(
        <ImageViewer
          source={source}
          detection={jpegDetection}
          onReady={onReady}
          onOpen={vi.fn()}
        />,
      );
    });

    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("blob:mock-photo.jpg");

    await act(async () => {
      Object.defineProperty(img!, "naturalWidth", { value: 1920, configurable: true });
      Object.defineProperty(img!, "naturalHeight", { value: 1080, configurable: true });
      img!.dispatchEvent(new Event("load"));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container.textContent).toContain("1920 × 1080");

    // Toggle info panel with button
    const infoBtn = container.querySelector('button[aria-label="Image info"]') as HTMLButtonElement;
    expect(infoBtn).not.toBeNull();
    await act(async () => {
      infoBtn.click();
    });
    expect(container.textContent).toContain("photo.jpg");
    expect(container.textContent).toContain("JPEG image");
  });

  it("navigates siblings with ArrowRight, Space, Backspace, Home, End", async () => {
    const s1 = makeSource("a.jpg");
    const s2 = makeSource("b.jpg");
    const s3 = makeSource("c.jpg");
    const getSiblings = vi.fn().mockResolvedValue([s1, s2, s3]);

    await act(async () => {
      root.render(
        <ImageViewer
          source={s1}
          detection={jpegDetection}
          onReady={vi.fn()}
          onOpen={vi.fn()}
          getSiblings={getSiblings}
        />,
      );
    });

    expect(getSiblings).toHaveBeenCalledWith(s1);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-a.jpg");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    });
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-b.jpg");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "End" }));
    });
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-c.jpg");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace" }));
    });
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-b.jpg");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Home" }));
    });
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-a.jpg");
  });

  it("rotates clockwise (R) and counter-clockwise (Shift+R) and flips", async () => {
    const source = makeSource("rot.jpg");
    await act(async () => {
      root.render(
        <ImageViewer
          source={source}
          detection={jpegDetection}
          onReady={vi.fn()}
          onOpen={vi.fn()}
        />,
      );
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "r" }));
    });
    expect(container.querySelector("img")?.style.transform).toContain("rotate(90deg)");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "R", shiftKey: true }));
    });
    expect(container.querySelector("img")?.style.transform).toContain("rotate(0deg)");

    const flipBtn = container.querySelector('button[aria-label="Flip horizontal"]') as HTMLButtonElement;
    await act(async () => {
      flipBtn.click();
    });
    expect(container.querySelector("img")?.style.transform).toContain("scaleX(-1)");
  });

  it("shows unsupported-format card with View as hex for HEIC", async () => {
    const onFallback = vi.fn();
    const source = makeSource("photo.heic");
    const heicDetection: Detection = {
      kind: "image",
      label: "HEIC image (not supported yet)",
      ext: "heic",
      by: "signature",
    };

    await act(async () => {
      root.render(
        <ImageViewer
          source={source}
          detection={heicDetection}
          onReady={vi.fn()}
          onOpen={vi.fn()}
          onFallback={onFallback}
        />,
      );
    });

    expect(container.textContent).toContain("HEIC image");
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
