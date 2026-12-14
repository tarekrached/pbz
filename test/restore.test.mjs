// PBZ-PLAN.md Chunk 31 step 7 (D7, D9): restore converts patterns across
// firmware formats through the pure planner, and defrag never converts.
//
// planRestore is tested directly with stand-in compile/decompress functions;
// the cross-format round trips use the real tooling from the captured pages and
// skip without them. restoreBackup's own HTTP is observed through a stubbed
// global fetch, which is the only way to see what it would write and delete.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { planRestore, hasPatternRecords, buildBackup } from '../lib/backup.mjs';
import { buildPBP, buildPBPRaw, parsePBP } from '../lib/pbp.mjs';
import { makeTooling } from '../lib/compiler.mjs';
import { Pixelblaze } from '../lib/pixelblaze.mjs';
import { loadWebUI, readFixture, captureHintFor } from './fixtures.mjs';

const A = 'AAAAAAAAAAAAAAAAA'; // 17-character pattern ids
const B = 'BBBBBBBBBBBBBBBBB';
const C = 'CCCCCCCCCCCCCCCCC';
const lzId = (s) => Buffer.from(s, 'utf8');
const unLzId = (b) => Buffer.from(b).toString('utf8');
const fakeCompile = (src) => Buffer.from(`compiled:${src}`);
const record = (name, main, version, extra = {}) =>
  buildPBPRaw({ name, jpeg: Buffer.from([0xff, 0xd8, name.length]), bytecode: Buffer.from('old'), sourcesBytes: lzId(JSON.stringify({ main, ...extra })) }, { version });
const config = (lp) => Buffer.from(`{"name":"spare","lastProgramPath":"${lp}","brightness":0.5}`);
const toV4 = { format: 3, compileToBytes: fakeCompile, lzDecompress: unLzId };
const toV3 = { format: 2, compileToBytes: fakeCompile, lzDecompress: unLzId };
const byPath = (writes) => Object.fromEntries(writes.map(w => [w.path, w]));

test('hasPatternRecords: only /p/ and /x/ records with 17-character ids count', () => {
  assert.equal(hasPatternRecords({ '/config.json': config('/p/x'), '/l/_defaultplaylist_': Buffer.alloc(1) }), false);
  assert.equal(hasPatternRecords({ [`/p/${A}`]: Buffer.alloc(1) }), true);
  assert.equal(hasPatternRecords({ [`/x/${A}.c`]: Buffer.alloc(1) }), true);
  assert.equal(hasPatternRecords({ '/p/short': Buffer.alloc(1) }), false);
});

test('planRestore: a v2 backup onto format 3 moves records and controls to /x/, keeping id, name, jpeg and sources bytes', () => {
  const files = {
    [`/p/${A}.c`]: Buffer.from('{"sliderSpeed":0.3}'), // the .c ahead of its record, as /list can order it
    [`/p/${A}`]: record('Sweep', 'export function render(i){}', 2, { blockly: '<xml/>' }),
    [`/p/${B}`]: record('Fire', 'export function render(i){ hsv(1,1,1) }', 2),
    '/config.json': config(`/p/${A}`),
    '/config2.json': config(`/p/${B}`),
    '/l/_defaultplaylist_': Buffer.from(`{"items":[{"id":"${A}","ms":1000}]}`),
    '/pixelmap.txt': Buffer.from('[[0,0]]'),
  };
  const { writes, converted, failures } = planRestore(files, toV4);
  assert.deepEqual(failures, []);
  assert.deepEqual(converted.map(c => [c.id, c.name]), [[A, 'Sweep'], [B, 'Fire']]);
  const w = byPath(writes);
  assert.deepEqual(writes.map(x => x.path),
    [`/x/${A}.c`, `/x/${A}`, `/x/${B}`, '/config.json', '/config2.json', '/l/_defaultplaylist_', '/pixelmap.txt']);
  assert.equal(w[`/x/${A}.c`].replaces, `/p/${A}.c`);
  assert.ok(w[`/x/${A}.c`].buf.equals(files[`/p/${A}.c`]), 'controls move unchanged');
  const was = parsePBP(files[`/p/${A}`]);
  const now = parsePBP(w[`/x/${A}`].buf);
  assert.equal(now.version, 3);
  assert.equal(now.name, 'Sweep');
  assert.ok(now.jpeg.equals(was.jpeg));
  assert.ok(now.sourcesBytes.equals(was.sourcesBytes), 'the original compressed sources, blockly and all');
  assert.equal(now.bytecode.toString(), 'compiled:export function render(i){}');
  assert.equal(w[`/x/${A}`].replaces, `/p/${A}`);
  // Boot pointer, both config files, by a text edit that touches nothing else.
  assert.equal(w['/config.json'].buf.toString(), config(`/x/${A}`).toString());
  assert.equal(w['/config2.json'].buf.toString(), config(`/x/${B}`).toString());
  for (const p of ['/l/_defaultplaylist_', '/pixelmap.txt']) assert.ok(w[p].buf.equals(files[p]) && !w[p].replaces);
});

