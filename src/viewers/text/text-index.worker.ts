import type { FindOptions } from "../find/text-search";
import {
  TextEngine,
  type FindHit,
  type IndexInfo,
  type IndexProgress,
  type LineText,
} from "./text-engine";

export interface WorkerStart {
  type: "start";
  size: number;
  encoding?: string;
}
export interface WorkerLines {
  type: "lines";
  id: number;
  from: number;
  count: number;
}
export interface WorkerFind {
  type: "find";
  id: number;
  query: string;
  opts: FindOptions;
}
export interface WorkerCancel {
  type: "cancel-find";
}
export interface WorkerReadResult {
  type: "read-result";
  id: number;
  buffer: ArrayBuffer;
}
export interface WorkerReadError {
  type: "read-error";
  id: number;
  message: string;
}
export interface WorkerDispose {
  type: "dispose";
}

export type WorkerRequest =
  | WorkerStart
  | WorkerLines
  | WorkerFind
  | WorkerCancel
  | WorkerReadResult
  | WorkerReadError
  | WorkerDispose;

export type WorkerResponse =
  | { type: "read"; id: number; start: number; end: number }
  | { type: "progress"; progress: IndexProgress }
  | { type: "ready"; info: IndexInfo }
  | { type: "lines"; id: number; lines: LineText[] }
  | { type: "hits"; findId: number; hits: FindHit[] }
  | { type: "find-done"; findId: number; count: number; truncated: boolean }
  | { type: "error"; message: string };

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse) => void;
};

let engine: TextEngine | null = null;
let findCancelled = false;
let nextRead = 0;
const pendingReads = new Map<number, { resolve: (bytes: Uint8Array) => void; reject: (error: Error) => void }>();

function read(start: number, end: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const id = ++nextRead;
    pendingReads.set(id, { resolve, reject });
    ctx.postMessage({ type: "read", id, start, end });
  });
}

function fail(error: unknown): void {
  ctx.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
}

ctx.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  switch (msg.type) {
    case "read-result": {
      const pending = pendingReads.get(msg.id);
      if (!pending) return;
      pendingReads.delete(msg.id);
      pending.resolve(new Uint8Array(msg.buffer));
      return;
    }
    case "read-error": {
      const pending = pendingReads.get(msg.id);
      if (!pending) return;
      pendingReads.delete(msg.id);
      pending.reject(new Error(msg.message));
      return;
    }
    case "start": {
      engine?.dispose();
      findCancelled = false;
      const current = new TextEngine(read, msg.size, msg.encoding);
      engine = current;
      void current
        .index((progress) => ctx.postMessage({ type: "progress", progress }))
        .then((info) => {
          if (engine === current) ctx.postMessage({ type: "ready", info });
        })
        .catch(fail);
      return;
    }
    case "lines": {
      const current = engine;
      if (!current) {
        ctx.postMessage({ type: "lines", id: msg.id, lines: [] });
        return;
      }
      void current
        .getLines(msg.from, msg.count)
        .then((lines) => ctx.postMessage({ type: "lines", id: msg.id, lines }))
        .catch(fail);
      return;
    }
    case "find": {
      findCancelled = false;
      const current = engine;
      if (!current) {
        ctx.postMessage({ type: "find-done", findId: msg.id, count: 0, truncated: false });
        return;
      }
      void current
        .find(
          msg.query,
          msg.opts,
          (hits) => ctx.postMessage({ type: "hits", findId: msg.id, hits }),
          () => findCancelled || engine !== current,
        )
        .then((result) => {
          if (engine === current) {
            ctx.postMessage({ type: "find-done", findId: msg.id, count: result.count, truncated: result.truncated });
          }
        })
        .catch(fail);
      return;
    }
    case "cancel-find":
      findCancelled = true;
      return;
    case "dispose": {
      findCancelled = true;
      engine?.dispose();
      engine = null;
      for (const pending of pendingReads.values()) pending.reject(new Error("disposed"));
      pendingReads.clear();
      return;
    }
  }
};
