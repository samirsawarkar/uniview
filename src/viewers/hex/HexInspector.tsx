import { inspectBytes } from "../../core/hex";

/** Decodes the bytes at the caret as numbers, floats, a character and timestamps (HxD's data inspector). */
export function HexInspector({ offset, bytes }: { offset: number | null; bytes: Uint8Array }) {
  const rows = inspectBytes(bytes);
  const groups = [...new Set(rows.map((row) => row.group))];
  return (
    <aside className="hex-inspector" data-testid="hex-inspector" aria-label="Byte inspector panel">
      <div className="hex-inspector-head">
        <span>{offset === null ? "Click a byte to inspect it" : `Offset 0x${offset.toString(16)} (${offset})`}</span>
        <span className="muted small">{bytes.length} bytes</span>
      </div>
      {groups.map((group) => (
        <section key={group}>
          <h3>{group}</h3>
          <dl>
            {rows
              .filter((row) => row.group === group)
              .map((row) => (
                <div className="hex-inspect-row" key={row.label}>
                  <dt>{row.label}</dt>
                  <dd>{row.value}</dd>
                </div>
              ))}
          </dl>
        </section>
      ))}
    </aside>
  );
}