test('planRestore: the reverse, a v3-format (/x/) backup onto format 2', () => {
  const files = { [`/x/${A}`]: record('Sweep', 'm', 3), [`/x/${A}.c`]: Buffer.from('{}'), '/config.json': config(`/x/${A}`) };
  const { writes, converted } = planRestore(files, toV3);
  assert.equal(converted.length, 1);
  const w = byPath(writes);
  assert.equal(parsePBP(w[`/p/${A}`].buf).version, 2);
  assert.ok(w[`/p/${A}.c`]);
  assert.equal(w['/config.json'].buf.toString(), config(`/p/${A}`).toString());
});

test('planRestore: a foreign record with a native copy is a leftover, written as it is, never over the real one', () => {
  const files = {
    [`/x/${A}`]: record('Real', 'new', 3),
    [`/p/${A}`]: record('Leftover', 'old', 2),
    [`/p/${A}.c`]: Buffer.from('{"old":1}'),
    '/config.json': config(`/p/${A}`), // the post-flash dark boot pointer
  };
  const calls = [];
  const { writes, converted } = planRestore(files, { ...toV4, compileToBytes: (s) => { calls.push(s); return fakeCompile(s); } });
  assert.deepEqual(converted, []);
  assert.deepEqual(calls, [], 'nothing to compile');
  const w = byPath(writes);
  assert.ok(w[`/x/${A}`].buf.equals(files[`/x/${A}`]));
  assert.ok(w[`/p/${A}`].buf.equals(files[`/p/${A}`]));
  assert.ok(w[`/p/${A}.c`].buf.equals(files[`/p/${A}.c`]));
  assert.ok(!Object.values(w).some(x => x.replaces));
  // The id is native in the written set, so the boot pointer points at it.
  assert.equal(w['/config.json'].buf.toString(), config(`/x/${A}`).toString());
});

test('planRestore: a same-format backup writes exactly its own files and builds no tooling', () => {
  const files = {
    [`/p/${A}`]: record('Sweep', 'm', 2),
    [`/p/${A}.c`]: Buffer.from('{}'),
    'config.json': config(`/p/${A}`), // a bare key keeps its own spelling
    '/l/_defaultplaylist_': Buffer.from('{}'),
  };
  const boom = () => { throw new Error('tooling must not be built for a same-format restore'); };
  const { writes, converted, failures } = planRestore(files, { format: 2, compileToBytes: boom, lzDecompress: boom });
  assert.deepEqual([converted, failures], [[], []]);
  assert.deepEqual(writes.map(w => [w.path, w.buf.toString('hex'), w.replaces]),
    Object.entries(files).map(([p, b]) => [p, b.toString('hex'), undefined]));
});

test('planRestore: every failing record is named, and the good ones do not hide them', () => {
  const badVersion = record('Bad', 'm', 2); badVersion.writeUInt32LE(9, 0);
  const files = {
    [`/p/${A}`]: record('Good', 'ok', 2),
    [`/p/${B}`]: badVersion,
    [`/p/${C}`]: record('Broken', 'syntax error here', 2),
  };
  const { failures } = planRestore(files, { ...toV4, compileToBytes: (s) => { if (s.includes('syntax')) throw new Error('Pixelblaze compile error: oops at line 1 col 7'); return fakeCompile(s); } });
  assert.deepEqual(failures.map(f => [f.id, f.name]), [[B, undefined], [C, 'Broken']]);
  assert.match(failures[0].reason, /unsupported pattern record version 9/);
  assert.match(failures[1].reason, /compile error: oops/);
});

