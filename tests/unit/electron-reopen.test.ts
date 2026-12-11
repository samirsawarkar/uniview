import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createElectronBridge, type ElectronApi } from "../../src/shells/electron";

describe("Electron source reopen", () => {
  let disk: Uint8Array;
  let fakeApi: ElectronApi;

  beforeEach(() => {
    disk = new Uint8Array(10);
    for (let i = 0; i < 10; i++) {
      disk[i] = i;
    }

    fakeApi = {
      pickFiles: vi.fn(),
      readRange: vi.fn(async (_token: string, start: number, end: number) => {
        const clampedEnd = Math.min(end, disk.length);
        const clampedStart = Math.min(start, clampedEnd);
        const slice = disk.subarray(clampedStart, clampedEnd);
        const copy = new Uint8Array(slice);
        return copy.buffer;
      }),
      reveal: vi.fn(),
      onOpenFiles: vi.fn(() => () => {}),
      ready: vi.fn(),
      thumbnail: vi.fn(async () => null),
      share: {} as any,
      remotePost: vi.fn(),
    };

    (window as any).uniview = fakeApi;
  });

  afterEach(() => {
    delete (window as any).uniview;
  });

  it("reopens through the restore id so the file stays in the session", async () => {
    const restoreId = "a".repeat(32);
    fakeApi.pickFiles = vi.fn(async () => [
      { token: "token-9", name: "test.txt", path: "/path/to/test.txt", size: 10, restoreId },
    ]);
    fakeApi.restoreSession = vi.fn(async (id: string) => ({
      token: "token-10",
      name: "test.txt",
      path: "/path/to/test.txt",
      size: 11,
      restoreId: id,
    }));

    const bridge = createElectronBridge();
    const [source] = await bridge.pickFiles();
    expect(source!.restoreId).toBe(restoreId);

    const reopened = await source!.reopen!();
    expect(fakeApi.restoreSession).toHaveBeenCalledWith(restoreId);
    expect(reopened.restoreId).toBe(restoreId);
  });

  it("confirms a media sibling by token, never by path, then reopens through its new restore id", async () => {
    const restoreId = "c".repeat(32);
    fakeApi.pickFiles = vi.fn(async () => [
      { token: "token-1", name: "clip.mp4", path: "/videos/clip.mp4", size: 10, sibling: true },
    ]);
    fakeApi.openToken = vi.fn(async () => ({
      token: "token-2",
      name: "clip.mp4",
      path: "/videos/clip.mp4",
      size: 12,
      restoreId,
    }));

    const bridge = createElectronBridge();
    const [source] = await bridge.pickFiles();
    const reopened = await source!.reopen!();
    expect(fakeApi.openToken).toHaveBeenCalledWith("token-1");
    expect(reopened.restoreId).toBe(restoreId);
    expect(reopened.size).toBe(12);
  });

  // Catches: reopen reusing the old size or token
  it("returns fresh source with current size and bytes after file grows", async () => {
    const restoreId = "b".repeat(32);
    fakeApi.pickFiles = vi.fn(async () => [
      { token: "token-1", name: "test.txt", path: "/path/to/test.txt", size: 10, restoreId },
    ]);
    fakeApi.restoreSession = vi.fn(async (id: string) => ({
      token: "token-2",
      name: "test.txt",
      path: "/path/to/test.txt",
      size: disk.length,
      restoreId: id,
    }));

    const bridge = createElectronBridge();
    const [source] = await bridge.pickFiles();
    expect(source!.size).toBe(10);
    expect((await source!.readAll()).byteLength).toBe(10);

    // Grow the disk from 10 to 30 bytes
    const newDisk = new Uint8Array(30);
    newDisk.set(disk);
    for (let i = 10; i < 30; i++) {
      newDisk[i] = i;
    }
    disk = newDisk;

    // The original source's readAll keeps its old range; the reopened source sees the new size and bytes.
    expect((await source!.readAll()).byteLength).toBe(10);
    expect(source!.reopen).toBeDefined();
    const reopened = await source!.reopen!();
    expect(reopened.size).toBe(30);
    expect(new Uint8Array(await reopened.readAll())).toEqual(disk);
  });
});
