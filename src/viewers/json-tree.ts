/**
 * Pure JSON tree model for JsonViewer: tolerant parsing (JSONC, JSON Lines), a flat preorder row
 * index for filtering / keyboard navigation / virtual rows, and value reconstruction for copy.
 * No React, no DOM, no shell code.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonKind = "object" | "array" | "string" | "number" | "boolean" | "null";

export interface JsonRow {
  /** jq-style path, e.g. `$`, `$.items[3].id`, `$["a b"]`. */
  path: string;
  /** Object key; null for the root and for array items. */
  key: string | null;
  /** Array index; -1 outside arrays. */
  index: number;
  depth: number;
  kind: JsonKind;
  /** Row index of the parent; -1 for the root. Rows are in preorder, so a subtree is contiguous. */
  parent: number;
  childCount: number;
  /** Display text for a primitive (JSON-quoted for strings); "" for containers. */
  text: string;
  /** Primitive value; null for containers. Out-of-double-range numbers arrive as Infinity. */
  value: string | number | boolean | null;
  /**
   * Source lexeme for a number a double cannot reprint (1e400 -> Infinity, 20-digit integers that
   * round); null otherwise. Copy value and Raw pretty emit it, so the output stays valid JSON.
   */
  source: string | null;
  /**
   * True when MAX_ROWS cut this container's children out of the row index: the row count says
   * `childCount` but the rows behind it are missing, so rebuilding the value would invent a
   * partial document. Copy and pretty-print refuse instead of lying.
   */
  truncated: boolean;
}

export interface JsonParseError {
  message: string;
  line: number;
  column: number;
  /** The offending line, for the caret excerpt; empty when there is no line to show. */
  excerpt: string[];
}

export type JsonParse =
  | { ok: true; value: JsonValue; note: string | null }
  | { ok: false; error: JsonParseError };

export interface FlatJson {
  rows: JsonRow[];
  /** True when MAX_ROWS cut the document short. */
  truncated: boolean;
}

/**
 * Rows kept per document. A 64 MB file can hold many millions of nodes; the cap keeps the worker
 * message, the filter scan and the expanded set bounded. ponytail: flat cap, page the index if a
 * real user needs to scroll a 100 MB document to the end.
 */
export const MAX_ROWS = 200_000;

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * A parsed number whose source lexeme must survive (1e400, 12345678901234567890). A primitive
 * cannot carry it, so the reviver boxes it and flattenJson moves the lexeme onto the row.
 */
const SOURCE = Symbol("jsonSource");

function sourceOf(value: unknown): string | null {
  if (value === null || typeof value !== "object" || !(SOURCE in value)) return null;
  return (value as { [SOURCE]: string })[SOURCE];
}

export function childPath(parent: string, key: string | null, index: number): string {
  if (key === null) return `${parent}[${index}]`;
  return IDENT.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

/** Parse strict JSON first, then JSONC (comments, trailing commas), then JSON Lines. */
export function parseJsonText(input: string): JsonParse {
  const text = input.replace(/^\uFEFF/, "");
  if (text.trim() === "") {
    return { ok: false, error: { message: "The file is empty", line: 1, column: 1, excerpt: [] } };
  }
  try {
    return { ok: true, value: parseJson(text), note: null };
  } catch (err) {
    const strict = errorAt(err as Error, text);
    const stripped = stripJsonc(text);
    if (stripped !== text) {
      try {
        return {
          ok: true,
          value: parseJson(stripped),
          note: "Parsed as JSONC: comments and trailing commas ignored",
        };
      } catch {
        /* not JSONC either: fall through to JSON Lines and then the strict error */
      }
    }
    const lines = jsonLines(text);
    if (lines) return { ok: true, value: lines, note: `JSON Lines · ${lines.length} record${lines.length === 1 ? "" : "s"}` };
    return { ok: false, error: strict };
  }
}

function kindOf(value: JsonValue): JsonKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (sourceOf(value) !== null) return "number";
  return typeof value as "string" | "number" | "boolean" | "object";
}

/**
 * Parse with a reviver that keeps the source lexeme of numbers a double cannot reprint. Context is
 * absent before the reviver gained it, so the check falls back to the parsed value.
 */
function parseJson(text: string): JsonValue {
  // ponytail: a reviver walks the parsed result recursively, so a 10,000-level document overflows
  // the stack where the plain builtin (iterative in V8) succeeds. Retry raw: that document still
  // opens, its extreme numbers just reprint as the double. Chunked scanning if that ever bites.
  try {
    return JSON.parse(text, keepNumberSource) as JsonValue;
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return JSON.parse(text) as JsonValue;
  }
}

function keepNumberSource(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== "number" || typeof context?.source !== "string") return value;
  const lossy = !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
  return lossy ? { [SOURCE]: context.source } : value;
}

interface Pending {
  value: JsonValue;
  path: string;
  key: string | null;
  index: number;
  depth: number;
  parent: number;
}

