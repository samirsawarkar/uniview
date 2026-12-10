import type { FileSource } from "../../core/types";
import type { FindOptions } from "../find/text-search";
import {
  TextEngine,
  type FindHit,
  type IndexInfo,
  type IndexProgress,
  type LineText,
} from "./text-engine";
import type { WorkerRequest, WorkerResponse } from "./text-index.worker";

export interface SessionHandlers {
  onProgress(progress: IndexProgress): void;
  onReady(info: IndexInfo): void;
  onFindHits(hits: FindHit[]): void;
  onFindDone(count: number, truncated: boolean): void;
  onError(error: unknown): void;
}

/**
 * Drives the text engine: in a worker where one is available, otherwise in-process (jsdom and
 * WebViews without module workers). Ranges are read from the FileSource on the UI thread.
 */
export class TextSession {
  private worker: Worker | null = null;
  private engine: TextEngine | null = null;
  private nextLines = 0;
  private lineWaiter = new Map<number, { resolve: (lines: LineText[]) => void }>();
  private nextSegment = 0;
  private segmentWaiter = new Map<number, { resolve: (line: LineText | null) => void }>();
  private findId = 0;
  private disposed = false;

  constructor(
    private readonly source: FileSource,
    private readonly encoding: string | null,
    private readonly handlers: SessionHandlers,
  ) {
    if (typeof Worker !== "undefined") {
      try {
        this.worker = new Worker(new URL("./text-index.worker.ts", import.meta.url), { type: "module" });
      } catch {
        this.worker = null;
      }
    }
    if (this.worker) {
      this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => this.receive(e.data);
      this.worker.onerror = (e) =>
        this.handlers.onError(new Error(e.message || "The text index worker failed."));
    } else {
      this.engine = new TextEngine((start, end) => this.readInline(start, end), source.size, encoding ?? undefined);
    }
  }

  start(): void {
    if (this.worker) {
      this.post({ type: "start", size: this.source.size, ...(this.encoding ? { encoding: this.encoding } : {}) });
      return;
    }
    const engine = this.engine;
    if (!engine) return;
    void engine.index((progress) => !this.disposed && this.handlers.onProgress(progress)).then(
      (info) => !this.disposed && this.handlers.onReady(info),
      (error) => !this.disposed && this.handlers.onError(error),
    );
  }

  async getLines(from: number, count: number): Promise<LineText[]> {
    if (this.engine) return this.engine.getLines(from, count);
    if (!this.worker || this.disposed) return [];
    const id = ++this.nextLines;
    return new Promise((resolve) => {
      this.lineWaiter.set(id, { resolve });
      this.post({ type: "lines", id, from, count });
    });
  }

  async getLineSegment(line: number, offset: number): Promise<LineText | null> {
    if (this.engine) return this.engine.getLineSegment(line, offset);
    if (!this.worker || this.disposed) return null;
    const id = ++this.nextSegment;
    return new Promise((resolve) => {
      this.segmentWaiter.set(id, { resolve });
      this.post({ type: "segment", id, line, offset });
    });
  }

  find(query: string, opts: FindOptions): void {
    const id = ++this.findId;
    if (this.engine) {
      const engine = this.engine;
      void engine.find(
        query,
        opts,
        (hits) => {
          if (!this.disposed && this.findId === id) this.handlers.onFindHits(hits);
        },
        () => this.disposed || this.findId !== id,
      ).then(
        (result) => {
          if (!this.disposed && this.findId === id) this.handlers.onFindDone(result.count, result.truncated);
        },
        (error) => {
          if (!this.disposed && this.findId === id) this.handlers.onError(error);
        },
      );
      return;
    }
    if (this.worker && !this.disposed) this.post({ type: "find", id, query, opts });
  }

  cancelFind(): void {
    this.findId++;
    if (this.worker && !this.disposed) this.post({ type: "cancel-find" });
  }

  dispose(): void {
    this.disposed = true;
    this.findId++;
    this.worker?.terminate();
    this.worker = null;
    this.engine?.dispose();
    this.engine = null;
    for (const waiter of this.lineWaiter.values()) waiter.resolve([]);
    this.lineWaiter.clear();
    for (const waiter of this.segmentWaiter.values()) waiter.resolve(null);
    this.segmentWaiter.clear();
  }

  private async readInline(start: number, end: number): Promise<Uint8Array> {
    return new Uint8Array(await this.source.readRange(start, end));
  }

  private post(message: WorkerRequest): void {
    this.worker?.postMessage(message);
  }

  private receive(msg: WorkerResponse): void {
    if (this.disposed) return;
    switch (msg.type) {
      case "read": {
        void this.source.readRange(msg.start, msg.end).then(
          (buffer) => {
            if (!this.worker || this.disposed) return;
            this.worker.postMessage({ type: "read-result", id: msg.id, buffer }, [buffer]);
          },
          (error) => {
            if (!this.worker || this.disposed) return;
            this.worker.postMessage({
              type: "read-error",
              id: msg.id,
              message: error instanceof Error ? error.message : String(error),
            });
          },
        );
        return;
      }
      case "progress":
        this.handlers.onProgress(msg.progress);
        return;
      case "ready":
        this.handlers.onReady(msg.info);
        return;
      case "lines": {
        const waiter = this.lineWaiter.get(msg.id);
        if (!waiter) return;
        this.lineWaiter.delete(msg.id);
        waiter.resolve(msg.lines);
        return;
      }
      case "segment": {
        const waiter = this.segmentWaiter.get(msg.id);
        if (!waiter) return;
        this.segmentWaiter.delete(msg.id);
        waiter.resolve(msg.line);
        return;
      }
      case "hits":
        if (msg.findId === this.findId) this.handlers.onFindHits(msg.hits);
        return;
      case "find-done":
        if (msg.findId === this.findId) this.handlers.onFindDone(msg.count, msg.truncated);
        return;
      case "error":
        this.handlers.onError(new Error(msg.message));
        return;
    }
  }
}
