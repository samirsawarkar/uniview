export interface ExifSummary {
  camera?: string;
  dateTaken?: string;
  gps?: string;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Minimal JPEG APP1 EXIF reader (Make, Model, DateTimeOriginal, GPS as text). */
export function parseExif(buf: ArrayBuffer): ExifSummary {
  const view = new DataView(buf);
  if (view.byteLength < 12 || view.getUint16(0) !== 0xffd8) return {};
  let offset = 2;
  while (offset + 4 < view.byteLength) {
    const marker = view.getUint16(offset);
    offset += 2;
    if (marker === 0xffe1) {
      const len = view.getUint16(offset);
      if (offset + 8 < view.byteLength && view.getUint32(offset + 2) === 0x45786966) {
        return readTiffExif(view, offset + 8, Math.min(view.byteLength, offset + len));
      }
      offset += len;
    } else if ((marker & 0xff00) !== 0xff00) {
      break;
    } else {
      offset += view.getUint16(offset);
    }
  }
  return {};
}

function readTiffExif(view: DataView, tiffStart: number, limit: number): ExifSummary {
  if (tiffStart + 8 > limit) return {};
  const le = view.getUint16(tiffStart) === 0x4949;
  const u16 = (o: number) => (o + 2 <= limit ? view.getUint16(o, le) : 0);
  const u32 = (o: number) => (o + 4 <= limit ? view.getUint32(o, le) : 0);
  const readStr = (o: number, count: number) => {
    let s = "";
    for (let i = 0; i < count && o + i < limit; i++) {
      const c = view.getUint8(o + i);
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s.trim();
  };

  const ifd0 = tiffStart + u32(tiffStart + 4);
  const entries = u16(ifd0);
  let make = "";
  let model = "";
  let dateTaken = "";
  let exifIfd = 0;
  let gpsIfd = 0;

  for (let i = 0; i < entries; i++) {
    const e = ifd0 + 2 + i * 12;
    if (e + 12 > limit) break;
    const tag = u16(e);
    const count = u32(e + 4);
    const valOff = count <= 4 ? e + 8 : tiffStart + u32(e + 8);
    if (tag === 0x010f) make = readStr(valOff, count);
    else if (tag === 0x0110) model = readStr(valOff, count);
    else if (tag === 0x0132 && !dateTaken) dateTaken = readStr(valOff, count);
    else if (tag === 0x8769) exifIfd = tiffStart + u32(e + 8);
    else if (tag === 0x8825) gpsIfd = tiffStart + u32(e + 8);
  }

  if (exifIfd > tiffStart && exifIfd + 2 <= limit) {
    const n = u16(exifIfd);
    for (let i = 0; i < n; i++) {
      const e = exifIfd + 2 + i * 12;
      if (e + 12 > limit) break;
      if (u16(e) === 0x9003) {
        const count = u32(e + 4);
        const valOff = count <= 4 ? e + 8 : tiffStart + u32(e + 8);
        dateTaken = readStr(valOff, count) || dateTaken;
      }
    }
  }

  let gps: string | undefined;
  if (gpsIfd > tiffStart && gpsIfd + 2 <= limit) {
    let latRef = "N";
    let lonRef = "E";
    let lat: number | null = null;
    let lon: number | null = null;
    const readDms = (o: number) => {
      if (o + 24 > limit) return null;
      const d = u32(o) / (u32(o + 4) || 1);
      const m = u32(o + 8) / (u32(o + 12) || 1);
      const s = u32(o + 16) / (u32(o + 20) || 1);
      return d + m / 60 + s / 3600;
    };
    const n = u16(gpsIfd);
    for (let i = 0; i < n; i++) {
      const e = gpsIfd + 2 + i * 12;
      if (e + 12 > limit) break;
      const tag = u16(e);
      if (tag === 1) latRef = readStr(e + 8, 2) || "N";
      else if (tag === 2) lat = readDms(tiffStart + u32(e + 8));
      else if (tag === 3) lonRef = readStr(e + 8, 2) || "E";
      else if (tag === 4) lon = readDms(tiffStart + u32(e + 8));
    }
    if (lat !== null && lon !== null) {
      gps = `${lat.toFixed(4)}° ${latRef}, ${lon.toFixed(4)}° ${lonRef}`;
    }
  }

  const camera = [make, model].filter(Boolean).join(" ") || undefined;
  return {
    camera,
    dateTaken: dateTaken || undefined,
    gps,
  };
}
