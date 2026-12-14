// A fake WebSocket and the global swap, shared by the tests that drive the
// real transport (protocol.mjs through Pixelblaze) without a device.
export class FakeWS {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.readyState = 0; // CONNECTING: Pixelblaze._getConn()'s reuse check reads this
    queueMicrotask(() => { this.readyState = 1 /* OPEN */; this.onopen?.(); });
  }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3 /* CLOSED */; this.closed = true; this.onclose?.(); }
  /** Simulate an inbound frame from the device. */
  deliver(data) { this.onmessage?.({ data }); }
}

// Swap the global WebSocket for the duration of `fn`, always restoring it
// afterward (even on failure) so no other test can observe the fake. `fn`
// gets a function for the newest socket, and the list of every socket made.
export async function withFakeSocket(fn) {
  const real = globalThis.WebSocket;
  const socks = [];
  globalThis.WebSocket = class extends FakeWS { constructor(u) { super(u); socks.push(this); } };
  try { return await fn(() => socks.at(-1), socks); } finally { globalThis.WebSocket = real; }
}
