import { useEffect, useMemo, useRef, useState } from "react";
import { CorruptFileError, ViewerError } from "../core/errors";
import { SAMPLE_PRESETS, extractFace, parseFontInfo, sampleFor, type CoveredBlock, type FontInfo } from "../core/font-info";
import { loadFont } from "./loaders";
import { Loading, Spacer, Toolbar, readAllChecked, useLoad, useReady } from "./common";
import type { ViewerProps } from "./types";
import "./font.css";

const STORE_KEY = "uniview.font.v1";
const MIN_SIZE = 8;
const MAX_SIZE = 200;
const DEFAULT_SIZE = 48;
const MAX_SAMPLE = 200;
const ROW_H = 68;
const CELL_W = 56;
const FALLBACK_BOX = { width: 900, height: 600 };

type Tab = "sample" | "characters" | "details";
type Align = "left" | "center" | "right";
type Backdrop = "light" | "dark" | "checker";

interface Prefs {
  text: string;
  size: number;
  lineHeight: number;
  align: Align;
  background: Backdrop;
}

const DEFAULT_PREFS: Prefs = { text: "", size: DEFAULT_SIZE, lineHeight: 1.3, align: "left", background: "light" };

const isAlign = (value: unknown): value is Align => value === "left" || value === "center" || value === "right";
const isBackdrop = (value: unknown): value is Backdrop => value === "light" || value === "dark" || value === "checker";

/** Preferences are a nicety: anything unreadable falls back to the defaults instead of breaking the tab. */
export function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const data = JSON.parse(raw) as Partial<Prefs> | null;
    if (!data || typeof data !== "object") return { ...DEFAULT_PREFS };
    return {
      text: typeof data.text === "string" ? data.text.slice(0, MAX_SAMPLE) : "",
      size: typeof data.size === "number" && data.size >= MIN_SIZE && data.size <= MAX_SIZE ? Math.round(data.size) : DEFAULT_SIZE,
      lineHeight: typeof data.lineHeight === "number" && data.lineHeight >= 0.8 && data.lineHeight <= 3 ? data.lineHeight : DEFAULT_PREFS.lineHeight,
      align: isAlign(data.align) ? data.align : DEFAULT_PREFS.align,
      background: isBackdrop(data.background) ? data.background : DEFAULT_PREFS.background,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(prefs: Prefs): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...prefs, text: prefs.text.slice(0, MAX_SAMPLE) }));
  } catch {
    // Storage may be full or blocked; remembering the sample text is not worth an error.
  }
}

const hexOf = (codepoint: number) => codepoint.toString(16).toUpperCase().padStart(4, "0");
const charOf = (codepoint: number) => String.fromCodePoint(codepoint);

function blockNameAt(blocks: CoveredBlock[], codepoint: number): string {
  for (const block of blocks) if (codepoint >= block.start && codepoint <= block.end) return block.name;
  return "";
}

interface Metrics {
  unitsPerEm: number;
  capHeight: number;
  xHeight: number;
}

interface CharMapProps {
  codepoints: number[];
  blocks: CoveredBlock[];
  family: string;
  metrics: Metrics;
  active: boolean;
  onCopied?: (codepoint: number) => void;
}

const ZOOM_SIZE = 180;

