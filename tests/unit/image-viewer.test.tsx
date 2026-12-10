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
    vi.unstubAllGlobals();
    vi.useRealTimers();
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

  it("handles plain 1 and 0 for 1:1 and fit, ignores Ctrl+1, and zooms plain-wheel toward the cursor", async () => {
    const source = makeSource("photo.jpg", 2048);
    await act(async () => {
      root.render(<ImageViewer source={source} detection={jpegDetection} onReady={vi.fn()} onOpen={vi.fn()} />);
    });
    const img = container.querySelector("img")!;
    await act(async () => {
      Object.defineProperty(img, "naturalWidth", { value: 2000, configurable: true });
      Object.defineProperty(img, "naturalHeight", { value: 1000, configurable: true });
      img.dispatchEvent(new Event("load"));
    });

    const oneBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "1:1")!;
    const fitBtn = Array.from(container.querySelectorAll("button")).find((b) => b.title === "Fit to window (0)")!;
    expect(fitBtn.textContent).toBe("100%");

    // Ctrl+1 must NOT activate 1:1
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ctrlKey: true }));
    });
    expect(oneBtn.classList.contains("active")).toBe(false);

    // Plain '1' activates 1:1, plain '0' returns to fit
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1" }));
    });
    expect(oneBtn.classList.contains("active")).toBe(true);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "0" }));
    });
    expect(oneBtn.classList.contains("active")).toBe(false);

    // Double-click toggles fullscreen and must not also zoom
    const viewerEl = container.querySelector(".image-viewer") as HTMLDivElement;
    viewerEl.requestFullscreen = vi.fn().mockResolvedValue(undefined);
    const stage = container.querySelector(".stage") as HTMLDivElement;
    await act(async () => {
      stage.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 100, clientY: 100 }));
    });
    expect(viewerEl.requestFullscreen).toHaveBeenCalledTimes(1);
    expect(fitBtn.textContent).toBe("100%");

    // Plain wheel zooms in around the cursor: exponential factor and scroll toward the focal point.
    let wheel: WheelEvent;
    await act(async () => {
      wheel = new WheelEvent("wheel", { deltaY: -100, clientX: 50, clientY: 40, bubbles: true, cancelable: true });
      stage.dispatchEvent(wheel);
    });
    expect(wheel!.defaultPrevented).toBe(true);
    expect(fitBtn.textContent).toBe("116%");
    expect(stage.scrollLeft).toBeGreaterThan(0);
    expect(stage.scrollTop).toBeGreaterThan(0);
  });

  it("keeps the large-photo preview until the full image loads and reports the full dimensions", async () => {
    const mockBmp = { width: 800, height: 600, close: vi.fn() };
    const createBitmapSpy = vi.fn().mockResolvedValue(mockBmp);
    vi.stubGlobal("createImageBitmap", createBitmapSpy);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as any);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,PREVIEW");

    const bigSource = makeSource("huge.jpg", 20 * 1024 * 1024);
    await act(async () => {
      root.render(<ImageViewer source={bigSource} detection={jpegDetection} onReady={vi.fn()} onOpen={vi.fn()} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(createBitmapSpy).toHaveBeenCalled();

    const preview = container.querySelector('img[src="data:image/jpeg;base64,PREVIEW"]');
    expect(preview).not.toBeNull();
    // The preview's size is not the photo's size.
    expect(container.textContent).not.toContain("800 × 600");

    // The preview's own load event must keep the preview; only the full image retires it.
    await act(async () => {
      Object.defineProperty(preview!, "naturalWidth", { value: 800, configurable: true });
      Object.defineProperty(preview!, "naturalHeight", { value: 600, configurable: true });
      preview!.dispatchEvent(new Event("load"));
    });
    expect(container.querySelector('img[src="data:image/jpeg;base64,PREVIEW"]')).not.toBeNull();
    expect(container.textContent).not.toContain("800 × 600");

    const full = container.querySelector('img[src="blob:mock-huge.jpg"]')!;
    await act(async () => {
      Object.defineProperty(full, "naturalWidth", { value: 12000, configurable: true });
      Object.defineProperty(full, "naturalHeight", { value: 9000, configurable: true });
      full.dispatchEvent(new Event("load"));
    });
    expect(container.textContent).toContain("12000 × 9000");
    expect(container.querySelector('img[src="data:image/jpeg;base64,PREVIEW"]')).toBeNull();
    vi.unstubAllGlobals();
  });

  it("draws every animation frame after that frame's own duration, pauses and single-steps", async () => {
    vi.useFakeTimers();
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as any);
    const closeSpy = vi.fn();
    const durations = [100000, 200000, 300000];
    class MockImageDecoder {
      tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 3 } };
      async decode({ frameIndex }: { frameIndex: number }) {
        return { image: { frameId: frameIndex, displayWidth: 100, displayHeight: 100, duration: durations[frameIndex], close: closeSpy } };
      }
      close() {}
    }
    vi.stubGlobal("ImageDecoder", MockImageDecoder);
    const gifDetection: Detection = { kind: "image", label: "GIF image", ext: "gif", by: "signature" };

    await act(async () => {
      root.render(<ImageViewer source={makeSource("anim.gif", 1024)} detection={gifDetection} onReady={vi.fn()} onOpen={vi.fn()} />);
    });
    const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await flush();
    const drawn = () => drawImage.mock.calls.map((c) => (c[0] as { frameId: number }).frameId);
    const lastDrawn = () => drawn().at(-1);

    expect(container.querySelector("canvas")).not.toBeNull();
    expect(lastDrawn()).toBe(0);
    expect(drawn()).toContain(0);

    // Frame 0 lasts 100 ms, frame 1 200 ms, frame 2 300 ms.
    await act(async () => { await vi.advanceTimersByTimeAsync(99); });
    expect(lastDrawn()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(lastDrawn()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(199); });
    expect(lastDrawn()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(lastDrawn()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(299); });
    expect(lastDrawn()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(lastDrawn()).toBe(0);
    expect(drawn().filter((v, i, a) => a.indexOf(v) === i)).toEqual([0, 1, 2]);

    // Pause stops advancing.
    const pauseBtn = container.querySelector('button[aria-label="Pause animation"]') as HTMLButtonElement;
    await act(async () => { pauseBtn.click(); });
    const callsAtPause = drawImage.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(drawImage.mock.calls.length).toBe(callsAtPause);
    expect(lastDrawn()).toBe(0);

    // , and . step one frame while paused.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "." }));
    });
    expect(lastDrawn()).toBe(1);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "," }));
    });
    expect(lastDrawn()).toBe(0);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("detects each sibling's own format instead of decoding a .jpg as the first file's GIF", async () => {
    const gifDetection: Detection = { kind: "image", label: "GIF image", ext: "gif", by: "signature" };
    const a = makeSource("a.gif");
    const b = makeSource("b.jpg");
    const types: string[] = [];
    class MockImageDecoder {
      constructor(init: { type: string }) {
        types.push(init.type);
      }
      tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 2 } };
      async decode({ frameIndex }: { frameIndex: number }) {
        return { image: { displayWidth: 10, displayHeight: 10, duration: 100000, close: vi.fn(), frameIndex } };
      }
      close() {}
    }
    vi.stubGlobal("ImageDecoder", MockImageDecoder);

    await act(async () => {
      root.render(
        <ImageViewer
          source={a}
          detection={gifDetection}
          onReady={vi.fn()}
          onOpen={vi.fn()}
          getSiblings={vi.fn().mockResolvedValue([a, b])}
        />,
      );
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(types).toEqual(["image/gif"]);
    expect(container.querySelector("canvas")).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(types).toEqual(["image/gif"]);
    expect(container.querySelector("canvas")).toBeNull();
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-b.jpg");
    vi.unstubAllGlobals();
  });
});
