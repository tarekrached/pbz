// Pixel-map source evaluation + binary PIXELMAP (type 8) frame packing —
// pure, deterministic (no device I/O), so it's TDD'd directly with fixtures
// (see test/map.test.mjs), mirroring lib/pbp.mjs's buildBytecode/buildPBP.
// On v3 the min/max-normalization math comes out of the web UI
// (lib/compiler.mjs's makeNormalizeMap). v4's page has the same math under a
// minified name inside a bundle, so normalizeMap below is pbz's own copy of
// it, held equal to the v3-extracted one by test.
import vm from 'node:vm';

/**
 * Mirrors the web UI's updateMapper(): try JSON first (a raw coordinate
 * array, e.g. `[[0,0],[1,0],…]`); otherwise the text is a JS expression
 * assigned to `map` — a function(pixelCount) or an array literal — run
 * headless exactly like the web UI's map-eval Worker.
 */
export function evalMapSource(source, pixelCount) {
  try { return JSON.parse(source); } catch { /* not JSON — a JS expression */ }
  const ctx = vm.createContext({ pixelCount });
  return vm.runInContext(
    `(function(){ var map = ${source}\n; return typeof map === 'function' ? map(pixelCount) : map; })()`,
    ctx, { filename: 'pixelmap-source.js' });
}

/**
 * Binary PIXELMAP frame body (chunked over the wire by protocol.mjs's
 * sendBytecode(frame, 8), same [type][flag] framing as every other binary
 * send): Uint32LE[2, dimensions, byteLength] header + Uint16LE coordinates,
 * row-major (pixel 0's dims, then pixel 1's, …). Byte-for-byte what the web
 * UI's own sendMap() builds (PBZ-PLAN.md Appendix; the leading `2` is a
 * fixed format marker in Ben Hencke's own code, not something pbz chose).
 */
export function buildPixelMapFrame(pixelMap, dimensions) {
  const flatLen = pixelMap.length * dimensions;
  const data = Buffer.allocUnsafe(flatLen * 2);
  let o = 0;
  for (const p of pixelMap) for (let d = 0; d < dimensions; d++) data.writeUInt16LE(p[d] || 0, (o++) * 2);
  const header = Buffer.allocUnsafe(12);
  header.writeUInt32LE(2, 0);
  header.writeUInt32LE(dimensions, 4);
  header.writeUInt32LE(data.length, 8);
  return Buffer.concat([header, data]);
}

/**
 * raw coordinates -> {pixelMap, dimensions}, the math both firmwares' web UIs
 * ship: min/max per dimension, a dimension with no range sits at 0.5, fit 1
 * ("Contain") scales each dimension by its range over the largest range and
 * centres it, then 0..1 -> 0..65535. A bare number is a 1D point. `fit` goes
 * through parseInt because v3 reads it from a form field.
 */
export function normalizeMap(raw, fit = 0) {
  const points = raw.map((p) => (typeof p === 'number' ? [p] : p));
  const min = [], max = [];
  let span = 0;
  for (const p of points) {
    p.forEach((v, d) => {
      max[d] = max[d] === undefined ? v : Math.max(max[d], v);
      min[d] = min[d] === undefined ? v : Math.min(min[d], v);
      const r = max[d] - min[d];
      if (span < r) span = r; // not Math.max: a NaN range must not poison span (v3 does the same)
    });
  }
  const contain = parseInt(fit, 10) === 1;
  const pixelMap = points.map((p) => p.map((v, d) => {
    const range = max[d] - min[d];
    const ratio = span !== 0 ? range / span : 0;
    let n = range === 0 ? 0.5 : (v - min[d]) / range;
    if (contain) n = n * ratio + (1 - ratio) / 2;
    return Math.round(65535 * n);
  }));
  return { pixelMap, dimensions: min.length };
}