test('planRestore: sources that do not decompress, or have no main, fail the record', () => {
  const files = {
    [`/p/${A}`]: buildPBPRaw({ name: 'Z', bytecode: Buffer.alloc(1), sourcesBytes: Buffer.alloc(0) }, { version: 2 }),
    [`/p/${B}`]: buildPBPRaw({ name: 'Y', bytecode: Buffer.alloc(1), sourcesBytes: lzId('{"blockly":"x"}') }, { version: 2 }),
  };
  const { failures } = planRestore(files, toV4);
  assert.deepEqual(failures.map(f => f.reason), ['its sources do not decompress', 'its sources have no main']);
});

// ---- restoreBackup's HTTP, through a stubbed fetch --------------------------

const v4 = loadWebUI('4');
const v3 = loadWebUI('3');
const FAKE_V4_PAGE = '<html><script id="compiler">window.compile=null</script></html>';
const FAKE_V3_PAGE = '<html><script>window.compile=null</script></html>';

async function withBackup(files, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pbz-restore-'));
  const file = path.join(dir, 'b.pbb');
  writeFileSync(file, buildBackup(files));
  try { return await fn(file); } finally { rmSync(dir, { recursive: true, force: true }); }
}

// A device that answers the restore's HTTP: the page, /edit, /list, /delete,
// /reboot. Records every request in order, with the uploaded file's name.
async function withDevice({ page, pageFails, postFails, onDevice = [] }, fn) {
  const real = globalThis.fetch;
  const log = [];
  let n; // POSTs seen, for postFails(n): a Response or a throw on the nth, else falsy
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const entry = { method: init.method ?? 'GET', path: u.pathname, query: u.searchParams.get('path') };
    if (init.body instanceof FormData) entry.file = init.body.get('data').name;
    log.push(entry);
    if (entry.file && postFails) { const r = postFails(n = (n ?? 0) + 1); if (r) return r; }
    if (u.pathname === '/index.html.gz') return pageFails ? pageFails() : new Response(zlib.gzipSync(page));
    if (u.pathname === '/list') return new Response(onDevice.map(p => `${p}\t1\n`).join('') + '\n');
    return new Response('');
  };
  try { return await fn(log); } finally { globalThis.fetch = real; }
}

const noWs = (pb) => { pb._getConn = async () => { throw new Error('restore must not open a websocket'); }; return pb; };

test('restoreBackup: a converted restore with --prune keeps the /x/ files it wrote and prunes the /p/ ones', { skip: v4 ? false : captureHintFor('4.x') }, async () => {
  const v3t = v3 ? makeTooling(v3.html) : null;
  const lz = v3t ? v3t.lz : makeTooling(v4.html).lz;
  const files = {
    [`/p/${A}.c`]: Buffer.from('{"sliderSpeed":0.5}'),
    [`/p/${A}`]: buildPBP('Sweep', readFixture('_fixture.js'), Buffer.from('v2-bytecode'), lz, Buffer.from([0xff, 0xd8]), { version: 2 }),
    '/config.json': config(`/p/${A}`),
  };
  await withBackup(files, (file) => withDevice({ page: v4.html, onDevice: [`/p/${A}`, `/p/${A}.c`, '/config.json', `/x/${A}`, `/x/${A}.c`, '/p/stray0000000000x', '/index.html.gz'] }, async (log) => {
    const pb = noWs(new Pixelblaze('fake-host'));
    const res = await pb.restoreBackup(file, { prune: true });
    assert.equal(res.converted, 1);
    assert.equal(res.format, 3);
    assert.equal(res.restored, 3);
    const steps = log.map(e => e.file ? `POST ${e.file}` : e.query ? `${e.path} ${e.query}` : `${e.method} ${e.path}`);
    assert.deepEqual(steps, [
      'GET /index.html.gz',
      `/delete /p/${A}.c`, `POST /x/${A}.c`,   // each foreign original goes right before its replacement
      `/delete /p/${A}`, `POST /x/${A}`,
      'POST /config.json',
      'GET /list',
      '/delete /p/stray0000000000x',          // pruned: not written. /x/ files are kept, .gz never touched
      'POST /reboot',
    ]);
    assert.deepEqual(res.pruned.sort(), [`/p/${A}`, `/p/${A}.c`, '/p/stray0000000000x'].sort());
  }));
});

