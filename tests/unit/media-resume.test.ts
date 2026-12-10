import { describe, it, expect } from "vitest";
import { createResumeStore } from "../../src/core/media-resume";

const KEY = "uniview.resume.v1";
const DAY = 24 * 60 * 60 * 1000;

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

function readRaw(storage: { data: Map<string, string> }) {
  return JSON.parse(storage.data.get(KEY) ?? "[]") as Array<{
    k: string;
    t: number;
    d: number;
    at: number;
  }>;
}

describe("media-resume: thresholds", () => {
  it("saves and returns a resume point after 10 seconds", () => {
    const storage = memoryStorage();
    const store = createResumeStore(storage, { now: () => 1000 });
    store.set("a.mp4", 40, 600);
    expect(store.get("a.mp4")).toBe(40);
    expect(readRaw(storage)).toEqual([{ k: "a.mp4", t: 40, d: 600, at: 1000 }]);
    expect(store.get("missing.mp4")).toBeNull();
  });

  it("ignores points below 10 seconds and non-finite or zero durations", () => {
    const storage = memoryStorage();
    const store = createResumeStore(storage);
    store.set("a.mp4", 9.9, 600);
    store.set("b.mp4", Number.NaN, 600);
    store.set("c.mp4", 50, Number.POSITIVE_INFINITY);
    store.set("d.mp4", 50, 0);
    expect(storage.data.has(KEY)).toBe(false);
  });

  it("clears near the end (5%, minimum 15 seconds)", () => {
    const storage = memoryStorage();
    const store = createResumeStore(storage);
    store.set("short.mp4", 100, 600);
    store.set("short.mp4", 585, 600); // 15s left: clear
    expect(store.get("short.mp4")).toBeNull();

    store.set("short.mp4", 569, 600); // 31s left: keep
    expect(store.get("short.mp4")).toBe(569);
    store.set("short.mp4", 570, 600); // 30s left = 5%: clear
    expect(store.get("short.mp4")).toBeNull();

    store.set("long.mp4", 3000, 3600);
    store.set("long.mp4", 3421, 3600); // 179s left < 5% (180s): clear
    expect(store.get("long.mp4")).toBeNull();
    store.set("long.mp4", 3419, 3600); // 181s left: keep
    expect(store.get("long.mp4")).toBe(3419);
  });
});

describe("media-resume: ordering and limits", () => {
  it("keeps the most recent point first and trims to max (LRU)", () => {
    const storage = memoryStorage();
    let now = 1;
    const store = createResumeStore(storage, { max: 2, now: () => now++ });
    store.set("a.mp4", 30, 600);
    store.set("b.mp4", 30, 600);
    store.set("c.mp4", 30, 600);
    expect(readRaw(storage).map((e) => e.k)).toEqual(["c.mp4", "b.mp4"]);
    expect(store.get("a.mp4")).toBeNull();
    expect(store.get("b.mp4")).toBe(30);
  });

  it("re-setting a key moves it to the front without duplicating it", () => {
    const storage = memoryStorage();
    const store = createResumeStore(storage, { now: () => 5000 });
    store.set("a.mp4", 30, 600);
    store.set("b.mp4", 30, 600);
    store.set("a.mp4", 90, 600);
    expect(readRaw(storage)).toEqual([
      { k: "a.mp4", t: 90, d: 600, at: 5000 },
      { k: "b.mp4", t: 30, d: 600, at: 5000 },
    ]);
  });

  it("clear removes one key and leaves the rest", () => {
    const storage = memoryStorage();
    const store = createResumeStore(storage);
    store.set("a.mp4", 30, 600);
    store.set("b.mp4", 30, 600);
    store.clear("a.mp4");
    store.clear("never-there.mp4");
    expect(store.get("a.mp4")).toBeNull();
    expect(store.get("b.mp4")).toBe(30);
  });
});

describe("media-resume: durability", () => {
  it("returns null for entries older than 180 days", () => {
    const storage = memoryStorage();
    let now = Date.UTC(2026, 0, 1);
    const store = createResumeStore(storage, { now: () => now });
    store.set("a.mp4", 30, 600);
    now += 179 * DAY;
    expect(store.get("a.mp4")).toBe(30);
    now += 2 * DAY;
    expect(store.get("a.mp4")).toBeNull();
  });

  it("treats corrupt or non-array JSON as empty and rewrites it on set", () => {
    const storage = memoryStorage();
    storage.setItem(KEY, "{not json");
    const store = createResumeStore(storage);
    expect(store.get("a.mp4")).toBeNull();
    store.set("a.mp4", 30, 600);
    expect(store.get("a.mp4")).toBe(30);

    storage.setItem(KEY, JSON.stringify({ k: "a.mp4" }));
    expect(store.get("a.mp4")).toBeNull();
  });

  it("swallows storage write failures (quota)", () => {
    const storage = memoryStorage();
    storage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const store = createResumeStore(storage);
    expect(() => store.set("a.mp4", 30, 600)).not.toThrow();
    expect(() => store.clear("a.mp4")).not.toThrow();
  });

  it("swallows a storage read failure", () => {
    const store = createResumeStore({
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {},
      removeItem: () => {},
    });
    expect(store.get("a.mp4")).toBeNull();
  });
});
