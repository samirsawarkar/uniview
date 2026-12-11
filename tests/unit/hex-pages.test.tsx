import { describe, it, expect } from "vitest";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { FileSource } from "../../src/core/types";
import { HEX_PAGE, useHexPages } from "../../src/viewers/hex/useHexPages";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("useHexPages", () => {
  it("keeps at most 64 pages cached when the window scrolls fast", async () => {
    // Every read waits until the test resolves it, so the order is fixed: move on
    // first (which aborts the read), then resolve it as a late reply.
    const reads: Array<() => void> = [];
    const source: FileSource = {
      id: "hex-pages",
      name: "pages.bin",
      size: HEX_PAGE * 2000,
      readAll: async () => new ArrayBuffer(0),
      readRange: (start, end) =>
        new Promise<ArrayBuffer>((resolve) => {
          reads.push(() => resolve(new ArrayBuffer(end - start)));
        }),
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

    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Probe />);
    });

    // Read the first window to completion, one page per reply.
    while (pages.size < 3) {
      expect(reads.length).toBe(1);
      reads.shift()!();
      await flush();
    }

    // Each move aborts the read of the previous window. Its late reply must be
    // dropped; the old code cached that page although the effect was cancelled.
    let aborted: (() => void) | undefined;
    for (let index = 1; index <= 120; index++) {
      await act(async () => {
        moveTo(index * 5, index * 5 + 2);
      });
      if (aborted) {
        aborted();
        await flush();
      }
      aborted = reads.shift();
    }

    // Abort the last read too and ask for the cached first window: nothing new to fetch.
    await act(async () => {
      moveTo(0, 2);
    });
    aborted!();
    await flush();

    expect(pages.size).toBeLessThanOrEqual(64);
    await act(async () => root.unmount());
    container.remove();
  });
});