/** Flatten to preorder rows iteratively: a 10,000-level document must not blow the stack. */
export function flattenJson(value: JsonValue, opts: { maxRows?: number } = {}): FlatJson {
  const maxRows = opts.maxRows ?? MAX_ROWS;
  const rows: JsonRow[] = [];
  const pending: Pending[] = [{ value, path: "$", key: null, index: -1, depth: 0, parent: -1 }];
  let truncated = false;
  while (pending.length > 0) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    const item = pending.pop()!;
    const kind = kindOf(item.value);
    const source = sourceOf(item.value);
    const container = kind === "object" || kind === "array";
    const rowIndex = rows.length;
    rows.push({
      path: item.path,
      key: item.key,
      index: item.index,
      depth: item.depth,
      kind,
      parent: item.parent,
      childCount: 0,
      text: container ? "" : (source ?? JSON.stringify(item.value)),
      value: container ? null : source !== null ? Number(source) : (item.value as string | number | boolean | null),
      source,
      truncated: false,
    });
    if (kind === "array") {
      const items = item.value as JsonValue[];
      rows[rowIndex]!.childCount = items.length;
      for (let i = items.length - 1; i >= 0; i--) {
        pending.push({
          value: items[i]!,
          path: childPath(item.path, null, i),
          key: null,
          index: i,
          depth: item.depth + 1,
          parent: rowIndex,
        });
      }
    } else if (kind === "object") {
      const entries = Object.entries(item.value as { [key: string]: JsonValue });
      rows[rowIndex]!.childCount = entries.length;
      for (let i = entries.length - 1; i >= 0; i--) {
        const [key, child] = entries[i]!;
        pending.push({
          value: child,
          path: childPath(item.path, key, -1),
          key,
          index: -1,
          depth: item.depth + 1,
          parent: rowIndex,
        });
      }
    }
  }
  // Anything still pending was never indexed, so every row on its ancestor chain has children
  // missing from the index. Walk up from each pending parent and stop at the first marked row.
  if (truncated) {
    for (const item of pending) {
      for (let i = item.parent; i >= 0 && !rows[i]!.truncated; i = rows[i]!.parent) rows[i]!.truncated = true;
    }
  }
  return { rows, truncated };
}

/** Paths of containers shallower than `level`; `Collapse all` is level 0, `Expand all` is Infinity. */
export function expandToDepth(rows: readonly JsonRow[], level: number): Set<string> {
  const out = new Set<string>();
  for (const row of rows) if (row.childCount > 0 && row.depth < level) out.add(row.path);
  return out;
}

export function expandAll(rows: readonly JsonRow[]): Set<string> {
  return expandToDepth(rows, Number.POSITIVE_INFINITY);
}

/**
 * Row indices visible for an expansion set, or — when `matches` is given — the matching rows
 * plus their ancestors (a filtered tree keeps the path to every hit).
 */
export function visibleRowIndices(
  rows: readonly JsonRow[],
  expanded: ReadonlySet<string>,
  matches?: readonly number[] | null,
): number[] {
  const visible = new Array<boolean>(rows.length).fill(false);
  if (matches) {
    for (const match of matches) {
      let i = match;
      while (i >= 0 && i < rows.length && !visible[i]) {
        visible[i] = true;
        i = rows[i]!.parent;
      }
    }
  } else if (rows.length > 0) {
    visible[0] = true;
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i]!;
      const parent = rows[row.parent];
      visible[i] = parent !== undefined && visible[row.parent] === true && expanded.has(parent.path);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < rows.length; i++) if (visible[i]) out.push(i);
  return out;
}

/** Rows whose key or primitive value contains `query`. Container rows match on their key only. */
export function matchRowIndices(
  rows: readonly JsonRow[],
  query: string,
  opts: { caseSensitive?: boolean } = {},
): number[] {
  const lower = !opts.caseSensitive;
  const needle = lower ? query.toLowerCase() : query;
  if (needle === "") return [];
  const out: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const key = row.key;
    if (key !== null && (lower ? key.toLowerCase() : key).includes(needle)) {
      out.push(i);
      continue;
    }
    if (row.kind === "object" || row.kind === "array") continue;
    const text = row.kind === "string" ? String(row.value) : row.text;
    if ((lower ? text.toLowerCase() : text).includes(needle)) out.push(i);
  }
  return out;
}

/** Rebuild a subtree from preorder rows, iteratively, so copy and pretty-print work for JSONC too. */
export function rowsValue(rows: readonly JsonRow[], index: number): JsonValue {
  const root = rows[index];
  if (!root) return null;
  if (root.kind !== "object" && root.kind !== "array") return scalarValue(root);
  let end = index + 1;
  while (end < rows.length && rows[end]!.depth > root.depth) end++;
  const built = new Array<JsonValue>(end - index);
  for (let i = index; i < end; i++) {
    const row = rows[i]!;
    // A null-prototype object keeps an own "__proto__" key; `{}` would send it to the setter and
    // lose it, which made {__proto__: 1} copy as {}.
    const node: JsonValue =
      row.kind === "object" ? (Object.create(null) as JsonValue) : row.kind === "array" ? [] : scalarValue(row);
    built[i - index] = node;
    if (i === index) continue;
    const parent = built[row.parent - index];
    if (Array.isArray(parent)) parent.push(node);
    else if (parent !== null && typeof parent === "object") (parent as { [key: string]: JsonValue })[row.key ?? ""] = node;
  }
  return built[0] ?? null;
}

