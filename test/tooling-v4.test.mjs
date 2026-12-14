// PBZ-PLAN.md Chunk 31 step 2: firmware v4's tooling. The v4 page is a new app
// (one self-contained compiler block, LZString as a bundled module, the map
// math under a minified name), so each piece is checked against its v3
// counterpart where one exists. Needs the captured pages (`npm run fixture`);
// each test names the fixture it is missing when it skips.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pageFormat, makeTooling, makeLZ, makeLZDecompress, makeNormalizeMap } from '../lib/compiler.mjs';
import { normalizeMap } from '../lib/map.mjs';
import { loadWebUI, readFixture, captureHintFor } from './fixtures.mjs';

const v4 = loadWebUI('4');
const v3 = loadWebUI('3');
const skip4 = v4 ? false : captureHintFor('4.x');
const skip3 = v3 ? false : captureHintFor('3.x');
const skipBoth = skip4 || skip3;
// v3's own normalizeMap rejects the bare-number case in MAP_CORPUS before 3.67,
// so the comparison only means something against 3.67 or later.
const skipNorm3 = v3 && v3.version.localeCompare('3.67', undefined, { numeric: true }) >= 0
  ? false
  : (skip3 || `the v3 comparison needs a 3.67+ fixture (have ${v3.version}); ${captureHintFor('3.67+')}`);

test('pageFormat: the compiler block decides, not a version number', { skip: skipBoth }, () => {
  assert.equal(pageFormat(v4.html), 3);
  assert.equal(pageFormat(v3.html), 2);
  assert.equal(pageFormat('<html><script>window.compile=1</script></html>'), 2);
  assert.equal(pageFormat('<html><script>other()</script></html>'), null, 'neither compiler: unknown');
});

test('v4 compile: the fixture pattern compiles to format-3 bytecode with its exports', { skip: skip4 }, () => {
  const t = makeTooling(v4.html);
  assert.equal(t.format, 3);
  const { program, bytecode } = t.build(readFixture('_fixture.js'));
  assert.ok(Buffer.isBuffer(bytecode), 'a Buffer, not the vm realm\'s Uint8Array');
  assert.ok(bytecode.length > 36);
  assert.equal(program.format, 3);
  // Plain objects from this realm, so deepEqual works without a JSON round trip.
  assert.deepEqual(program.exports.map(e => e.name), ['pixelCount', 'sliderBrightness', 'beforeRender', 'render']);
  for (const e of program.exports) assert.deepEqual(Object.keys(e), ['name', 'kind', 'index']);
  assert.ok(t.compileToBytes(readFixture('_fixture.js')).equals(bytecode), 'deterministic, and the same bytes compileToBytes gives');
});

test('v4 compile: inline sources, including multi-byte text and an empty program', { skip: skip4 }, () => {
  const t = makeTooling(v4.html);
  for (const src of [
    'export function render(index) { hsv(index / pixelCount, 1, 1) }',
    '// ünïcödé 漢字 🎉\nexport var speed = 1\nexport function render(i) { rgb(1, 0, 0) }',
    '',
  ]) {
    const bytes = t.compileToBytes(src);
    assert.ok(bytes.length > 0, `compiled: ${JSON.stringify(src.slice(0, 20))}`);
  }
});

test('v4 compile: a syntax error maps to the line/column message', { skip: skip4 }, () => {
  const t = makeTooling(v4.html);
  assert.throws(() => t.compile('export function render(i) {\n  hsv(1, 1,\n}'),
    /^Error: Pixelblaze compile error: .+ at line 3 col 0$/);
});

test('v4 compile: input the compiler chokes on still gives a compile error, not a crash', { skip: skip4 }, () => {
  const t = makeTooling(v4.html);
  assert.throws(() => t.compile(undefined), /^Error: Pixelblaze compile error: /);
});

const LZ_CORPUS = [
  '',
  'a',
  JSON.stringify({ main: 'export function render(i) { hsv(i / pixelCount, 1, 1) }' }),
  JSON.stringify({ main: '// ünïcödé 漢字 🎉 \u0000 ￿', blockly: '<xml/>' }),
  'x'.repeat(70000),
  Array.from({ length: 4000 }, (_, i) => String.fromCharCode(32 + (i * 7919) % 20000)).join(''),
];

test('v4 LZString: byte-identical to the v3 page\'s, and round-trips', { skip: skipBoth }, () => {
  const lz3 = makeLZ(v3.html), lz4 = makeLZ(v4.html), un4 = makeLZDecompress(v4.html), un3 = makeLZDecompress(v3.html);
  for (const s of LZ_CORPUS) {
    const a = lz3(s), b = lz4(s);
    assert.ok(a.equals(b), `compress differs for a ${s.length}-char input`);
    assert.equal(un4(b), s);
    assert.equal(un3(b), s);
  }
});

test('v4 LZString: a page without the module says so', () => {
  assert.throws(() => makeLZ('<script id="compiler">window.compile=0</script>'), /LZString not found in web UI/);
  assert.throws(() => makeLZ('<script id="compiler"></script>J=(e,t)=>{t.exports={}},compressToUint8Array:'),
    /LZString module not found in web UI/);
});

const MAP_CORPUS = [
  [[0, 0], [10, 0], [10, 20], [0, 20]],             // 2D, y dominant
  [[0, 0, 0], [1, 2, 3], [4, 5, 6], [-2, 9, 0.5]],  // 3D
  [0, 1, 2, 3, 10],                                 // bare numbers: 1D
  [[3, 1], [3, 5], [3, 9]],                         // x has no range
  [[1, 1], [1, 1]],                                 // nothing has a range
  [[0, 0], [1], [2, 2, 2]],                         // mixed point lengths
  [],
  [[0.1, -0.3], [1e-9, 7], [123.456, 0]],
];

test('normalizeMap: equal to the v3 page\'s own, Fill and Contain, across the corpus', { skip: skipNorm3 }, () => {
  const v3Normalize = makeNormalizeMap(v3.html);
  for (const raw of MAP_CORPUS) {
    for (const fit of [0, 1]) {
      // The v3 result comes from the vm realm: flatten it before comparing.
      const want = JSON.parse(JSON.stringify(v3Normalize(raw, fit)));
      assert.deepEqual(normalizeMap(raw, fit), want, `fit ${fit}, ${JSON.stringify(raw)}`);
    }
  }
});

test('normalizeMap: known values without a fixture', () => {
  assert.deepEqual(normalizeMap([[0, 0], [10, 0], [10, 20], [0, 20]], 0),
    { pixelMap: [[0, 0], [65535, 0], [65535, 65535], [0, 65535]], dimensions: 2 });
  // Contain: x spans half of y's range, so it sits in the middle half.
  assert.deepEqual(normalizeMap([[0, 0], [10, 20]], 1).pixelMap, [[16384, 0], [49151, 65535]]);
  assert.deepEqual(normalizeMap([5, 5], 0), { pixelMap: [[32768], [32768]], dimensions: 1 });
  assert.deepEqual(normalizeMap([], 1), { pixelMap: [], dimensions: 0 });
});

test('v4 tooling uses pbz\'s own normalizeMap', { skip: skip4 }, () => {
  assert.equal(makeTooling(v4.html).normalizeMap, normalizeMap);
});
