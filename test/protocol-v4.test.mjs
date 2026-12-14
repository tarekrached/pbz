// PBZ-PLAN.md Chunk 31 step 4 (D2, D5, D10): firmware v4's ack-gated binary
// send and the frame types v4 pushes on connect, driven through the real
// protocol.mjs with an injected fake socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, parseFirmwareVersion, CHUNK_BYTES } from '../lib/protocol.mjs';
import { makeQueues } from '../lib/queue.mjs';

class FakeWS {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.readyState = 0;
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; this.closed = true; this.onclose?.(); }
  deliver(data) { this.onmessage?.({ data }); }
}

function fakeConnect(idleMs = 10000) {
  let sock;
  const c = connect('fake', { idleMs, WebSocketImpl: class extends FakeWS { constructor(u) { super(u); sock = this; } } });
  return { c, get ws() { return sock; } };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const flags = (ws) => ws.sent.map(b => b[1]);

test('parseFirmwareVersion: major.minor with an optional suffix; missing or junk reads as v3', () => {
  assert.deepEqual(parseFirmwareVersion('3.67'), { major: 3, minor: 67, v4: false, ver: '3.67' });
  assert.deepEqual(parseFirmwareVersion('4.0h'), { major: 4, minor: 0, v4: true, ver: '4.0h' });
  assert.equal(parseFirmwareVersion('4.12').minor, 12);
  assert.deepEqual(parseFirmwareVersion('4'), { major: 4, minor: 0, v4: true, ver: '4' }, 'a bare major');
  assert.deepEqual(parseFirmwareVersion(4), { major: 4, minor: 0, v4: true, ver: 4 }, 'the number 4');
  assert.equal(parseFirmwareVersion(undefined).v4, false);
  assert.equal(parseFirmwareVersion(undefined).ver, null);
  assert.equal(parseFirmwareVersion('beta').v4, false);
});

test('gated send: each chunk waits for its ack before the next goes out', async () => {
  const { c, ws } = fakeConnect();
  await c.opened;
  const blob = Buffer.alloc(CHUNK_BYTES * 2 + 10, 7);
  const seen = [];
  const p = c.sendBinaryGated(blob, 1, { ackMs: 1000, onChunkSent: (i, n) => seen.push([i, n]) });
  await sleep(30);
  assert.equal(ws.sent.length, 1, 'chunk 2 must not go out before chunk 1 is acked');
  ws.deliver('{"ack":1}');
  await sleep(30);
  assert.equal(ws.sent.length, 2);
  ws.deliver('{"ack":1}');
  await sleep(30);
  assert.equal(ws.sent.length, 3);
  ws.deliver('{"ack":1,"saveProgramSourceFile":true}');
  const acks = await p;
  assert.deepEqual(acks, ['{"ack":1}', '{"ack":1}', '{"ack":1,"saveProgramSourceFile":true}']);
  assert.deepEqual(seen, [[1, 3], [2, 3], [3, 3]]);
  // Same framing as the v3 send: type byte, then first / middle / last flags.
  assert.deepEqual(ws.sent.map(b => b[0]), [1, 1, 1]);
  assert.deepEqual(flags(ws), [1 | 2, 2, 4]);
  assert.equal(Buffer.concat(ws.sent.map(b => b.subarray(2))).equals(blob), true);
  c.close();
});

test('gated send: an ack queued before a chunk went out does not count for it', async () => {
  const { c, ws } = fakeConnect();
  await c.opened;
  ws.deliver('{"ack":1}'); // a leftover from an earlier command
  const p = c.sendBinaryGated(Buffer.alloc(CHUNK_BYTES + 1), 3, { ackMs: 1000 });
  await sleep(30);
  assert.equal(ws.sent.length, 1, 'the stale ack must not release chunk 2');
  ws.deliver('{"ack":1}');
  await sleep(30);
  ws.deliver('{"ack":1}');
  await p;
  c.close();
});

test('gated send: a missing ack stops the transfer and says which chunk', async () => {
  const { c, ws } = fakeConnect();
  await c.opened;
  const p = c.sendBinaryGated(Buffer.alloc(CHUNK_BYTES * 2 + 1), 1, { ackMs: 80 });
  const err = await p.then(() => null, e => e);
  assert.match(err.message, /^no ack for chunk 1 of 3 \(frame type 1\)/);
  assert.equal(err.sent, 1, 'how far it got, for the caller\'s honesty');
  assert.equal(ws.sent.length, 1, 'nothing after the unacked chunk');
  c.close();
});

test('gated send: a missing ack on the LAST chunk is reported as that chunk', async () => {
  const { c, ws } = fakeConnect();
  await c.opened;
  const p = c.sendBinaryGated(Buffer.alloc(CHUNK_BYTES + 1), 1, { ackMs: 80 });
  await sleep(20);
  ws.deliver('{"ack":1}');
  const err = await p.then(() => null, e => e);
  assert.match(err.message, /^no ack for chunk 2 of 2/);
  assert.equal(err.sent, 2);
  c.close();
});

test('gated send: a transport death keeps the transport\'s own error', async () => {
  const { c, ws } = fakeConnect();
  await c.opened;
  const p = c.sendBinaryGated(Buffer.alloc(10), 8, { ackMs: 5000 });
  await sleep(20);
  ws.readyState = 3;
  ws.onclose?.({ code: 1006 });
  const err = await p.then(() => null, e => e);
  assert.match(err.message, /closed the connection mid-exchange \(code 1006\)/);
  assert.doesNotMatch(err.message, /no ack for chunk/);
});

test('gated send: a slow ack past the idle window does not get the socket closed under it', async () => {
  // The idle backstop is 10 s and a flash write can take 10 s to ack, so pbz
  // would hang up on its own transfer: the README's wedge hazard. Scaled down.
  const { c, ws } = fakeConnect(60);
  await c.opened;
  const p = c.sendBinaryGated(Buffer.alloc(CHUNK_BYTES + 1), 1, { ackMs: 1000 });
  await sleep(150); // well past idleMs, inside ackMs
  assert.equal(ws.closed, false, 'closed by our own idle timer mid-transfer');
  ws.deliver('{"ack":1}');
  await sleep(150);
  assert.equal(ws.closed, false);
  ws.deliver('{"ack":1}');
  await p;
  // ...and once the transfer is done, the backstop is back.
  await sleep(150);
  assert.equal(ws.closed, true, 'the idle backstop must still work after the send');
});

test('waitTextHeld: a held wait matches by predicate and outlives the idle window', async () => {
  const { c, ws } = fakeConnect(60);
  await c.opened;
  const m = c.mark();
  const p = c.waitTextHeld((t) => t.includes('"saveProgramSourceFile"'), 1000, m);
  ws.deliver('{"fps":30}');
  await sleep(150);
  assert.equal(ws.closed, false);
  ws.deliver('{"saveProgramSourceFile":true}');
  assert.equal(await p, '{"saveProgramSourceFile":true}');
  c.close();
});

test('unknown binary frame types (v4 pushes 9, 11-14 on connect) never answer a wait for another type', async () => {
  const q = makeQueues({ pollMs: 1 });
  for (const t of [9, 11, 12, 13, 14]) q.pushBinary(Buffer.from([t, 5, 0xaa]));
  assert.equal(await q.waitBinary(30, 7), null);
  assert.equal(await q.waitBinary(30, 6), null);
});

test('unknown binary frame types interleaved with a chunked read do not stall or corrupt it', async () => {
  const q = makeQueues({ pollMs: 1 });
  const p = q.collectChunks(7, { ms: 200 });
  q.pushBinary(Buffer.from([9, 5, 0xee]));
  q.pushBinary(Buffer.concat([Buffer.from([7, 1]), Buffer.from('a\tA\n')]));
  q.pushBinary(Buffer.from([11, 5, 0xee]));
  q.pushBinary(Buffer.from([12, 5, 0xee]));
  q.pushBinary(Buffer.concat([Buffer.from([7, 2]), Buffer.from('b\tB\n')]));
  q.pushBinary(Buffer.from([13, 5]));
  q.pushBinary(Buffer.from([14, 1, 2, 3]));
  q.pushBinary(Buffer.concat([Buffer.from([7, 4]), Buffer.from('c\tC\n')]));
  assert.equal((await p).toString(), 'a\tA\nb\tB\nc\tC\n');
});