/** A primitive row's value, re-boxed when its source lexeme must survive pretty-printing. */
function scalarValue(row: JsonRow): JsonValue {
  return row.source === null ? row.value : ({ [SOURCE]: row.source } as unknown as JsonValue);
}

/** Text for `Copy value`: a string copies raw, a container copies pretty-printed JSON. */
export function copyText(rows: readonly JsonRow[], index: number): string | null {
  const row = rows[index];
  if (!row) return null;
  if (row.kind === "string") return String(row.value);
  if (row.kind === "object" || row.kind === "array") {
    if (row.truncated) return null;
    return prettyJson(rowsValue(rows, index));
  }
  return row.text;
}

/**
 * Indent stops growing past this depth. A 10,000-level document would otherwise indent past
 * 20,000 columns, i.e. ~100 MB of spaces for one file.
 */
const MAX_INDENT = 32;

function childrenOf(value: JsonValue): [string | null, JsonValue][] | null {
  if (sourceOf(value) !== null) return null;
  if (Array.isArray(value)) return value.map((child) => [null, child]);
  if (value !== null && typeof value === "object") return Object.entries(value);
  return null;
}

function scalarText(value: JsonValue): string {
  const source = sourceOf(value);
  if (source !== null) return source;
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

/**
 * `JSON.stringify(value, null, 2)` with an explicit stack: the recursive builtin throws RangeError
 * on a deeply nested document, which is exactly the file a pretty view is most useful for.
 */
export function prettyJson(value: JsonValue, indent = "  "): string {
  const out: string[] = [];
  const steps: (string | { value: JsonValue; depth: number })[] = [{ value, depth: 0 }];
  while (steps.length > 0) {
    const step = steps.pop()!;
    if (typeof step === "string") {
      out.push(step);
      continue;
    }
    const entries = childrenOf(step.value);
    if (entries === null) {
      out.push(scalarText(step.value));
      continue;
    }
    const isArray = Array.isArray(step.value);
    if (entries.length === 0) {
      out.push(isArray ? "[]" : "{}");
      continue;
    }
    const inner = indent.repeat(Math.min(step.depth + 1, MAX_INDENT));
    const outer = indent.repeat(Math.min(step.depth, MAX_INDENT));
    out.push(isArray ? "[" : "{");
    steps.push(`\n${outer}${isArray ? "]" : "}"}`);
    // Pushed back to front so the stack pops them in document order.
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, child] = entries[i]!;
      steps.push({ value: child, depth: step.depth + 1 });
      steps.push(`${i === 0 ? "\n" : ",\n"}${inner}${key === null ? "" : `${JSON.stringify(key)}: `}`);
    }
  }
  return out.join("");
}

/** Replace comments and trailing commas with spaces, keeping line breaks so error positions stay true. */
function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        out += text[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < text.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return dropTrailingCommas(out);
}

function dropTrailingCommas(text: string): string {
  const chars = text.split("");
  let inString = false;
  let escaped = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch !== ",") continue;
    let j = i + 1;
    while (j < chars.length && /\s/.test(chars[j]!)) j++;
    if (chars[j] === "}" || chars[j] === "]") chars[i] = " ";
  }
  return chars.join("");
}

function jsonLines(text: string): JsonValue[] | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const out: JsonValue[] = [];
  for (const line of lines) {
    try {
      out.push(parseJson(line));
      continue;
    } catch {
      /* a JSONC record is still a line */
    }
    try {
      out.push(parseJson(stripJsonc(line)));
    } catch {
      return null;
    }
  }
  return out;
}

function errorAt(err: Error, text: string): JsonParseError {
  const raw = err.message || "Invalid JSON";
  let line = 1;
  let column = 1;
  const both = /line (\d+) column (\d+)/i.exec(raw);
  const position = /position (\d+)/i.exec(raw);
  const at = position
    ? Math.max(0, Math.min(Number(position[1]), text.length))
    : /unexpected end/i.test(raw)
      ? text.length
      : -1;
  if (both) {
    line = Number(both[1]);
    column = Number(both[2]);
  } else if (at >= 0) {
    const before = text.slice(0, at);
    line = before.split("\n").length;
    column = at - before.lastIndexOf("\n");
  }
  const lines = text.split("\n");
  const excerpt = lines[line - 1] === undefined ? [] : [lines[line - 1]!];
  const message = raw.replace(/\s+(?:in JSON )?at position \d+.*$/i, "").replace(/\s+in JSON$/i, "");
  return { message, line, column, excerpt };
}
