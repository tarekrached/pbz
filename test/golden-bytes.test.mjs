// Merge gate for the pbz.mjs -> lib/ refactor (PBZ-PLAN.md Chunk 1): the compile
// path must produce byte-for-byte identical output before and after moving code
// into lib/. Hermetic — runs offline against a captured web UI (`npm run
// fixture`), no LAN. Golden values in fixtures/golden.json were captured from
// the pre-refactor single-file CLI; see the capture harness this test's output
// was diffed against (not committed — a throwaway script run once, verbatim
// copy of the pre-refactor functions).
//
// The compiler ships INSIDE the web UI, so its output is firmware-specific:
// these snapshots only mean anything against PINNED_FIRMWARE, so the test loads
// that version's fixture and skips when it is absent rather than reporting a
// drift that isn't one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCompiler, makeLZ, makeTooling } from '../lib/compiler.mjs';
import { buildBytecode, buildPBP, stableId, prettyName } from '../lib/pbp.mjs';
import { loadWebUI, readFixture, PINNED_FIRMWARE, captureHintFor } from './fixtures.mjs';

const golden = JSON.parse(readFixture('golden.json'));
const source = readFixture('_fixture.js');
// Asks for the pinned version by name: a newer capture sitting next to it (a
// v4 one, say) must not make this skip.
const ui = loadWebUI(PINNED_FIRMWARE);
const skip = ui ? false : captureHintFor(PINNED_FIRMWARE);
const html = ui?.html;

test('compile + buildBytecode + buildPBP produce golden bytes (byte-for-byte)', { skip }, () => {
  const compile = makeCompiler(html);
  const lz = makeLZ(html);
  const program = compile(source);
  // program.exports objects come from inside a vm.createContext() sandbox (a
  // different realm than golden.json's JSON.parse output), so deepEqual would
  // fail on prototype identity alone even with identical data — flatten first.
  assert.deepEqual(JSON.parse(JSON.stringify(program.exports)), golden.exports);

  const bytecode = buildBytecode(program);
  assert.equal(bytecode.toString('hex'), golden.bytecodeHex, 'bytecode drifted from golden snapshot');

  const name = prettyName('_fixture.js');
  assert.equal(name, golden.name);
  const pbp = buildPBP(name, source, bytecode, lz, Buffer.alloc(0));
  assert.equal(pbp.toString('hex'), golden.pbpHex, '.pbp wire format drifted from golden snapshot');
});

test('the v3 tooling object (what Pixelblaze#compile uses) produces the same golden bytes', { skip }, () => {
  // Chunk 31 routes compile() through makeTooling; on a v3 page that must be
  // the extraction above with nothing added to the bytes.
  const t = makeTooling(html);
  assert.equal(t.format, 2);
  const { program, bytecode } = t.build(source);
  assert.equal(program.format, 2);
  assert.equal(bytecode.toString('hex'), golden.bytecodeHex);
  assert.equal(t.compileToBytes(source).toString('hex'), golden.bytecodeHex);
  const pbp = buildPBP(prettyName('_fixture.js'), source, bytecode, t.lz, Buffer.alloc(0));
  assert.equal(pbp.toString('hex'), golden.pbpHex);
});

test('stableId is deterministic and never drifts (re-saves must update in place)', () => {
  assert.equal(stableId('_fixture.js'), golden.stableId_fixture);
  assert.equal(stableId('foo'), golden.stableId_foo);
});
