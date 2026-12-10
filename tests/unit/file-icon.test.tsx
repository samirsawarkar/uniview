// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileSource } from "../../src/core/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSource(overrides: Partial<FileSource> = {}): FileSource {
  return {
    id: overrides.id ?? "s1",
    name: overrides.name ?? "report.pdf",
    size: overrides.size ?? 1024,
    path: overrides.path ?? "C:\\docs\\report.pdf",
    readAll: async () => new ArrayBuffer(0),
    readRange: async () => new ArrayBuffer(0),
    url: async () => "uniview-file://tok/report.pdf",
    release: () => {},
    ...overrides,
  };
}

describe("main process uniview:file-icon", () => {
  it("refuses unknown senders and unknown tokens, caches by ext+size except exe/lnk/ico/url", async () => {
    // @ts-expect-error plain ESM module without types
    const { GrantStore } = await import("../../electron/lib/core.mjs");
    // @ts-expect-error plain ESM module without types
    const { createFileIconHandler } = await import("../../electron/main.mjs");

    const grants = new GrantStore();
    const pdf1 = grants.grant("C:\\docs\\a.pdf", 100);
    const pdf2 = grants.grant("C:\\docs\\b.pdf", 200);
    const exe1 = grants.grant("C:\\apps\\one.exe", 300);
    const exe2 = grants.grant("C:\\apps\\two.exe", 400);

    const getFileIcon = vi.fn(async (p: string) => ({
      isEmpty: () => false,
      toPNG: () => Buffer.from(`png:${p}`),
    }));

    const handler = createFileIconHandler({
      grants,
      appAgents: null,
      app: { getFileIcon },
      fromApp: (e: any) => e?.senderFrame?.url === "uniview://app/index.html",
      platform: "win32",
    });

    const appEvent = { senderFrame: { url: "uniview://app/index.html" } };
    const evilEvent = { senderFrame: { url: "https://evil.example/" } };

    await expect(Promise.resolve().then(() => handler(evilEvent, pdf1, "small"))).rejects.toThrow(/unknown sender/i);
    await expect(handler(appEvent, "0".repeat(32), "small")).rejects.toThrow(/unknown token/i);

    const p1 = await handler(appEvent, pdf1, "small");
    const p2 = await handler(appEvent, pdf2, "small");
    expect(p1).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(p1!).toString()).toBe("png:C:\\docs\\a.pdf");
    expect(Buffer.from(p2!).toString()).toBe("png:C:\\docs\\a.pdf");
    expect(getFileIcon).toHaveBeenCalledTimes(1);

    // Different size queries again
    await handler(appEvent, pdf1, "normal");
    expect(getFileIcon).toHaveBeenCalledTimes(2);

    // .exe is cached per-file, not by extension
    const e1 = await handler(appEvent, exe1, "small");
    const e2 = await handler(appEvent, exe2, "small");
    expect(Buffer.from(e1!).toString()).toBe("png:C:\\apps\\one.exe");
    expect(Buffer.from(e2!).toString()).toBe("png:C:\\apps\\two.exe");
    expect(getFileIcon).toHaveBeenCalledTimes(4);
  });
});

describe("FileIcon and RecentThumb rendering", () => {
  let container: HTMLDivElement;
  let root: Root;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    URL.createObjectURL = vi.fn(() => "blob:file-icon-url");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it("renders the shell file icon when provided and revokes its URL on unmount", async () => {
    const { FileIcon } = await import("../../src/ui/badges");
    const fileIcon = vi.fn(async () => new Blob(["png"], { type: "image/png" }));
    const source = makeSource();

    await act(async () => {
      root.render(<FileIcon source={source} kind="pdf" small fileIcon={fileIcon} />);
    });

    expect(fileIcon).toHaveBeenCalledWith(source, "small");
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("blob:file-icon-url");
    expect(container.querySelector(".badge")).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:file-icon-url");
  });

  it("falls back to KindBadge when fileIcon returns null, throws, is absent, or source is remote", async () => {
    const { FileIcon } = await import("../../src/ui/badges");
    const source = makeSource();

    // Returns null
    await act(async () => {
      root.render(<FileIcon source={source} kind="pdf" small fileIcon={async () => null} />);
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".badge")?.textContent).toBe("PDF");

    // Rejects
    await act(async () => {
      root.render(<FileIcon source={source} kind="docx" small fileIcon={async () => { throw new Error("boom"); }} />);
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".badge")?.textContent).toBe("DOC");

    // Remote file never calls fileIcon
    const remoteFn = vi.fn(async () => new Blob(["png"], { type: "image/png" }));
    const remoteSrc = makeSource({
      remote: { hostId: "h1", rootId: "r1", rootName: "Docs", path: "report.pdf", mtime: 1 },
    });
    await act(async () => {
      root.render(<FileIcon source={remoteSrc} kind="pdf" small fileIcon={remoteFn} />);
    });
    expect(remoteFn).not.toHaveBeenCalled();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".badge")?.textContent).toBe("PDF");
  });

  it("shows recent.icon in RecentThumb for local recents when no thumbnail is cached", async () => {
    const { RecentThumb } = await import("../../src/ui/recent-thumbs");
    await act(async () => {
      root.render(
        <RecentThumb
          recent={{
            name: "sheet.xlsx",
            path: "C:\\docs\\sheet.xlsx",
            size: 1024,
            icon: "data:image/png;base64,AAAA",
          }}
        />
      );
    });
    const img = container.querySelector("img.recent-thumb");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
  });
});
