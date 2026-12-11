import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM module without types
import { createSessionStore } from "../../electron/lib/session-store.mjs";

const id = (n: number) => n.toString(16).padStart(32, "0");

describe("session.json storage", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(os.tmpdir(), "uniview-store-"));
    file = join(dir, "session.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes through a temp file and renames it into place", async () => {
    const calls: string[] = [];
    const real = await import("node:fs/promises");
    const fs = {
      ...real,
      writeFile: async (p: string, data: string) => {
        calls.push(`write:${p}`);
      },
      rename: async (from: string, to: string) => {
        calls.push(`rename:${from}->${to}`);
      },
    };
    const store = createSessionStore({ file, fs });

    await store.record("C:\\docs\\a.txt");
    await store.flush();

    expect(calls[0]).toMatch(/\.tmp$/);
    expect(calls[0]).not.toBe(`write:${file}`);
    expect(calls[1]).toBe(`rename:${calls[0]!.slice("write:".length)}->${file}`);
  });

  it("leaves the previous record intact when a write fails before the rename", async () => {
    const first = createSessionStore({ file });
    await first.record("C:\\docs\\a.txt");
    await first.flush();

    const real = await import("node:fs/promises");
    const fs = {
      ...real,
      writeFile: async () => {
        throw new Error("disk full");
      },
    };
    const failing = createSessionStore({ file, fs });
    await failing.record("C:\\docs\\b.txt");
    await failing.flush();

    const onDisk = await readFile(file, "utf8");
    expect(onDisk).toContain("a.txt");
    expect(onDisk).not.toContain("b.txt");
    expect((await readdir(dir)).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("caps a read at 1 MB instead of parsing an unbounded file", async () => {
    const entries = Array.from({ length: 20_000 }, (_, i) => ({ id: id(i + 1), path: `C:\\x\\${i}.txt` }));
    await writeFile(file, JSON.stringify({ entries }));
    const store = createSessionStore({ file });
    expect(await store.resolve(id(1))).toBeUndefined();
  });

  it("keeps at most 50 recorded paths", async () => {
    const entries = Array.from({ length: 60 }, (_, i) => ({ id: id(i + 1), path: `C:\\x\\${i}.txt` }));
    await writeFile(file, JSON.stringify({ entries }));
    const store = createSessionStore({ file });
    expect(await store.resolve(id(1))).toBe("C:\\x\\0.txt");
    expect(await store.resolve(id(60))).toBeUndefined();

    await store.record("C:\\x\\new.txt");
    await store.flush();
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.entries).toHaveLength(50);
  });
});