function CharMap({ codepoints, blocks, family, metrics, active, onCopied }: CharMapProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState(FALLBACK_BOX);
  const [scrollTop, setScrollTop] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const [copied, setCopied] = useState<number | null>(null);

  useEffect(() => {
    const element = boxRef.current;
    if (!element) return;
    const measure = () => {
      setBox({ width: element.clientWidth || FALLBACK_BOX.width, height: element.clientHeight || FALLBACK_BOX.height });
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (zoom === null || !active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setZoom(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoom, active]);

  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 1400);
    return () => clearTimeout(timer);
  }, [copied]);

  const cols = Math.max(6, Math.floor((box.width - 32) / CELL_W));
  const rows = Math.ceil(codepoints.length / cols);
  const firstRow = Math.max(0, Math.floor(scrollTop / ROW_H) - 2);
  const lastRow = Math.min(rows, Math.ceil((scrollTop + box.height) / ROW_H) + 2);
  const visible = codepoints.slice(firstRow * cols, lastRow * cols);

  const copy = (codepoint: number) => {
    onCopied?.(codepoint);
    setCopied(codepoint);
    const clipboard = navigator.clipboard;
    if (!clipboard) return;
    clipboard.writeText(charOf(codepoint)).catch(() => {});
  };

  if (!codepoints.length) return <p className="fv-empty">This font has no character map, so there is nothing to browse.</p>;

  return (
    <>
      <div className="fv-map" ref={boxRef} role="grid" aria-label="Character map" onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}>
        <div
          className="fv-map-inner"
          style={{ paddingTop: firstRow * ROW_H, paddingBottom: Math.max(0, rows - lastRow) * ROW_H, gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
        >
          {visible.map((codepoint) => {
            const block = blockNameAt(blocks, codepoint);
            return (
              <button
                key={codepoint}
                type="button"
                className={copied === codepoint ? "fv-cell fv-cell-copied" : "fv-cell"}
                data-cp={codepoint}
                title={block ? `U+${hexOf(codepoint)} ${block}` : `U+${hexOf(codepoint)}`}
                onClick={() => copy(codepoint)}
                onDoubleClick={() => setZoom(codepoint)}
              >
                <span className="fv-glyph" style={{ fontFamily: `"${family}", sans-serif` }}>
                  {charOf(codepoint)}
                </span>
                <span className="fv-cp">{hexOf(codepoint)}</span>
              </button>
            );
          })}
        </div>
      </div>
      <p className="fv-hint" role="status">
        {copied === null ? "Click a character to copy it · double-click to enlarge" : `Copied U+${hexOf(copied)}`}
      </p>
      {zoom !== null && (
        <div className="fv-zoom" role="dialog" aria-modal="true" aria-label={`U+${hexOf(zoom)}`} data-escape-layer onClick={() => setZoom(null)}>
          <div className="fv-zoom-card" onClick={(event) => event.stopPropagation()}>
            <div
              className="fv-zoom-stage"
              style={{
                height: Math.round(ZOOM_SIZE * 1.35),
                // Leave room for descenders below the baseline, the way a type specimen does.
                ["--fv-baseline" as string]: `${Math.round(ZOOM_SIZE * 0.2)}px`,
              }}
            >
              <span className="fv-zoom-glyph" style={{ fontFamily: `"${family}", sans-serif`, fontSize: ZOOM_SIZE }}>
                {charOf(zoom)}
              </span>
              <span className="fv-guide fv-guide-base" data-label="baseline" />
              {metrics.capHeight > 0 && (
                <span
                  className="fv-guide"
                  data-label="cap"
                  style={{ bottom: `calc(var(--fv-baseline) + ${((metrics.capHeight / (metrics.unitsPerEm || 1000)) * ZOOM_SIZE).toFixed(1)}px)` }}
                />
              )}
              {metrics.xHeight > 0 && (
                <span
                  className="fv-guide fv-guide-x"
                  data-label="x-height"
                  style={{ bottom: `calc(var(--fv-baseline) + ${((metrics.xHeight / (metrics.unitsPerEm || 1000)) * ZOOM_SIZE).toFixed(1)}px)` }}
                />
              )}
            </div>
            <div className="fv-zoom-meta">
              <strong>U+{hexOf(zoom)}</strong>
              {blockNameAt(blocks, zoom) ? <span className="muted">{blockNameAt(blocks, zoom)}</span> : null}
              <button type="button" className="fv-btn" onClick={() => setZoom(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

interface FacePickerProps {
  count: number;
  value: number;
  onChange: (index: number) => void;
}

/** Lets a collection's reader reach every face, including while one of them is broken. */
function FacePicker({ count, value, onChange }: FacePickerProps) {
  if (count < 2) return null;
  return (
    <label className="fv-field">
      <span className="fv-label">Face</span>
      <select className="fv-input" aria-label="Face" value={value} onChange={(event) => onChange(Number(event.target.value))}>
        {Array.from({ length: count }, (_, index) => (
          <option key={index} value={index}>
            Face {index + 1}
          </option>
        ))}
      </select>
    </label>
  );
}

interface DetailsProps {
  info: FontInfo;
  faceIndex: number;
  size?: number;
}

function Details({ info, faceIndex, size }: DetailsProps) {
  const rows: [string, string][] = [
    ["Family", info.names.family || "—"],
    ["Style", info.names.subfamily || "—"],
    ["Full name", info.names.fullName || "—"],
    ["PostScript name", info.names.postScriptName || "—"],
    ["Version", info.names.version || "—"],
    ["Format", info.format],
    ["Faces in file", String(info.faceCount)],
    ...(info.faceCount > 1 ? ([["Showing face", `${faceIndex + 1}`]] as [string, string][]) : []),
    ["Glyphs", info.glyphCount ? String(info.glyphCount) : "—"],
    ["Units per em", info.unitsPerEm ? String(info.unitsPerEm) : "—"],
    ["Weight class", info.weightClass ? String(info.weightClass) : "—"],
    ["Width class", info.widthClass ? String(info.widthClass) : "—"],
    ["Cap height", info.capHeight ? String(info.capHeight) : "—"],
    ["x-height", info.xHeight ? String(info.xHeight) : "—"],
    ["Characters", info.codepoints.length ? `${info.codepoints.length} mapped` : "—"],
    ["OpenType features", info.features.length ? info.features.join(", ") : "—"],
    ["Variable", info.isVariable ? `yes — ${info.axes.map((axis) => axis.tag).join(", ")}` : "no"],
    ["Embedding", info.embedding],
    ...(size ? ([["File size", `${Math.round(size / 1024)} KB`]] as [string, string][]) : []),
    ...(info.names.designer ? ([["Designer", info.names.designer]] as [string, string][]) : []),
    ...(info.names.manufacturer ? ([["Manufacturer", info.names.manufacturer]] as [string, string][]) : []),
    ...(info.names.trademark ? ([["Trademark", info.names.trademark]] as [string, string][]) : []),
  ];

  return (
    <div className="scroll fv-details">
      <dl className="fv-dl">
        {rows.map(([label, value]) => (
          <div key={label} className="fv-dl-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {info.names.licence && (
        <section className="fv-note">
          <h3>Licence</h3>
          <p>{info.names.licence}</p>
          {info.names.licenceUrl && <p className="muted small">{info.names.licenceUrl}</p>}
        </section>
      )}
      {info.names.copyright && (
        <section className="fv-note">
          <h3>Copyright</h3>
          <p>{info.names.copyright}</p>
        </section>
      )}
    </div>
  );
}

export default function FontViewer({ source, onReady, active = true }: ViewerProps) {
  const [faceIndex, setFaceIndex] = useState(0);
  const initialPrefs = useRef(loadPrefs()).current;
  const [text, setText] = useState(initialPrefs.text);
  const [size, setSize] = useState(initialPrefs.size);
  const [lineHeight, setLineHeight] = useState(initialPrefs.lineHeight);
  const [align, setAlign] = useState<Align>(initialPrefs.align);
  const [background, setBackground] = useState<Backdrop>(initialPrefs.background);
  const [tab, setTab] = useState<Tab>("sample");
  const [variations, setVariations] = useState<Record<string, number>>({});
  const [features, setFeatures] = useState<string[]>([]);

  const loaded = useLoad(async (signal) => {
    const name = `uv-font-${source.id}`;
    const bytes = new Uint8Array(await readAllChecked(source, signal, 64 * 1024 * 1024));
    const info = await parseFontInfo(bytes, faceIndex);
    const faceBytes = extractFace(bytes, faceIndex);
    const buffer = faceBytes.buffer.slice(faceBytes.byteOffset, faceBytes.byteOffset + faceBytes.byteLength) as ArrayBuffer;
    try {
      const face = await loadFont(async () => buffer, (buf) => new FontFace(name, buf), document.fonts, signal);
      return { name, info, face, failure: "" };
    } catch (err) {
      if (signal.aborted || err instanceof ViewerError) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      return { name, info, face: null, failure: reason || "This font could not be drawn." };
    }
  }, [source, faceIndex]);

  useEffect(() => () => void (loaded?.face && document.fonts.delete(loaded.face)), [loaded]);
  useEffect(() => {
    savePrefs({ text, size, lineHeight, align, background });
  }, [text, size, lineHeight, align, background]);
  useReady(!!loaded, onReady);

  const sample = useMemo(() => (loaded ? sampleFor(loaded.info) : { text: "", rtl: false, script: "", latinMissing: false }), [loaded]);
  if (!loaded) return <Loading label="Reading font…" />;

  const { info, name, face, failure } = loaded;
  const sampleText = text || sample.text;
  const variationCss = info.axes.map((axis) => `"${axis.tag}" ${variations[axis.tag] ?? axis.default}`).join(", ");
  const featureCss = features.map((tag) => `"${tag}" 1`).join(", ");
  const glyphStyle = {
    fontFamily: `"${name}", sans-serif`,
    ...(variationCss ? { fontVariationSettings: variationCss } : {}),
    ...(featureCss ? { fontFeatureSettings: featureCss } : {}),
  };

  const toggleFeature = (tag: string) => {
    setFeatures((on) => (on.includes(tag) ? on.filter((item) => item !== tag) : [...on, tag]));
  };

  return (
    <div className="viewer">
      <Toolbar>
        <div className="fv-tabs" role="tablist" aria-label="Font views">
          {(["sample", "characters", "details"] as Tab[]).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={tab === id ? "fv-tab fv-tab-on" : "fv-tab"}
              onClick={() => setTab(id)}
            >
              {id[0]!.toUpperCase() + id.slice(1)}
            </button>
          ))}
        </div>
        <Spacer />
        {info.isVariable && <span className="fv-badge">Variable</span>}
        <span className="muted small">
          {info.format}
          {info.faceCount > 1 ? ` · ${info.faceCount} faces` : ""}
        </span>
      </Toolbar>

      {failure ? (
        <div className="fv-body">
          <p className="fv-banner" role="alert">
            This font could not be drawn: {failure}. Its details are still readable.
          </p>
          <div style={{ maxWidth: 240 }}>
            <FacePicker count={info.faceCount} value={faceIndex} onChange={setFaceIndex} />
          </div>
          <Details info={info} faceIndex={faceIndex} size={source.size} />
        </div>
      ) : tab === "details" ? (
        <Details info={info} faceIndex={faceIndex} size={source.size} />
      ) : tab === "characters" ? (
        <div className="fv-body">
          <CharMap
            codepoints={info.codepoints}
            blocks={info.blocks}
            family={name}
            active={active}
            metrics={{ unitsPerEm: info.unitsPerEm, capHeight: info.capHeight, xHeight: info.xHeight }}
          />
        </div>
      ) : (
        <div className="fv-split">
          <div className="scroll fv-rail">
            {info.note && <p className="fv-banner">{info.note}</p>}
            {info.truncated && <p className="fv-banner">The file ends early, so some details may be missing.</p>}
            {sample.latinMissing && <p className="fv-banner">This font has no Latin letters, so the sample uses its own script.</p>}

            <label className="fv-field">
              <span className="fv-label">Sample</span>
              <textarea
                className="fv-text"
                rows={3}
                aria-label="Sample text"
                maxLength={MAX_SAMPLE}
                value={text}
                placeholder={sample.text}
                onChange={(event) => setText(event.target.value)}
              />
            </label>

            <div className="fv-chips">
              {SAMPLE_PRESETS.map((preset) => (
                <button key={preset.label} type="button" className="fv-chip" onClick={() => setText(preset.text)}>
                  {preset.label}
                </button>
              ))}
            </div>

            <label className="fv-field">
              <span className="fv-label">
                Size <span className="muted">{size} px</span>
              </span>
              <input
                type="range"
                aria-label="Font size"
                min={MIN_SIZE}
                max={MAX_SIZE}
                step={1}
                value={size}
                onChange={(event) => setSize(Number(event.target.value))}
              />
            </label>

            <label className="fv-field">
              <span className="fv-label">
                Line height <span className="muted">{lineHeight.toFixed(2)}</span>
              </span>
              <input type="range" aria-label="Line height" min={1} max={2.4} step={0.05} value={lineHeight} onChange={(event) => setLineHeight(Number(event.target.value))} />
            </label>

            <div className="fv-field">
              <span className="fv-label">Alignment</span>
              <div className="fv-seg">
                {(["left", "center", "right"] as Align[]).map((value) => (
                  <button key={value} type="button" aria-pressed={align === value} className={align === value ? "fv-seg-on" : ""} onClick={() => setAlign(value)}>
                    {value[0]!.toUpperCase() + value.slice(1)}
                  </button>
                ))}
              </div>
            </div>

            <div className="fv-field">
              <span className="fv-label">Background</span>
              <div className="fv-seg">
                {(["light", "dark", "checker"] as Backdrop[]).map((value) => (
                  <button key={value} type="button" aria-pressed={background === value} className={background === value ? "fv-seg-on" : ""} onClick={() => setBackground(value)}>
                    {value[0]!.toUpperCase() + value.slice(1)}
                  </button>
                ))}
              </div>
            </div>

            {info.faceCount > 1 && (
              <div style={{ maxWidth: 240 }}>
                <FacePicker count={info.faceCount} value={faceIndex} onChange={setFaceIndex} />
              </div>
            )}

            {info.isVariable && (
              <div className="fv-field">
                <span className="fv-label">Variations</span>
                {info.instances.length > 0 && (
                  <select
                    className="fv-input"
                    aria-label="Named instance"
                    value={info.instances.findIndex((instance) => info.axes.every((axis) => (variations[axis.tag] ?? axis.default) === instance.coordinates[axis.tag]))}
                    onChange={(event) => {
                      const instance = info.instances[Number(event.target.value)];
                      if (instance) setVariations({ ...instance.coordinates });
                    }}
                  >
                    <option value={-1}>Custom</option>
                    {info.instances.map((instance, index) => (
                      <option key={`${instance.name}-${index}`} value={index}>
                        {instance.name}
                      </option>
                    ))}
                  </select>
                )}
                {info.axes.map((axis) => (
                  <label key={axis.tag} className="fv-axis">
                    <span className="fv-label">
                      {axis.name} <span className="muted">{variations[axis.tag] ?? axis.default}</span>
                    </span>
                    <input
                      type="range"
                      aria-label={axis.name}
                      min={axis.min}
                      max={axis.max}
                      step={axis.max - axis.min > 50 ? 1 : 0.1}
                      value={variations[axis.tag] ?? axis.default}
                      onChange={(event) => setVariations((current) => ({ ...current, [axis.tag]: Number(event.target.value) }))}
                    />
                  </label>
                ))}
              </div>
            )}

            {info.features.length > 0 && (
              <div className="fv-field">
                <span className="fv-label">OpenType features</span>
                <div className="fv-chips">
                  {info.features.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      aria-pressed={features.includes(tag)}
                      className={features.includes(tag) ? "fv-chip fv-chip-on" : "fv-chip"}
                      onClick={() => toggleFeature(tag)}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="scroll fv-sheet-wrap">
            <div
              className={`fv-sheet fv-bg-${background}`}
              data-testid="font-sheet"
              dir={sample.rtl ? "rtl" : "ltr"}
              style={{ textAlign: align, lineHeight }}
            >
              <div className="fv-row">
                <span className="fv-size">{size}</span>
                <div className="fv-line" style={{ ...glyphStyle, fontSize: size }}>
                  {sampleText}
                </div>
              </div>
              <div className="fv-script muted small">
                {sample.script}
                {face ? "" : " · preview unavailable"}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
