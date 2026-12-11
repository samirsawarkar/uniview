import { describe, it, expect } from "vitest";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { FileSource } from "../../src/core/types";
import { HEX_PAGE, useHexPages } from "../../src/viewers/hex/useHexPages";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("useHexPages", () => {
  it("keeps at most 64 pages cached when the window scrolls fast", async () => {
    const source: FileSource = {
      id: "hex-pages",
      name: "pages.bin",
      size: HEX_PAGE * 2000,
      readAll: async () => new ArrayBuffer(0),
      readRange: async (start, end) => {
        // A slow read, so the next window change cancels this effect before it finishes.
        await new Promise((resolve) => setTimeout(resolve, 1));
        return new ArrayBuffer(end - start);
      },
      url: async () => "blob:hex-pages",
      release: () => {},
    };

    let moveTo: (first: number, last: number) => void = () => {};
    let pages = new Map<number, Uint8Array | null>();
    function Probe() {
      const [window, setWindow] = useState<[number, number]>([0, 2]);
      moveTo = (first, last) => setWindow([first, last]);
      pages = useHexPages(source, window[0], window[1], window[0], window[1]);
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Probe />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(pages.size).toBe(3);

    // Each commit cancels the previous effect mid-read; aborted pages must not pile up.
    for (let index = 1; index <= 120; index++) {
      await act(async () => {
        moveTo(index * 5, index * 5 + 2);
      });
    }
    // Abort the last effect too, before its reads finish, and ask for a window still cached:
    // nothing new to fetch, so only eviction can shrink the cache.
    await act(async () => {
      moveTo(0, 2);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(pages.size).toBeLessThanOrEqual(64);
    await act(async () => root.unmount());
    container.remove();
  });
});
