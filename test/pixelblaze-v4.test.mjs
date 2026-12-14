// PBZ-PLAN.md Chunk 31 (D2, D5, D6): the v4 paths of Pixelblaze driven through
// the real protocol.mjs with an injected fake socket, for what the fake
// connection in device-state.test.mjs cannot show: that a missing chunk ack
// closes the connection, that the firmware version is read from getConfig,
// and what activate() actually puts on the wire.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Pixelblaze } from '../lib/pixelblaze.mjs';
import { normalizeMap } from '../lib/map.mjs';
import { withFakeSocket } from './fake-ws.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const failed = (p) => p.then(() => null, (e) => e);
const jsonSent = (ws) => ws.sent.filter(d => typeof d === 'string').map(d => JSON.parse(d));
const binSent = (ws) => ws.sent.filter(d => typeof d !== 'string');
const listChunk = (id, name) => Buffer.concat([Buffer.from([7, 4]), Buffer.from(`${id}\t${name}\n`)]);
const V4 = { major: 4, minor: 0, v4: true, ver: '4.0' };

test('v4 run: a missing chunk ack fails, quarantines the connection, and the late ack cannot leak', async () => {
  await withFakeSocket(async (sock, socks) => {
    const pb = new Pixelblaze('fake-host');
    pb._tooling = { format: 3 };
    pb._firmware = V4;
    pb._chunkAckMs = 100;
    pb.compile = async () => ({ program: { format: 3, exports: [] }, bytecode: Buffer.alloc(10, 1), format: 3 });
    const running = failed(pb.run('src'));
    await sleep(20);
    sock().deliver('{"ack":1}'); // setCode
    const e = await running;
    assert.match(e.message, /^no ack for chunk 1 of 1 \(frame type 3\)/);
    assert.equal(e.device.state, 'maybe-paused');
    const old = socks[0];
    assert.equal(old.readyState, 3, 'quarantined: closed before the error reached the caller');
    assert.equal(binSent(old).length, 1);
    old.deliver('{"ack":1}'); // the late ack, on the dead socket
    // The next call reconnects instead of reusing the quarantined socket.
    const p = pb.ping();
    await sleep(20);
    assert.equal(socks.length, 2);
    sock().deliver('{"ack":1}');
    assert.equal(typeof await p, 'number');
    pb.close();
  });
});

test('v4 setMap: the firmware comes from getConfig, and the type-8 frame is gated', async () => {
  await withFakeSocket(async (sock) => {
    const pb = new Pixelblaze('fake-host');
    pb._tooling = { format: 3, normalizeMap };
    pb._chunkAckMs = 100;
    const setting = failed(pb.setMap('[[0,0],[1,1]]'));
    await sleep(20);
    sock().deliver('{"name":"spare","pixelCount":2,"mapperFit":0,"ver":"4.0"}');
    const e = await setting;
    assert.equal(pb._firmware.v4, true, 'read from the getConfig setMap already makes');
    assert.match(e.message, /^no ack for chunk 1 of 1 \(frame type 8\)/);
    assert.equal(binSent(sock())[0][0], 8);
    assert.equal(sock().readyState, 3, 'quarantined');
    assert.ok(!jsonSent(sock()).some(m => 'savePixelMap' in m), 'nothing after the unacked map frame');
  });
});

test('v3 setMap: the type-8 frame is sent ungated, with no ack waited for', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('');
  try {
    await withFakeSocket(async (sock) => {
      const pb = new Pixelblaze('fake-host');
      pb._tooling = { format: 2, normalizeMap };
      const setting = pb.setMap('[[0,0],[1,1]]');
      await sleep(20);
      sock().deliver('{"name":"spare","pixelCount":2,"mapperFit":0,"ver":"3.67"}');
      const res = await setting; // no ack ever delivered: an ungated send does not wait for one
      assert.equal(res.pixelCount, 2);
      assert.equal(pb._firmware.v4, false);
      assert.equal(binSent(sock()).length, 1);
      assert.equal(binSent(sock())[0][0], 8);
      assert.ok(jsonSent(sock()).some(m => 'savePixelMap' in m));
      pb.close();
    });
  } finally { globalThis.fetch = realFetch; }
});

test('setMap refuses before sending when the firmware and the page disagree on the format', async () => {
  for (const [ver, format, want] of [
    ['4.0', 2, /^setMap: the device reports firmware 4\.0, which stores format-3 patterns, but its web UI built format-2 tooling/],
    // No `ver`: the message must not present the v3 default as something the device said.
    [undefined, 3, /^setMap: the device did not report a firmware version, so pbz assumed v3, which stores format-2 patterns, but its web UI built format-3 tooling/],
  ]) {
    await withFakeSocket(async (sock) => {
      const pb = new Pixelblaze('fake-host');
      pb._tooling = { format, normalizeMap };
      const setting = failed(pb.setMap('[[0,0],[1,1]]'));
      await sleep(20);
      sock().deliver(JSON.stringify({ name: 'spare', pixelCount: 2, mapperFit: 0, ver }));
      const e = await setting;
      assert.match(e.message, want);
      assert.match(e.message, /Nothing was sent/);
      assert.equal(binSent(sock()).length, 0);
      assert.ok(!jsonSent(sock()).some(m => 'savePixelMap' in m));
      pb.close();
    });
  }
});

test('getMap({coords}) cross-checks the format under its own name and does not claim anything was sent', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('[[0,0],[1,1]]');
  try {
    const pb = new Pixelblaze('fake-host');
    pb._tooling = { format: 2, normalizeMap };
    pb._firmware = V4;
    pb.getConfig = async () => ({ pixelCount: 2, mapperFit: 0 });
    const e = await failed(pb.getMap({ coords: true }));
    assert.match(e.message, /^getMap: the device reports firmware 4\.0, which stores format-3 patterns, but its web UI built format-2 tooling/);
    assert.doesNotMatch(e.message, /sent/);
  } finally { globalThis.fetch = realFetch; }
});

for (const [ver, frame] of [
  ['3.67', { activeProgramId: 'abc123' }],
  ['4.0', { activeProgramId: 'abc123', save: true }],
]) {
  test(`activate on ${ver}: a fresh instance reads the firmware first, then sends ${JSON.stringify(frame)}`, async () => {
    await withFakeSocket(async (sock) => {
      const reports = [];
      const pb = new Pixelblaze('fake-host', { onWriteLatency: (op, ms) => reports.push({ op, ms }) });
      const p = pb.activate('abc123');
      await sleep(20);
      sock().deliver(listChunk('abc123', 'Some Pattern'));
      await sleep(20);
      assert.deepEqual(jsonSent(sock()).at(-1), { getConfig: true }, 'the firmware read comes before the write');
      await sleep(150); // a slow getConfig: must not count as the write's latency
      sock().deliver(`{"name":"spare","ver":"${ver}"}`);
      sock().deliver('{"activeProgram":{"activeProgramId":"x"}}'); // getConfig's own second frame
      await sleep(30);
      assert.deepEqual(jsonSent(sock()).at(-1), frame);
      sock().deliver('{"activeProgram":{"activeProgramId":"abc123"}}');
      const hit = await p;
      assert.equal(hit.id, 'abc123');
      assert.equal(reports.length, 1);
      assert.ok(reports[0].ms < 100, `the getConfig read is excluded from the timed span, got ${reports[0].ms}ms`);
      pb.close();
    });
  });
}
