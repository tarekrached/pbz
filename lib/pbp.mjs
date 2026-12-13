// Pixelblaze bytecode + .pbp (Pixelblaze Binary Pattern) wire-format serialization.
// Byte-for-byte identical to what the web UI's Save button sends — see
// tools/test/golden-bytes.test.mjs, the merge gate for this refactor.
import crypto from 'node:crypto';
import path from 'node:path';

export function buildBytecode({ compiled, exports }) {
  let exportSize = 0;
  for (const s of exports) exportSize += 4 + Buffer.byteLength(s.name, 'ascii') + 1;
  const dword = (v, signed = false) => {
    const b = Buffer.allocUnsafe(4);
    if (signed) b.writeInt32LE(v | 0, 0); else b.writeUInt32LE(v >>> 0, 0);
    return b;
  };
  const parts = [dword(4 * compiled.length), dword(exportSize)];
  for (const op of compiled) parts.push(dword(op, true));
  for (const s of exports) parts.push(dword(s.address), Buffer.concat([Buffer.from(s.name, 'ascii'), Buffer.from([0])]));
  return Buffer.concat(parts);
}
/**
 * Pixelblaze Binary Pattern: 36-byte header (9 LE u32) + name + jpeg + bytecode + lz(source).
 * `opts.version` is the record version the firmware stores: 2 on v3, 3 on v4.
 */
export function buildPBP(name, sourceCode, bytecode, lzCompress, previewJpeg = Buffer.alloc(0), { version = 2 } = {}) {
  const sourcesBytes = lzCompress(JSON.stringify({ main: sourceCode }));
  return buildPBPRaw({ name, jpeg: previewJpeg, bytecode, sourcesBytes }, { version });
}

/**
 * The same record from ready-made sections. Restore conversion uses it to swap
 * the bytecode while carrying the original compressed sources over untouched,
 * so `blockly` and any other key in them survive byte for byte.
 */
export function buildPBPRaw({ name, jpeg = Buffer.alloc(0), bytecode, sourcesBytes }, { version = 2 } = {}) {
  const sections = [Buffer.isBuffer(name) ? name : Buffer.from(name, 'utf8'), jpeg, bytecode, sourcesBytes];
  const header = Buffer.allocUnsafe(36);
  header.writeUInt32LE(version >>> 0, 0);
  let off = 36;
  sections.forEach((b, i) => {
    header.writeUInt32LE(off, 4 + 8 * i);
    header.writeUInt32LE(b.length, 8 + 8 * i);
    off += b.length;
  });
  return Buffer.concat([header, ...sections]);
}

/** Record versions this code can read: v3 firmware stores 2, v4 stores 3. */
export const PBP_VERSIONS = [2, 3];

/**
 * A stored pattern record -> {version, name, jpeg, bytecode, sourcesBytes}.
 * Rejects what the v4 web UI's own parser rejects: a short header, an unknown
 * version, a section that runs past the end.
 */
export function parsePBP(buf) {
  if (buf.length < 36) throw new Error(`pattern record truncated (${buf.length} bytes, header is 36)`);
  const version = buf.readUInt32LE(0);
  if (!PBP_VERSIONS.includes(version)) throw new Error(`unsupported pattern record version ${version}`);
  const sections = [];
  for (let i = 0; i < 4; i++) {
    const off = buf.readUInt32LE(4 + 8 * i), len = buf.readUInt32LE(8 + 8 * i);
    if (off + len > buf.length) throw new Error(`pattern record section ${i} out of range (${off}+${len} > ${buf.length})`);
    sections.push(buf.subarray(off, off + len));
  }
  const [name, jpeg, bytecode, sourcesBytes] = sections;
  return { version, name: name.toString('utf8'), jpeg, bytecode, sourcesBytes };
}

export const ID_CHARS = '23456789ABCDEFGHJKLMNPQRSTWXYZabcdefghijkmnopqrstuvwxyz';
export function stableId(seed) { // deterministic 17-char id so re-saving a file updates in place
  const h = crypto.createHash('sha1').update(seed).digest();
  let out = '';
  for (let i = 0; i < 17; i++) out += ID_CHARS[h[i] % ID_CHARS.length];
  return out;
}
export function prettyName(file) {
  return path.basename(file).replace(/\.js$/, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}