test('restoreBackup: a converted restore without --prune deletes nothing', { skip: v4 ? false : captureHintFor('4.x') }, async () => {
  const lz = makeTooling(v4.html).lz;
  const files = {
    [`/p/${A}`]: buildPBP('Sweep', readFixture('_fixture.js'), Buffer.from('v2-bytecode'), lz, Buffer.from([0xff, 0xd8]), { version: 2 }),
    '/config.json': config(`/p/${A}`),
  };
  await withBackup(files, (file) => withDevice({ page: v4.html }, async (log) => {
    const res = await noWs(new Pixelblaze('fake-host')).restoreBackup(file);
    assert.equal(res.converted, 1);
    assert.deepEqual(res.pruned, []);
    assert.ok(!log.some(x => x.path === '/delete' || x.path === '/list'), 'no /delete, and no /list either');
    assert.deepEqual(log.filter(x => x.file).map(x => x.file), [`/x/${A}`, '/config.json']);
  }));
});

test('restoreBackup: one pattern that fails to convert writes nothing and names every failure', async () => {
  const bad = record('Bad', 'm', 2); bad.writeUInt32LE(7, 0);
  const worse = record('Worse', 'm', 2); worse.writeUInt32LE(8, 0);
  await withBackup({ [`/p/${A}`]: bad, [`/p/${B}`]: worse, '/config.json': config(`/p/${A}`) }, (file) =>
    withDevice({ page: FAKE_V4_PAGE }, async (log) => {
      const pb = noWs(new Pixelblaze('fake-host'));
      const e = await pb.restoreBackup(file, { prune: true }).then(() => null, (x) => x);
      assert.match(e.message, /^restore: 2 pattern\(s\) could not be converted to this device's format \(\/x\/, firmware v4\), so nothing was written/);
      assert.match(e.message, new RegExp(`\\(${A}\\): unsupported pattern record version 7`));
      assert.match(e.message, new RegExp(`\\(${B}\\): unsupported pattern record version 8`));
      assert.match(e.message, /Convert your patterns/);
      assert.deepEqual(log.map(x => x.path), ['/index.html.gz'], 'no write, no delete, no reboot');
    }));
});

test('restoreBackup: a same-format restore fetches the page for the format and writes the files as they are', async () => {
  const files = { [`/p/${A}`]: record('Sweep', 'm', 2), '/config.json': config(`/p/${A}`) };
  await withBackup(files, (file) => withDevice({ page: FAKE_V3_PAGE }, async (log) => {
    const res = await noWs(new Pixelblaze('fake-host')).restoreBackup(file);
    assert.deepEqual(res, { restored: 2, pruned: [], converted: 0, format: 2 });
    assert.deepEqual(log.map(x => x.file ?? `${x.method} ${x.path}`), ['GET /index.html.gz', `/p/${A}`, '/config.json', 'POST /reboot']);
  }));
});

// A restore that stops partway says where, and that re-running completes it.
test('restoreBackup: a write that fails partway says how far it got and that re-running completes it', async () => {
  const files = { [`/p/${A}`]: record('S', 'm', 2), [`/p/${B}`]: record('T', 'm', 2), '/config.json': config(`/p/${A}`) };
  for (const [what, fails, cause] of [
    ['an HTTP status', (n) => n === 2 && new Response('', { status: 500 }), /POST \/edit \/p\/BBBB\w+ -> 500/],
    ['a network error', (n) => { if (n === 2) throw new TypeError('fetch failed'); }, /fetch failed/],
  ]) {
    await withBackup(files, (file) => withDevice({ page: FAKE_V3_PAGE, postFails: fails }, async (log) => {
      const e = await noWs(new Pixelblaze('fake-host')).restoreBackup(file, { prune: true }).then(() => null, (x) => x);
      assert.match(e.message, new RegExp(`^restore stopped while writing /p/${B}: 1 of 3 writes completed, 0 original\\(s\\) deleted`), what);
      assert.match(e.message, /all of them are in the backup file/);
      assert.match(e.message, /was not rebooted/);
      assert.match(e.message, /same restore command again completes it/);
      assert.match(e.message, cause);
      assert.ok(!log.some(x => x.path === '/reboot'));
    }));
  }
});

test('restoreBackup: a failure after a pre-write delete counts the originals already deleted', { skip: v4 ? false : captureHintFor('4.x') }, async () => {
  const lz = makeTooling(v4.html).lz;
  const files = {
    [`/p/${A}.c`]: Buffer.from('{}'),
    [`/p/${A}`]: buildPBP('Sweep', readFixture('_fixture.js'), Buffer.from('v2'), lz, Buffer.from([0xff, 0xd8]), { version: 2 }),
  };
  await withBackup(files, (file) => withDevice({ page: v4.html, postFails: (n) => n === 2 && new Response('', { status: 507 }) }, async () => {
    const e = await noWs(new Pixelblaze('fake-host')).restoreBackup(file, { prune: true }).then(() => null, (x) => x);
    assert.match(e.message, new RegExp(`while writing /x/${A}: 1 of 2 writes completed, 2 original\\(s\\) deleted`));
    assert.match(e.message, /-> 507/);
  }));
});

// D12: what restore does when it cannot tell the format.
const asIs = (log) => log.filter(x => x.file).map(x => x.file);
const PATTERN_BACKUP = () => ({ [`/p/${A}`]: record('Sweep', 'm', 2), [`/x/${B}`]: record('Native', 'm', 3), '/config.json': config(`/p/${A}`) });

test('restoreBackup: a page that 404s restores every file as it is, with a warning', async () => {
  await withBackup(PATTERN_BACKUP(), (file) => withDevice({ pageFails: () => new Response('', { status: 404 }) }, async (log) => {
    const res = await noWs(new Pixelblaze('fake-host')).restoreBackup(file, { prune: true });
    assert.equal(res.restored, 3);
    assert.equal(res.converted, 0);
    assert.match(res.warning, /web UI could not be read.*404.*not checked.*no pattern was converted/);
    assert.deepEqual(asIs(log), [`/p/${A}`, `/x/${B}`, '/config.json']);
    assert.ok(!log.some(x => x.path === '/delete' && x.query?.startsWith('/p/')), 'a replaced original is not deleted when nothing was converted');
  }));
});

test('restoreBackup: a network error fetching the page does the same', async () => {
  await withBackup(PATTERN_BACKUP(), (file) => withDevice({ pageFails: () => { throw new TypeError('fetch failed'); } }, async (log) => {
    const res = await noWs(new Pixelblaze('fake-host')).restoreBackup(file);
    assert.match(res.warning, /web UI could not be read.*fetch failed/);
    assert.deepEqual(asIs(log), [`/p/${A}`, `/x/${B}`, '/config.json']);
  }));
});

test('restoreBackup: a page that loads but is not recognised refuses with no write and no delete', async () => {
  await withBackup(PATTERN_BACKUP(), (file) => withDevice({ page: '<html>some future firmware</html>' }, async (log) => {
    const e = await noWs(new Pixelblaze('fake-host')).restoreBackup(file, { prune: true }).then(() => null, (x) => x);
    assert.match(e.message, /web UI was not recognised.*Nothing was changed/);
    assert.deepEqual(log.map(x => x.path), ['/index.html.gz'], 'no write, no delete, no reboot');
  }));
});

// A 200 whose body will not gunzip is a page pbz does not know, not one it could
// not read: the refusal applies, so --prune cannot delete on the strength of it.
for (const [what, body] of [
  ['plain HTML where gzip is expected (an SPA fallback)', () => '<html>index fallback</html>'],
  ['a truncated gzip body', () => zlib.gzipSync(FAKE_V4_PAGE.repeat(50)).subarray(0, 20)],
]) {
  test(`restoreBackup: a 200 with ${what} refuses with no write, no delete and no reboot`, async () => {
    await withBackup(PATTERN_BACKUP(), (file) => withDevice({ pageFails: () => new Response(body(), { status: 200 }), onDevice: ['/x/Q'] }, async (log) => {
      const e = await noWs(new Pixelblaze('fake-host')).restoreBackup(file, { prune: true }).then(() => null, (x) => x);
      assert.ok(e, 'restore must refuse');
      assert.match(e.message, /web UI could not be decoded.*Nothing was changed/);
      assert.deepEqual(log.map(x => x.path), ['/index.html.gz'], 'no write, no delete, no reboot, not even a /list');
    }));
  });
}

test('restoreBackup: a backup with no patterns does not fetch the page at all', async () => {
  await withBackup({ '/config.json': config('/p/whatever'), '/pixelmap.txt': Buffer.from('[]') }, (file) =>
    withDevice({ page: FAKE_V4_PAGE }, async (log) => {
      const res = await noWs(new Pixelblaze('fake-host')).restoreBackup(file);
      assert.equal(res.format, null);
      assert.ok(!log.some(x => x.path === '/index.html.gz'));
    }));
});

test('restoreBackup with convert:false (defrag\'s) fetches no page and writes every file as it is', async () => {
  const files = { [`/p/${A}`]: record('Leftover', 'm', 2), [`/x/${B}`]: record('Native', 'm', 3), '/config.json': config(`/p/${A}`) };
  await withBackup(files, (file) => withDevice({ page: FAKE_V4_PAGE }, async (log) => {
    const res = await noWs(new Pixelblaze('fake-host')).restoreBackup(file, { convert: false });
    assert.deepEqual(res, { restored: 3, pruned: [], converted: 0, format: null });
    assert.ok(!log.some(x => x.path === '/index.html.gz'), 'no page fetch');
    assert.deepEqual(log.filter(x => x.file).map(x => x.file), [`/p/${A}`, `/x/${B}`, '/config.json']);
  }));
});

test('defrag restores with convert:false', async () => {
  const pb = new Pixelblaze('fake-host');
  let restoreOpts;
  await withBackup({ [`/p/${A}`]: record('S', 'm', 2) }, async (file) => {
    pb.saveBackup = async () => ({ file, count: 1 });
    pb.getStatus = async () => ({ storageUsed: 1, storageSize: 2 });
    pb.list = async () => [{ id: A, name: 'S' }];
    pb.getConfig = async () => ({ name: 'spare' });
    pb.setConfig = async (o) => o;
    pb._waitForReboot = async () => {};
    pb.restoreBackup = async (f, opts) => { restoreOpts = opts; return { restored: 1, pruned: [], converted: 0, format: null }; };
    await withDevice({ page: FAKE_V4_PAGE }, () => pb.defrag());
  });
  assert.deepEqual(restoreOpts, { convert: false });
});

// ---- cross-format round trips with the real tooling ------------------------

test('a v2 record converted onto v4 carries real v4 bytecode and its Blockly through the real LZString', { skip: v3 && v4 ? false : captureHintFor('3.x and 4.x') }, () => {
  const t3 = makeTooling(v3.html), t4 = makeTooling(v4.html);
  const src = readFixture('_fixture.js');
  const sourcesBytes = t3.lz(JSON.stringify({ main: src, blockly: '<xml>keep me</xml>' }));
  const v2rec = buildPBPRaw({ name: 'Fixture', jpeg: Buffer.from([1, 2]), bytecode: t3.compileToBytes(src), sourcesBytes }, { version: 2 });
  const { writes } = planRestore({ [`/p/${A}`]: v2rec }, { format: 3, compileToBytes: t4.compileToBytes, lzDecompress: t4.lzDecompress });
  const out = parsePBP(writes[0].buf);
  assert.ok(out.bytecode.equals(t4.compileToBytes(src)));
  assert.deepEqual(JSON.parse(t4.lzDecompress(out.sourcesBytes)).blockly, '<xml>keep me</xml>');
});

