import { flattenJson, parseJsonText, type JsonParseError, type JsonRow } from "./json-tree";

export interface JsonWorkerRequest {
  id: number;
  text: string;
}

export type JsonWorkerResponse =
  | { id: number; ok: true; rows: JsonRow[]; truncated: boolean; note: string | null }
  | { id: number; ok: false; error: JsonParseError };

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<JsonWorkerRequest>) => void) | null;
  postMessage: (message: JsonWorkerResponse) => void;
};

ctx.onmessage = (e: MessageEvent<JsonWorkerRequest>) => {
  const { id, text } = e.data;
  const parse = parseJsonText(text);
  if (!parse.ok) {
    ctx.postMessage({ id, ok: false, error: parse.error });
    return;
  }
  const flat = flattenJson(parse.value);
  // The parsed value stays here: sending it back would clone a second copy of the whole document.
  ctx.postMessage({ id, ok: true, rows: flat.rows, truncated: flat.truncated, note: parse.note });
};
