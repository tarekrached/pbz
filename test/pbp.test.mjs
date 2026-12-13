// PBZ-PLAN.md Chunk 31 step 3: pattern records in both versions (2 on v3
// firmware, 3 on v4), parsed and rebuilt from raw sections. Pure: the golden
// .pbp in fixtures/golden.json is committed (pbz's own output, not the
// vendor's page), so none of this needs a captured web UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPBP, buildPBPRaw, parsePBP } from '../lib/pbp.mjs';
import { readFixture } from './fixtures.mjs';

const golden = JSON.parse(readFixture('golden.json'));
const identityLz = (s) => Buffer.from(s, 'utf8');

test('parsePBP + buildPBPRaw: the golden v2 record rebuilds byte for byte', () => {
  const buf = Buffer.from(golden.pbpHex, 'hex');
  const r = parsePBP(buf);
  assert.equal(r.version, 2);
  assert.equal(r.name, golden.name);
  assert.equal(r.bytecode.toString('hex'), golden.bytecodeHex);
  assert.ok(buildPBPRaw(r, { version: r.version }).equals(buf));
});

for (const version of [2, 3]) {
  test(`buildPBP -> parsePBP round trip, version ${version}`, () => {
    const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
    const bytecode = Buffer.from('42534d31deadbeef', 'hex');
    const buf = buildPBP('Sweep ünï', 'export function render(i){}', bytecode, identityLz, jpeg, { version });
    assert.equal(buf.readUInt32LE(0), version);
    const r = parsePBP(buf);
    assert.deepEqual(
      { version: r.version, name: r.name, jpeg: r.jpeg.toString('hex'), bytecode: r.bytecode.toString('hex') },
      { version, name: 'Sweep ünï', jpeg: jpeg.toString('hex'), bytecode: bytecode.toString('hex') });
    assert.deepEqual(JSON.parse(r.sourcesBytes.toString('utf8')), { main: 'export function render(i){}' });
  });
}

test('buildPBP defaults to version 2, so v3 saves write what they always wrote', () => {
  assert.equal(buildPBP('n', 's', Buffer.alloc(4), identityLz).readUInt32LE(0), 2);
});

test('a raw rebuild carries the sources bytes over untouched, blockly and all', () => {
  // Not valid LZ on purpose: the builder must not look inside.
  const sourcesBytes = Buffer.from([0, 1, 2, 0xfe, 0xff, ...Buffer.from('{"main":"x","blockly":"<xml/>"}')]);
  const v2 = buildPBPRaw({ name: 'B', jpeg: Buffer.alloc(3, 9), bytecode: Buffer.alloc(8, 1), sourcesBytes }, { version: 2 });
  const parsed = parsePBP(v2);
  const v3 = buildPBPRaw({ ...parsed, bytecode: Buffer.alloc(20, 7) }, { version: 3 });
  const back = parsePBP(v3);
  assert.equal(back.version, 3);
  assert.ok(back.sourcesBytes.equals(sourcesBytes));
  assert.ok(back.jpeg.equals(Buffer.alloc(3, 9)));
  assert.equal(back.name, 'B');
});

test('parsePBP rejects a short header, an unknown version, and a section past the end', () => {
  assert.throws(() => parsePBP(Buffer.alloc(35)), /truncated/);
  const good = buildPBPRaw({ name: 'n', bytecode: Buffer.alloc(4), sourcesBytes: Buffer.alloc(4) }, { version: 3 });
  for (const v of [0, 1, 4, 0xffffffff]) {
    const bad = Buffer.from(good); bad.writeUInt32LE(v, 0);
    assert.throws(() => parsePBP(bad), /unsupported pattern record version/);
  }
  const long = Buffer.from(good); long.writeUInt32LE(1000, 8 + 8 * 3); // sources length
  assert.throws(() => parsePBP(long), /section 3 out of range/);
  const off = Buffer.from(good); off.writeUInt32LE(good.length, 4 + 8 * 2); // bytecode offset at the very end, length 4
  assert.throws(() => parsePBP(off), /section 2 out of range/);
});
