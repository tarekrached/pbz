// class Pixelblaze — the importable API. Headless, browser-free, Python-free:
// it compiles patterns using the device's own extracted compiler (see
// lib/compiler.mjs) and speaks its WebSocket protocol (lib/protocol.mjs)
// directly. Takes a host; knows nothing about argv, --flags, or env vars —
// that resolution lives in pbz.mjs. Throws on error; callers (the CLI) decide
// how to report it.
//
// Concurrent WRITES on one instance are unsupported: acks carry no request
// id, so two in-flight writes on the shared connection can't be told apart —
// a reply meant for one can satisfy the other's wait. Serialize writes
// against a given instance yourself if you need more than one.
//
// Concurrent reads are only safe when they claim DIFFERENT frames. getInfo()'s
// own Promise.all relies on that (getConfig + getStatus + getPeers are
// disjoint), but getVars and getState both claim `{"vars"`, and getConfig and
// getState both claim `{"name"` and `{"activeProgram"`. The same overlap is
// what makes some reads unsafe alongside a WRITE: getConfig() and getState() each
// claim an `{"activeProgram"` frame, which save() and activate() need; ping()
// claims an `{"ack"`, which save()'s chunk accounting, setControls(),
// setConfig() and delete() all need; and samplePreview() purges type-5 frames
// and stops the preview stream a save() is mid-collection on. The reads that
// claim neither an ack nor an activeProgram frame — getStatus(), list(),
// getPeers(), getVars(), getSources(), getPreviewImg(), getMap() — are safe
// alongside anything. See PBZ-PLAN.md's item 15.
import zlib from 'node:zlib';
import dgram from 'node:dgram';
import { readFile, writeFile } from 'node:fs/promises';
import { fetchWebUI, fetchWebUIBytes, decodeWebUI, makeTooling, pageFormat } from './compiler.mjs';
import { buildPBP, stableId } from './pbp.mjs';
import { connect, sleep, makeWsId, CHUNK_BYTES, parseFirmwareVersion } from './protocol.mjs';
import { httpFetch } from './http.mjs';
import { PREVIEW_H, buildPreviewJPEG } from './preview.mjs';
import { evalMapSource, buildPixelMapFrame } from './map.mjs';
import { parseFileList, parseBackup, buildBackup, defaultBackupName, classifyForDefrag, hasPatternRecords, planRestore } from './backup.mjs';

// A write that goes unacknowledged is a FAILED write, not a quiet success.
// waitText resolves null on timeout, and discarding that made run/save/activate/
// setControls print "ok" after the device had dropped mid-command — the worst
// possible outcome for a tool that writes to hardware. Read methods already
// threw on null; these make writes agree with them.
async function expectText(c, prefix, after, what, ms = 3000) {
  const msg = await c.waitText(prefix, ms, after);
  if (!msg) throw new Error(`${what}: no ${prefix}…} response from device (timed out after ${ms}ms) — the command may not have taken effect`);
  return msg;
}
const expectAck = (c, after, what, ms) => expectText(c, '{"ack"', after, what, ms);

// PBZ-PLAN.md Chunk 30 (post-publish item 8). run() and save() change what the
// wall is showing on their FIRST step and only finish several steps later, so a
// failure in between leaves the device holding something nobody asked for. The
// errors said nothing about it: the reported case was a zero-frame save()
// complaining about thumbnails while the pattern it had just started was still
// rendering, unsaved and absent from `pbz list`.
//
// THE HONESTY RULE IS THE LINE ORDER. A `maybe-` state is assigned AFTER its
// send RETURNS, and a bare state AFTER the device's own ack. A reviewer can
// check that a claim is earned by looking at where the assignment sits, without
// reading the prose. What makes "the send returned" mean anything is
// protocol.mjs's `alive()`, which refuses on any socket that is not OPEN —
// without it the send would discard silently and return as if it had worked,
// and this whole rule would rest on nothing.
//
// Every claim in these messages was verified against real hardware; several are
// counter-intuitive and the chunk entry records what was measured.
const DEVICE_LEFT = {
  'maybe-paused': (_name, { host }) =>
    'loading a pattern pauses the device and nothing else in pbz resumes it, so the wall may be sitting frozen' +
    ` (\`pbz info --host=${shellQuote(host)}\` reads fps 0). Re-run this command, or activate a saved pattern,` +
    ' to resume rendering',
  // Two deliberate choices, both easy to "tidy" back into falsehoods. PAST
  // tense, because the transport error this appends to usually reads "it may
  // have rebooted" and a reboot falsifies a present-tense "IS live" in the same
  // breath as suggesting it. And it does NOT name its evidence: the state is
  // reached either by the resume ack or by the preview frames when that ack was
  // lost, so "(it acknowledged the resume)" would be false on the frames path.
  //
  // The one other way to be here is v4's `saveProgramSourceFile: false`, where
  // every chunk was sent and acked and the device then reported the write
  // failed. "Nothing reached flash" is not known then, and a re-save over an
  // existing id may have damaged the earlier copy, so that case says less.
  'running-unsaved': (_name, { host, saveRefused }) => saveRefused
    ? 'the compiled pattern WAS live on the device (it was confirmed rendering), but the device reported that the save failed.' +
      ' If this was a re-save over an existing id, the state of the earlier copy is unknown.' +
      ` \`pbz list --host=${shellQuote(host)}\` shows what is there`
    : 'the compiled pattern WAS live on the device (it was confirmed rendering), but nothing reached flash, so it' +
      ` is absent from \`pbz list --host=${shellQuote(host)}\` and does not survive a reboot — including one that may have just ended this connection`,
  // "A partial transfer commits nothing" was measured on v3 only. v4 writes
  // the record chunk by chunk under acks, so on v4 the note claims no more
  // than that retrying is safe.
  'maybe-saved': (name, { host, v4 }) =>
    (v4
      ? 'the pattern data was sent but its save was never confirmed, so it may or may not have landed.' +
        ` Re-running writes to the same entry either way, so simply retrying is safe — ${name} may`
      : 'the pattern data was sent but never acknowledged, so it may or may not have landed. A partial transfer' +
        ` commits nothing, and re-running writes to the same entry either way, so simply retrying is safe — ${name} may`) +
    ` already appear in \`pbz list --host=${shellQuote(host)}\` from an earlier save, so its presence there does not tell you` +
    ' this one landed',
  // Careful with this one: the obvious wording ("may revert to the previously
  // active pattern on reboot") is BACKWARDS on this firmware. Verified live
  // three times — the boot pointer follows the most recently SAVED pattern,
  // not the most recently activated one, so an unactivated save is likely to
  // be what boots, and a later `activate` of something else does not stick.
  // The command must carry --host (without it, advice printed during a
  // `--host=<spare>` save would change the actual wall) and must target the id
  // (`_resolveTarget` takes the first NAME match, and the spare really does
  // have two patterns called "Newfire"). Both interpolations are shell-quoted
  // because `import()` passes the `.epe`'s OWN id through as `opts.id`, so it
  // is not necessarily `stableId()` output.
  // The boot-pointer half is a v3 measurement. On v4 an activation persists
  // only when sent with save:true, which an unconfirmed one may not have been,
  // so the v4 wording says only that the active and boot pattern are unknown.
  'saved-maybe-inactive': (name, { host, id, v4 }) =>
    'it IS saved to the device (the write was acknowledged), but the activation was not confirmed. ' +
    (v4
      ? 'So it may not be the active pattern, nor the one a reboot comes back to.'
      : 'On this firmware a reboot boots whichever pattern was saved most recently rather than whichever was active, so' +
        ' this one is likely to come back as the default whether you wanted it or not.') +
    ` \`pbz activate` +
    ` --host=${shellQuote(host)} ${shellQuote(id)}\` settles it either way (the id, not ${name}: two saved` +
    ' patterns really can share a name)',
};

// A "paused AND saved" combination cannot occur, so do not add one: every
// save-side state is downstream of the preview frames, and frames prove the
// renderer is running, so an unconfirmed resume can only be `maybe-paused`.

// Annotates the error IN PLACE rather than wrapping it: Chunk 29 spent a whole
// pass making transport errors carry a real cause and a pointer at the recovery
// playbook, and flattening those into a new Error's message would throw away
// both the original object and its stack.
//
// The note goes on `message` because the CLI does `die(e.message)` and that is
// the consumer item 8 is written about; `device` rides along for the library
// half, where a fan-out caller (see examples/fan-out.mjs) needs to tell "left
// frozen" from "merely unsaved" without regexing prose. No `device` property
// at all means nothing was sent and the device was never touched.
//
// Deliberately never names the INVOKING verb: import() routes through save(),
// so "re-run `pbz save`" would be a lie for `pbz import`. Recovery verbs are
// fine, and naming them is house style.
function withDeviceState(e, state, { id, name, host, v4, saveRefused } = {}) {
  if (!state || !DEVICE_LEFT[state]) return e;
  // Only annotate a real, unannotated Error. A thrown string/null would take a
  // property assignment in strict mode and die, replacing the actual failure
  // with a TypeError pointing at this helper; a shared instance already
  // carrying `device` must not have a second call's state glued onto it.
  if (typeof e !== 'object' || e === null || e.device || typeof e.message !== 'string') return e;
  // ONE predicate, expressed once. Frozen, sealed, and read-only-`device` all
  // fail the same way — the assignment throws — so an `isExtensible` check in
  // the guard above would be a second spelling of this catch, and whichever ran
  // second would be unreachable. (It was: for two rounds the guard clause and
  // this catch traded places, and deleting either changed nothing observable.)
  // Handing back an unannotated error is the honest outcome: it reads as
  // "nothing was sent", which is wrong here, but inventing a TypeError about
  // this helper in place of the real failure is worse.
  try {
    e.device = id ? { state, id } : { state };
  } catch { return e; }
  // run() saves nothing, so it has neither a name nor an id. Only the two
  // save-side states interpolate a name; keep the fallback sane rather than
  // letting a bare `undefined` reach a user-facing string. Shell-quoted, not
  // JSON-quoted: this text ends up pasted into a shell, where a name
  // containing a backtick or $ in JSON quotes would EXECUTE.
  const label = name === undefined ? 'the pattern' : shellQuote(name);
  // Only the append is guarded, and only for one case the checks above cannot
  // catch: an extensible object whose `message` is a getter with no setter
  // (DOMException), where `+=` throws. Losing the prose is survivable; losing
  // the error it describes is not.
  try {
    e.message += ` — ${DEVICE_LEFT[state](label, { host, id, v4, saveRefused })}.`;
  } catch { /* unwritable message: the structured `device` above still carries it */ }
  return e;
}

// Single-quote for a POSIX shell: everything is literal inside single quotes,
// and an embedded quote is closed, escaped, reopened. `pbz activate` is a real
// command a user will paste, so JSON.stringify is the wrong tool — it escapes
// for a JS parser, and leaves backticks and $ live for the shell.
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// A key's value in a device text frame, or undefined when the frame lacks it.
// v4 reports a save's result as `saveProgramSourceFile: true|false` on an ack,
// so the frame is read by key rather than by substring: the value matters.
function frameKey(text, key) {
  try {
    const o = JSON.parse(text);
    return o !== null && typeof o === 'object' ? o[key] : undefined;
  } catch {
    // The v4 web UI tolerates NaN/Infinity in frames, which JSON.parse does not.
    const m = new RegExp(`"${key}"\\s*:\\s*(true|false)`).exec(text);
    return m ? m[1] === 'true' : undefined;
  }
}

// How long v4 save() waits for a frame carrying the save's result when the
// last chunk's ack did not carry it. The v4 web UI gives a whole save 30 s.
const SAVE_RESULT_MS = 15000;

// PBZ-PLAN.md Chunk 26: the four small-write paths timed for the write-
// latency watchdog (setConfig, delete, setControls, activate) get a LONGER
// ack timeout than expectText's 3s default. That default would mask the
// watchdog's own 3x-baseline warn arm once a baseline legitimately climbs
// past ~1s — a hard 3s throw would fire before the multiplier ever got room
// to react. 8s is a deliberate point on the incident's own scale: far past
// a healthy round trip, and far short of the degradation actually observed
// (small writes taking MINUTES as SPIFFS GC ground the board down) — and
// deliberately NOT protocol.mjs's own IDLE_CLOSE_MS (10s): the two timers
// racing at the same instant is exactly the coincidence a local review
// caught (the socket idling itself out right as the ack wait was about to
// time out on its own, for no reason tied to this constant). The floor/
// multiplier warn band effectively governs roughly a 2-8s range of real
// degradation; past 8s a hard throw here is the correct late-stage signal,
// not a false negative silently swallowed by an over-eager timeout.
const WRITE_ACK_TIMEOUT_MS = 8000;

// How long run() waits for the device's own status frame to confirm it is
// actually rendering. The device broadcasts one roughly every second and run()
// already spends ~2s getting here, so one has usually arrived already and this
// costs nothing; the budget only bites on a device that has gone quiet, which
// is the case worth waiting for.
const STATUS_CONFIRM_MS = 1200;

// setConfig/deleteProgram themselves never ack (verified live 2026-08-14,
// v3.67 — see PBZ-PLAN.md's Appendix). The ping-chase's ack IS the write's
// completion signal, so a timeout here means the device took the write but
// the follow-on ping never came back — a stalled device, not a dropped
// request — so the message names the disease this chunk exists to catch,
// rather than expectText's generic "no response" wording.
async function expectChaseAck(c, after, what) {
  const msg = await c.waitText('{"ack"', WRITE_ACK_TIMEOUT_MS, after);
  if (!msg) {
    throw new Error(`no ack within ${WRITE_ACK_TIMEOUT_MS / 1000}s after ${what} — device writes may be stalling (storage pressure?); check \`pbz info\`'s storage line`);
  }
  return msg;
}

export class Pixelblaze {
  /**
   * @param host Address or hostname.
   * @param opts.onWriteLatency Optional `(op, ms) => void` hook, invoked
   *   after each small write (setConfig, delete, setControls, activate)
   *   with the operation name and its post-connect write->ack time. This is
   *   a constructor option, not a class member — see lib/pixelblaze.d.mts's
   *   `PixelblazeOptions` and lib/latency.mjs's `makeWatchdog`, which is
   *   what the CLI wires here. A library caller with no interest in write
   *   latency can simply omit it. Exceptions thrown by it are swallowed
   *   (see _reportWriteLatency) — it can never fail the write it reports on.
   */
  constructor(host, opts = {}) {
    if (!host) throw new Error('Pixelblaze: host required');
    this.host = host;
    this._tooling = null; // lazy+cached: see compiler.mjs makeTooling
    this._firmware = null; // lazy+cached from getConfig().ver: see _getFirmware
    this._conn = null; // lazy-opened, reused across method calls (see _getConn)
    this._connecting = null; // in-flight open, so concurrent calls (e.g. getInfo's Promise.all) share one socket
    this._onWriteLatency = typeof opts.onWriteLatency === 'function' ? opts.onWriteLatency : null;
  }

  // Report one small-write op's timing to the onWriteLatency hook, if any.
  // Never lets a callback exception reach the caller — this is observability
  // riding along on a write, not part of the write's own success/failure.
  _reportWriteLatency(op, ms) {
    if (!this._onWriteLatency) return;
    try { this._onWriteLatency(op, ms); } catch { /* observability must never break a write */ }
  }

  // Await an ack-wait promise (setConfig/delete/setControls/activate all use
  // this); on timeout, quarantine the connection BEFORE rethrowing.
  //
  // Acks carry no request id (PBZ-PLAN.md Chunk 26 — this replaced an
  // earlier purgeText() attempt that turned out not to work: mark() already
  // excludes anything queued before it, a purge taken before mark() can't
  // reach an ack that arrives AFTER it, and worse, purging on every call
  // could steal a still-live ack out from under a genuinely concurrent
  // waiter). So a late ack from THIS abandoned write is otherwise fair game
  // to satisfy the NEXT call's wait on the same connection. Closing the
  // connection here means that late ack dies with the old socket instead of
  // lingering for anyone to (mis)claim — the next call reconnects fresh.
  // The device was already suspect (that's why we're here), so dropping the
  // connection costs nothing beyond a reconnect — same ethos as Chunk 20's
  // fail-fast. close() is wrapped so it can never mask the ORIGINAL timeout,
  // which is the error that actually matters to the caller.
  async _awaitAckOrQuarantine(promise) {
    try {
      return await promise;
    } catch (e) {
      this._quarantine();
      throw e;
    }
  }

  // Drop the connection so a late frame from an abandoned call dies with it.
  _quarantine() {
    try { this.close(); } catch { /* the original error is the real one; this is best-effort cleanup */ }
  }

  // Poll until the device answers a ping again — used by defrag() after
  // restoreBackup()'s own POST /reboot, which only sends the request and
  // does not wait for the device to come back.
  //
  // close() FIRST: whatever this._conn was pointing at is untrustworthy the
  // instant a reboot has been requested against it — a reboot always drops
  // the connection, and even in some edge case where the socket's own
  // readyState still looked reusable to _getConn(), a fresh reconnect is the
  // only accurate signal for "has the device actually come back", which is
  // the entire point of this method. Every ping() failure reconnects fresh
  // (ping() -> _getConn()), so a device that never even starts accepting
  // connections again surfaces here as a timeout, not a hang.
  //
  // SLEEPS BEFORE EVERY ATTEMPT, INCLUDING THE VERY FIRST, AND REQUIRES TWO
  // CONSECUTIVE SUCCESSFUL PINGS before returning — found in review, not
  // hypothetical: reboot()'s own `POST /reboot` returns as soon as the ESP32
  // ACKs the HTTP request, well before the device has actually restarted, so
  // pinging immediately can land in that pre-restart window and falsely
  // succeed against the OLD, not-yet-rebooted device — which would make
  // defrag()'s own post-restore list()/getStatus() verify silently check
  // pre-reboot state instead of post-restore state. A single success isn't
  // proof either: the device could answer once in that same window and then
  // actually drop a moment later for the real restart. So this sleeps pollMs
  // before the first attempt (not just between retries) and requires the
  // ping to succeed twice IN A ROW — any failure in between resets the count
  // to zero, a lone success does not return.
  //
  // CADENCE MATH, so live tuning of timeoutMs/pollMs reads this correctly: a
  // FAILED ping can cost up to protocol.mjs's own ~5s open timeout, plus (if
  // the socket opens but the write never acks) ping()'s own ~3s wait — call
  // it up to ~8s for one failed attempt, NOT pollMs. pollMs only governs the
  // gaps between successes (the settle before the first attempt, and the
  // wait before the confirming second ping) — it does not govern the failure
  // retry interval, which rides on protocol.mjs's own timeouts instead. At
  // the defaults (timeoutMs=45000, pollMs=1000) that's roughly 5-6 real
  // attempts before the deadline, not 45 — and because the deadline is only
  // checked BETWEEN attempts (after each sleep), a run can overshoot it by
  // up to one attempt's own cost (~53s here), not stop exactly at 45000ms.
  //
  // `_`-prefixed: internal, exempt from the pixelblaze.d.mts member-set
  // guard (test/types.test.mjs walks only the non-`_` prototype members).
  // Timeout/poll constants are provisional — this session verified them only
  // hermetically with injected fakes; tuning them against the real device's
  // actual post-reboot recovery time is the orchestrator's live-acceptance
  // job, not this one's.
  async _waitForReboot(timeoutMs = 45000, pollMs = 1000) {
    this.close();
    const deadline = Date.now() + timeoutMs;
    let lastErr;
    let consecutive = 0;
    while (true) {
      await sleep(pollMs);
      if (Date.now() >= deadline) break;
      try {
        await this.ping();
        consecutive++;
        if (consecutive >= 2) return;
      } catch (e) {
        lastErr = e;
        consecutive = 0;
      }
    }
    throw new Error(`device did not respond to ping twice in a row within ${timeoutMs}ms (last error: ${lastErr?.message ?? 'none'})`);
  }

  // One reusable connection per instance instead of one-per-method-call
  // (PBZ-PLAN.md Chunk 20 — a multi-step script opening a socket per call
  // choked the device's small lwIP socket table). Lazy-open on first use;
  // concurrent callers await the same in-flight open rather than racing to
  // each open their own. Call close() when done with the instance.
  async _getConn() {
    // readyState alone is not enough: a connection can be recorded dead (see
    // protocol.mjs `die`) while its socket is still reported OPEN, and reusing
    // one means every later call rethrows the same stale error forever instead
    // of reconnecting. Real undici drives readyState to CLOSED before the error
    // event lands, so this is belt-and-braces there — but an injected
    // WebSocketImpl (which is exactly what the tests use) can sit in that state.
    if (this._conn && !this._conn.dead() && this._conn.ws.readyState === 1 /* OPEN */) return this._conn;
    if (!this._connecting) {
      this._connecting = (async () => {
        const c = connect(this.host);
        await c.opened;
        this._conn = c;
        return c;
      })().finally(() => { this._connecting = null; });
    }
    return this._connecting;
  }

  /**
   * Close the shared connection, if open. Safe to call even if never opened.
   */
  close() {
    if (this._conn) { this._conn.close(); this._conn = null; }
  }

  // The device's firmware, read once (getConfig caches it). It decides the
  // websocket-side behaviour: ack-gated binary sends and activate's `save` key
  // on v4. The tooling is decided by the page; this is the device's own word.
  async _getFirmware() {
    if (!this._firmware) await this.getConfig();
    return this._firmware ?? (this._firmware = parseFirmwareVersion(undefined));
  }

  // save(), run() and setMap() send what the device has to load, so the
  // device's firmware and the page's tooling must agree on the format before
  // anything goes out. A missing `ver` reads as v3, and this is what catches a
  // v4 page behind it; the message then says the version is unknown rather than
  // stating the v3 default as fact.
  async _firmwareMatchingTooling(what, { reads = false } = {}) {
    const fw = await this._getFirmware();
    const format = this._tooling?.format;
    const want = fw.v4 ? 3 : 2;
    if (format !== want) {
      const reported = fw.ver == null
        ? 'the device did not report a firmware version, so pbz assumed v3, which stores format-2 patterns,'
        : `the device reports firmware ${fw.ver}, which stores format-${want} patterns,`;
      throw new Error(
        `${what}: ${reported} but its web UI built format-${format} tooling — ` +
        (reads ? 'refusing to decode with tooling that may not match.' : 'refusing to send what it may not be able to run. Nothing was sent.'));
    }
    return fw;
  }

  // A v4 binary send, quarantined on failure: after a missing chunk ack, a
  // late one must not satisfy the next wait on this connection.
  // `_chunkAckMs` is unset in use (protocol.mjs's CHUNK_ACK_MS applies); tests
  // seed it so a missing ack does not cost them 15 s.
  _sendGated(c, blob, type, opts = {}) {
    return this._awaitAckOrQuarantine(c.sendBinaryGated(blob, type, { ackMs: this._chunkAckMs, ...opts }));
  }

  /**
   * Fetch + build the compiler/LZString/mapper tooling from this device's web UI, once.
   * Which firmware's tooling is decided by the page itself (compiler.mjs pageFormat).
   */
  async loadTooling() {
    if (this._tooling) return this._tooling;
    this._tooling = makeTooling(await fetchWebUI(this.host));
    return this._tooling;
  }

  /**
   * Compile source locally (nothing sent to the device) -> {program, bytecode, format}.
   */
  async compile(source) {
    const tooling = await this.loadTooling();
    const { program, bytecode } = tooling.build(source);
    return { program, bytecode, format: tooling.format };
  }

  /**
   * Compile + push live — replaces the running program instantly, NOT saved.
   */
  async run(source) {
    const { program, bytecode } = await this.compile(source);
    const fw = await this._firmwareMatchingTooling('run');
    const c = await this._getConn();
    const crc = zlib.crc32(bytecode) >>> 0;
    // Same pause window as save(), and that is the ONLY state run() can leave:
    // its contract is "live, not saved", so once the resume is acked the device
    // is in exactly the state the caller asked for, and there is nothing after
    // that which can throw. See withDeviceState for the line-order rule.
    let left = null;
    try {
      let m = c.mark();
      c.json({ pause: true, setCode: { size: bytecode.length, crc, name: '', id: makeWsId() } });
      left = 'maybe-paused'; // after the send: it throws before sending on a dead connection
      await expectAck(c, m, 'run: setCode');
      if (fw.v4) await this._sendGated(c, bytecode, 3);
      else c.sendBytecode(bytecode, 3);
      await sleep(300);
      m = c.mark();
      c.json({ setControls: {} });
      if (fw.v4) {
        // v4 takes one frame at a time (its web UI holds the resume until
        // setControls is acked), which also gives the resume an ack of its own.
        await expectAck(c, m, 'run: setControls');
        m = c.mark();
        c.json({ pause: false });
      } else {
        c.json({ pause: false });
        // This claims setControls' ack, NOT the resume's — two commands, two
        // independent acks, oldest-first. It says nothing about the pause.
        await expectAck(c, m, 'run: resume');
      }
      // The resume's own ack. Swallowed on a transport death, because that
      // claim exists only to protect a FUTURE call on this connection and a
      // dead one has none. But its ABSENCE is not nothing: without it the
      // device may still be paused, and returning success then is how `pbz run`
      // printed "ok (live, not saved)" over a frozen wall.
      // NOT swallowed with .catch(): a transport death here must keep
      // protocol.mjs's own error, which names the device, the close code and
      // the recovery playbook. Replacing it with the generic message below
      // would undo Chunk 29 on this path. Only a genuine timeout — the wait
      // resolving null — earns the generic one.
      //
      // And unlike save(), this DOES throw on a null: run() ends here, so the
      // ack is the only evidence it will ever have about the pause. save() can
      // afford to wait for the preview frames, which are proof.
      // Claim the pair's second ack so it cannot answer a later wait. Its
      // ARRIVAL proves nothing: acks carry no request id, and the multi-chunk
      // bytecode send above is acked frame-by-frame, so a straggler is
      // indistinguishable from the resume's own. A fuzz run used exactly that
      // to make this method RETURN SUCCESS over a frozen wall — `pbz run`
      // printing "ok (live, not saved)" at a dark room, which is the false
      // success this whole chunk exists to remove.
      const resumeAck = await c.waitText('{"ack"', 1000, m);
      // So confirm with something that cannot be mistaken for anything else:
      // the device's own unsolicited status frame, which it broadcasts about
      // once a second. `fps > 0` is rendering; `fps 0` is the frozen wall, and
      // is positive evidence rather than an absence.
      const status = await c.waitText('{"fps"', STATUS_CONFIRM_MS, m);
      const fps = status ? JSON.parse(status).fps : null;
      if (fps === 0) {
        throw new Error('run: the device reports fps 0 after the resume, so the pattern is loaded but not rendering');
      }
      if (!resumeAck && fps === null) {
        // No ack and no status frame: nothing says this worked.
        throw new Error('run: the device neither acknowledged the resume nor reported rendering, so the pattern may be loaded but not running');
      }
      left = null; // rendering, or at least nothing says otherwise
      await sleep(150);
      return { program, bytecode };
    } catch (e) {
      throw withDeviceState(e, left, { host: this.host, v4: fw.v4 });
    }
  }

  /**
   * Sample `n` live preview frames off whatever pattern is currently
   * running — the same binary type-5 stream save() captures for thumbnails —
   * without touching it. Frames are raw wire bytes: 1-byte header +
   * pixelCount x [r,g,b], PRE-brightness and PRE-W-extraction (verified live,
   * PBZ-PLAN.md Chunk 12) — callers apply both (see lib/power.mjs estimateDraw).
   */
  async samplePreview(n = 30) {
    const c = await this._getConn();
    const frames = await c.collectFrames(n);
    return frames;
  }

  /**
   * Compile + save to the device's pattern list AND activate it. `opts.id`
   * should be a stableId() derived from the source's identity (e.g. the file
   * basename) so re-saving updates the same entry instead of piling up
   * duplicates; falls back to deriving one from `name` if omitted.
   */
  async save(source, name, opts = {}) {
    const id = opts.id || stableId(name);
    const { lz, format } = await this.loadTooling();
    const { program, bytecode } = await this.compile(source);
    const fw = await this._firmwareMatchingTooling('save');
    const c = await this._getConn();
    // Run it live first so the device renders it, then grab preview frames for the thumbnail.
    const crc = zlib.crc32(bytecode) >>> 0;
    // What the device is left holding if we throw from here on. `maybe-` states
    // are assigned after their send RETURNS, bare ones after the device's ack —
    // see withDeviceState. Nothing above this line has touched the wall.
    let left = null;
    let saveRefused = false; // v4: the device itself reported the save failed
    try {
      let m = c.mark();
      // AFTER the send, not before: Chunk 29 made json()/sendBytecode() throw
      // synchronously on a dead connection, before a byte moves, and the
      // documented contract is that no `device` property means nothing was
      // sent. These sends have no `await` in them, so returning means the
      // bytes reached the socket.
      c.json({ pause: true, setCode: { size: bytecode.length, crc, name: '', id: makeWsId() } });
      left = 'maybe-paused';
      await expectAck(c, m, 'save: setCode');
      if (fw.v4) await this._sendGated(c, bytecode, 3);
      else c.sendBytecode(bytecode, 3);
      await sleep(300);
      m = c.mark();
      c.json({ setControls: {} });
      if (fw.v4) {
        // One frame at a time on v4, as in run(). The resume's ack is then
        // its own, but this method still promotes only on preview frames.
        await expectAck(c, m, 'save: setControls');
        m = c.mark();
        c.json({ pause: false });
      } else {
        c.json({ pause: false });
        // Still `maybe-paused` until this ack lands: the resume was sent and not
        // answered, so the device may equally well be paused or running. Advancing
        // here would be the easiest over-claim in the method to write by accident.
        // TWO commands went out and each acks on its own, so this claims the
        // OLDEST ack after `m` — which is setControls', NOT the resume's. It
        // proves the device is alive and processing; it proves nothing about the
        // pause. Advancing here was this chunk's own honesty rule inverted, and
        // it made the zero-frame error (item 8's case) answer its own "Is the
        // pattern rendering?" with a confident yes over a frozen wall.
        await expectAck(c, m, 'save: resume');
      }
      // Claim the pair's second ack so it cannot answer a LATER wait — but do
      // NOT read it as evidence of anything. Acks carry no request id, and the
      // multi-chunk sendBytecode above is itself acked frame-by-frame, so on a
      // board slow enough to matter those stragglers land after this mark and
      // get counted here. A fuzz run over the whole failure space caught it:
      // one unmatched ack bought `running-unsaved` outright, and the zero-frame
      // error below then answered its own "Is the pattern rendering?" with "it
      // was confirmed rendering" over a frozen wall — item 8's original bug,
      // through a different door. The preview frames are unambiguous and arrive
      // moments later, so this method waits for those and never promotes on an
      // ack it cannot identify.
      await c.waitText('{"ack"', 1000, m);
      await sleep(200);
      const frames = await c.collectFrames(PREVIEW_H);
      // preview.mjs's own header: the web UI errors out and drops to /?min on a
      // pattern whose preview is missing. Saving one anyway would produce exactly
      // the broken entry this code path exists to avoid. This is item 8's own
      // reported case, and `left` is what makes it actionable.
      if (!frames.length) {
        // Zero frames has two opposite causes, both measured live, and the
        // device itself can tell them apart. Either the wall really is frozen
        // (a lost resume), or it is rendering fine and a CONCURRENT READER took
        // the stream — `samplePreview()`'s teardown sends `sendUpdates:false`
        // and purges type-5 frames, which was reproduced against real hardware
        // stopping a save's collection mid-flight. Ask for the device's own
        // status frame: fps is unambiguous where the frame count is not.
        const status = await c.waitText('{"fps"', STATUS_CONFIRM_MS, m);
        const fps = status ? JSON.parse(status).fps : null;
        if (fps > 0) left = 'running-unsaved'; // rendering; the stream just was not ours
        throw new Error(
          'save: device sent no preview frames, so the thumbnail would be empty — the web UI rejects patterns saved that way.' +
          (fps > 0
            ? ' The device reports it IS rendering, so something else on this connection likely took the preview stream — a concurrent read (`samplePreview`, `pbz power`) will do it. Retry with nothing else talking to the device.'
            : ' Is the pattern rendering?')
        );
      }
      // Frames arriving are DIRECT evidence the renderer is running — better
      // evidence than the resume ack, which only says the command was received.
      // Verified live 2026-08-16: a rendering device returned 10 frames at once
      // and a PAUSED one returned 0 in 4s, so the inference holds in both
      // directions. A lost ack is forgiven the moment the device draws.
      if (left === 'maybe-paused') left = 'running-unsaved';
      const jpeg = buildPreviewJPEG(frames);
      // Save the PBP (with preview) and activate it.
      const pbp = buildPBP(name, source, bytecode, lz, jpeg, { version: format });
      m = c.mark();
      const blob = Buffer.concat([Buffer.from(id, 'ascii'), pbp]); // built BEFORE the cursor moves
      if (fw.v4) {
        // A partial transfer committing nothing is a v3 measurement, so on v4
        // the first chunk on the socket is already maybe-saved.
        const acks = await this._sendGated(c, blob, 1, { onChunkSent: () => { left = 'maybe-saved'; } });
        let result;
        for (const a of acks) if (frameKey(a, 'saveProgramSourceFile') !== undefined) result = frameKey(a, 'saveProgramSourceFile');
        if (result === undefined) {
          // Not on the last ack: wait for a later frame that carries it, as the
          // web UI and pixelblaze-client both do.
          const f = await c.waitTextHeld((t) => frameKey(t, 'saveProgramSourceFile') !== undefined, SAVE_RESULT_MS, m);
          result = f === null ? undefined : frameKey(f, 'saveProgramSourceFile');
        }
        if (result === false) {
          left = 'running-unsaved';
          saveRefused = true;
          throw new Error('save: the device reported that the save failed (saveProgramSourceFile: false)');
        }
        if (result !== true) {
          // A late result frame must not satisfy a later call's wait. `left`
          // stays maybe-saved: the chunks were acked, the save never confirmed.
          this._quarantine();
          throw new Error(`save: every chunk was acknowledged, but the device never reported the save's result (no saveProgramSourceFile within ${SAVE_RESULT_MS / 1000}s)`);
        }
        left = 'saved-maybe-inactive';
      } else {
        c.sendBytecode(blob, 1);                                     // putSourceCode
        left = 'maybe-saved';                                        // returned, so every chunk is on the socket
        // The device acks EVERY binary frame, and only the LAST one carries
        // `saveProgramSourceFile` — verified live 2026-08-16 on a 4-chunk write
        // (acks at 41/67/94ms plain, then 126ms marked). Claiming the first
        // `{"ack"` after the mark would advance the cursor on chunk 1 of N, so on
        // a board slow enough to matter we would report a completed flash write
        // while the transfer was still in flight. Claim acks until the marked one.
        const expectedAcks = Math.max(1, Math.ceil(blob.length / CHUNK_BYTES));
        // The FIRST ack is required — its absence means the write went nowhere,
        // which is the fail-loud this method has always had. The rest are
        // best-effort: a firmware that sends fewer acks than chunks, or that
        // never sends the marker, must leave us UNDER-claiming at `maybe-saved`,
        // not turning a flash write that actually landed into a hard failure.
        let frame = await expectAck(c, m, 'save: putSourceCode');
        for (let i = 1; !frame.includes('saveProgramSourceFile') && i < expectedAcks; i++) {
          const next = await c.waitText('{"ack"', 3000, m);
          if (!next) break; // fewer acks than chunks: stay at maybe-saved
          frame = next;
        }
        if (frame.includes('saveProgramSourceFile')) left = 'saved-maybe-inactive';
      }
      await sleep(200);
      m = c.mark();
      c.json(fw.v4 ? { activeProgramId: id, save: true } : { activeProgramId: id }); // activate it (v4 persists it only with save)
      await expectText(c, '{"activeProgram"', m, 'save: activate');
      await sleep(150);
      return { id, program, bytecode, frames: frames.length, rawFrames: frames, previewBytes: jpeg.length };
    } catch (e) {
      throw withDeviceState(e, left, { id, name, host: this.host, v4: fw.v4, saveRefused });
    }
  }

  /**
   * List saved patterns -> [{id, name}].
   */
  async list() {
    const c = await this._getConn();
    const m = c.mark();
    c.json({ listPrograms: true });
    // Chunked binary (type 7), terminated by the framing's own last-chunk flag.
    const buf = await c.collectChunks(7, { after: m });
    return buf.toString('utf8').split('\n').filter(Boolean).map(l => { const [id, ...n] = l.split('\t'); return { id, name: n.join('\t') }; });
  }

  // Resolve `target` (an id or a name, case-insensitive) to a {id, name} row.
  async _resolveTarget(target) {
    const rows = await this.list();
    const hit = rows.find(r => r.id === target) || rows.find(r => r.name.toLowerCase() === target.toLowerCase());
    if (!hit) throw new Error(`no pattern matching "${target}" (try: list)`);
    return hit;
  }

  /**
   * Switch the active pattern. `target` may be an id or a name (case-insensitive).
   * On firmware v4 the choice persists across a reboot; on v3 it does not (the
   * boot pattern there is the most recently saved one). A fresh instance reads
   * the firmware version first, with one getConfig.
   *
   * Timed for the write-latency watchdog (PBZ-PLAN.md Chunk 26): the clock
   * starts AFTER the target is resolved (list()'s own binary read is
   * payload-scaling, not a small write, and is excluded on purpose) and the
   * connection is open — right before the write is sent — and stops at the
   * device's ack. A slow list() or a cold connection open never counts
   * against the baseline; only the actual post-connect write round trip does.
   *
   * On a timeout, the connection is quarantined before the error is thrown
   * — see `_awaitAckOrQuarantine`'s comment for why.
   */
  async activate(target) {
    const hit = await this._resolveTarget(target);
    const fw = await this._getFirmware(); // before t0: a first getConfig is not the write being timed
    const c = await this._getConn();
    const t0 = Date.now();
    const m = c.mark();
    // v4 keeps the choice across a reboot only with save:true, which is what
    // its web UI sends. v3's frame is unchanged: there, the boot pointer
    // follows the most recent save, and this does not make it stick.
    c.json(fw.v4 ? { activeProgramId: hit.id, save: true } : { activeProgramId: hit.id });
    await this._awaitAckOrQuarantine(expectText(c, '{"activeProgram"', m, 'activate', WRITE_ACK_TIMEOUT_MS));
    this._reportWriteLatency('activate', Date.now() - t0);
    await sleep(120);
    return hit;
  }

  /**
   * Delete a saved pattern. `deleteProgram` itself is fire-and-forget — the
   * device never acks it (matches the web UI's own handler, and verified
   * live 2026-08-14 on v3.67: no ack within 1.5s). PBZ-PLAN.md Chunk 26
   * ping-chases it instead of the old blind sleep(150): a `{"ping":true}`
   * sent right after, on the same connection, only acks once the device has
   * FIFO-processed the delete ahead of it (153ms observed, vs 13-84ms for a
   * bare ping) — a real completion signal, not a guessed delay. This is a
   * deliberate behavior change: delete() previously could not fail after
   * send; a dead or GC-grinding board now makes this throw instead of
   * silently "succeeding" (after WRITE_ACK_TIMEOUT_MS — see expectChaseAck).
   * On a timeout the connection is also quarantined before the error is
   * thrown — see `_awaitAckOrQuarantine`'s comment for why.
   *
   * Timed for the write-latency watchdog: the clock starts right before the
   * deleteProgram send (target already resolved, connection already open —
   * list()'s own binary read is excluded, it's payload-scaling, not a small
   * write) and stops when the chased ping's ack arrives, so the reported
   * span is exactly this write's own post-connect round trip.
   */
  async delete(target) {
    const hit = await this._resolveTarget(target);
    const c = await this._getConn();
    const t0 = Date.now();
    const m = c.mark();
    c.json({ deleteProgram: hit.id });
    c.json({ ping: true });
    await this._awaitAckOrQuarantine(expectChaseAck(c, m, 'delete'));
    this._reportWriteLatency('delete', Date.now() - t0);
    return hit;
  }

  /**
   * Fetch a saved pattern's source -> {main: "<source>", blockly?: ...}. Binary
   * SOURCESDATA frames (type 6), LZString-compressed JSON — the same two-step
   * fetch the web UI's Export button makes.
   */
  async getSources(id) {
    const { lzDecompress } = await this.loadTooling();
    const c = await this._getConn();
    const m = c.mark();
    c.json({ getSources: id });
    const buf = await c.collectChunks(6, { after: m });
    if (!buf.length) throw new Error(`getSources: device returned no source for ${id}`);
    const json = lzDecompress(buf);
    if (!json) throw new Error(`getSources: could not decompress the source blob for ${id} (${buf.length} bytes)`);
    return JSON.parse(json);
  }

  /**
   * Fetch a saved pattern's thumbnail jpeg. Binary THUMBNAILJPG frames (type 4):
   * 2-byte frame header + 17-byte id + jpeg chunk.
   */
  async getPreviewImg(id) {
    const c = await this._getConn();
    const m = c.mark();
    c.json({ getPreviewImg: id });
    // type-4 frames carry a 17-byte ascii id after the 2-byte frame header
    return c.collectChunks(4, { after: m, headerBytes: 19 });
  }

  /**
   * Export a saved pattern to a .epe file: {name, id, sources, preview(base64)} —
   * byte-for-byte the same shape the web UI's Export/Download button writes.
   */
  async export(target, file) {
    const hit = await this._resolveTarget(target);
    const [sources, jpeg] = await Promise.all([this.getSources(hit.id), this.getPreviewImg(hit.id)]);
    const epe = { name: hit.name, id: hit.id, sources, preview: jpeg.toString('base64') };
    const outFile = file || `${hit.name}.epe`;
    await writeFile(outFile, JSON.stringify(epe, null, 2));
    return { file: outFile, epe };
  }

  /**
   * Import a .epe file: recompile its source locally (our compiler, so it always
   * matches firmware) and save it, reusing the original id so it lands back in
   * the same slot rather than piling up a duplicate.
   */
  async import(file) {
    const epe = JSON.parse(await readFile(file, 'utf8'));
    const source = epe.sources?.main;
    if (!source) throw new Error(`${file}: missing sources.main`);
    return this.save(source, epe.name, { id: epe.id });
  }

  /**
   * Active pattern's current vars + controls.
   */
  async getState() {
    const c = await this._getConn();
    const m = c.mark();
    c.json({ getVars: true });
    c.json({ getConfig: true });
    const varsMsg = await c.waitText('{"vars"', 3000, m);
    const apMsg = await c.waitText('{"activeProgram"', 3000, m);
    // {getConfig:true} also produces the flat settings frame. Leaving it queued
    // is what made a LATER getConfig() splice this stale one and report
    // pre-change values — claim it here so it can never answer a future call.
    // Swallowed on a dead connection: there is no future call to protect (the
    // next one reconnects), and throwing here would discard the state we have
    // already read and parsed.
    await c.waitText('{"name"', 1000, m).catch(() => null);
    const vars = varsMsg ? JSON.parse(varsMsg).vars : {};
    const ap = apMsg ? JSON.parse(apMsg).activeProgram : {};
    return { vars, name: ap.name, id: ap.activeProgramId, controls: ap.controls || {} };
  }

  /**
   * Active pattern's exported `export var` values (distinct from setControls,
   * which drives UI sliders/toggles — this pokes the underlying pattern
   * variables directly). Wire field name intact (read-method layering).
   */
  async getVars() {
    const c = await this._getConn();
    const m = c.mark();
    c.json({ getVars: true });
    const msg = await c.waitText('{"vars"', 3000, m);
    if (!msg) throw new Error('getVars: no response from device');
    return JSON.parse(msg).vars;
  }

  /**
   * Set one or more exported pattern variables live. No ack for this message
   * (matches the web UI's own client); fires and settles. The one way it can
   * now fail is a dead connection (Chunk 29): `send()` on a closed socket is a
   * silent no-op, so this used to report success for a write that went
   * nowhere. It throws there instead.
   */
  async setVars(obj) {
    const c = await this._getConn();
    c.json({ setVars: obj });
    await sleep(120);
    return obj;
  }

  /**
   * Tune the active pattern's controls live (slider values 0..1, toggles 0/1).
   *
   * Timed for the write-latency watchdog: the clock starts right before the
   * send (connection already open) and stops at the device's ack. On a
   * timeout the connection is quarantined before the error is thrown — see
   * `_awaitAckOrQuarantine`'s comment for why.
   */
  async setControls(controls) {
    const c = await this._getConn();
    const t0 = Date.now();
    const m = c.mark();
    c.json({ setControls: controls, save: false });
    await this._awaitAckOrQuarantine(expectAck(c, m, 'setControls', WRITE_ACK_TIMEOUT_MS));
    this._reportWriteLatency('setControls', Date.now() - t0);
    await sleep(120);
  }

  /**
   * Global brightness (0..1, firmware step .005). Ephemeral unless opts.save —
   * matches the web UI slider, which only persists on release. No ack is sent
   * for this message (confirmed against the web UI's own client), so this
   * just fires and settles — except against a dead connection, which throws
   * rather than silently succeeding (Chunk 29).
   */
  async setBrightness(value, opts = {}) {
    const brightness = Math.max(0, Math.min(1, value));
    const c = await this._getConn();
    c.json({ brightness, save: !!opts.save });
    await sleep(120);
    return brightness;
  }

  /**
   * Firmware brightness ceiling, 0..100 (percent, not 0..1 — key is
   * maxBrightness). Always persisted: this is the power-safety cap
   * (see README "Power") — it clamps hardware output regardless of
   * pattern/slider, the actual guard against the ~273W all-four ceiling.
   */
  async setMaxBrightness(pct) {
    const maxBrightness = Math.max(0, Math.min(100, pct));
    const c = await this._getConn();
    c.json({ maxBrightness, save: true });
    await sleep(120);
    return maxBrightness;
  }

  /**
   * Device + LED settings (name, pixelCount, colorOrder, ledType, dataSpeed,
   * cpuSpeed, sequenceTimer, autoOff*, timezone, discoveryEnable, …), plus
   * brightness/maxBrightness. The response has no wrapper key — it's a flat
   * settings object; '{"name"' is its distinctive lead field (device name is
   * always first), used the same way other messages are matched by prefix.
   */
  async getConfig() {
    const c = await this._getConn();
    const m = c.mark();
    c.json({ getConfig: true });
    const msg = await c.waitText('{"name"', 3000, m);
    if (!msg) throw new Error('getConfig: no response from device');
    // The same request also emits the active-program frame. Claim it, or a
    // later activate() would match this stale one and report success without
    // the device having done anything.
    // Swallowed on a dead connection, same as getState's sibling claim: the
    // config in `msg` is already read and parsed, and getInfo/getMap/setMap/
    // saveBackup/defrag all depend on this returning it.
    await c.waitText('{"activeProgram"', 1000, m).catch(() => null);
    const cfg = JSON.parse(msg);
    if (!this._firmware) this._firmware = parseFirmwareVersion(cfg.ver);
    return cfg;
  }

  /**
   * Sequencer mode: 0 Off, 1 ShuffleAll, 2 Playlist. Persists immediately —
   * no `save` key (matches the web UI's own settings-panel send, same as
   * setConfig).
   */
  async setSequencerMode(mode) {
    const sequencerMode = mode;
    const c = await this._getConn();
    c.json({ sequencerMode });
    await sleep(150);
    return sequencerMode;
  }

  /**
   * Pause/resume the playlist auto-advance timer without leaving Playlist
   * mode (independent of sequencerMode) — the web UI play/pause button.
   * No ack for this message (matches the web UI's own client); fires and
   * settles. Readable back via getConfig().runSequencer.
   *
   * The settle is 350ms rather than the 150ms the other fire-and-forget
   * senders use: with no ack there is nothing to synchronise on, and a caller
   * reading the state straight back was observed getting the STALE value on
   * firmware v3.67. It did not reproduce on v3.51, but the failure is a
   * silently-wrong read rather than an error, and 200ms on a method nobody
   * calls in a loop is the cheaper side of that trade.
   */
  async setSequencerState(run) {
    const c = await this._getConn();
    c.json({ runSequencer: !!run });
    await sleep(350);
    return !!run;
  }

  /**
   * Advance the sequencer to the next pattern immediately. No ack.
   */
  async nextPattern() {
    const c = await this._getConn();
    c.json({ nextProgram: true });
    await sleep(150);
  }

  /**
   * The shared `_defaultplaylist_`. Wire field names intact (read-method
   * layering): {position, id, ms, remainingMs, items:[{id, ms}]}.
   */
  async getPlaylist() {
    const c = await this._getConn();
    const m = c.mark();
    c.json({ getPlaylist: '_defaultplaylist_' });
    const msg = await c.waitText('{"playlist"', 3000, m);
    if (!msg) throw new Error('getPlaylist: no response from device');
    return JSON.parse(msg).playlist;
  }

  /**
   * Replace the playlist's items ([{id, ms}, …]) and persist — mirrors the
   * web UI's own savePlaylist, which always follows a live update with a
   * save:true send.
   */
  async setPlaylist(items) {
    const c = await this._getConn();
    c.json({ playlist: { id: '_defaultplaylist_', items }, save: true });
    await sleep(150);
    return items;
  }

  /**
   * Update device/LED settings. Unlike brightness/maxBrightness, plain
   * config fields persist immediately on receipt — no `save` flag (confirmed
   * against the web UI's own settings-panel handlers, none of which send
   * one, and against the live device: a field set without `save` survives a
   * fresh getConfig read).
   *
   * setConfig itself is fire-and-forget on the wire — the device never acks
   * it (verified live 2026-08-14 on v3.67: no ack within 1.5s). PBZ-PLAN.md
   * Chunk 26 ping-chases it instead of the old blind sleep(150): a
   * `{"ping":true}` sent right after, on the same connection, only acks once
   * the device has FIFO-processed this write ahead of it (110-189ms
   * observed, vs 13-84ms for a bare ping) — a real completion signal, not a
   * guessed delay. This is a deliberate behavior change: setConfig()
   * previously could not fail after send; a dead or GC-grinding board now
   * makes this throw instead of silently "succeeding" (after
   * WRITE_ACK_TIMEOUT_MS — see expectChaseAck). On a timeout the connection
   * is also quarantined before the error is thrown — see
   * `_awaitAckOrQuarantine`'s comment for why.
   *
   * Timed for the write-latency watchdog: the clock starts right before the
   * write is sent (connection already open) and stops when the chased
   * ping's ack arrives, so the reported span is exactly this write's own
   * post-connect round trip.
   */
  async setConfig(obj) {
    const c = await this._getConn();
    const t0 = Date.now();
    const m = c.mark();
    c.json(obj);
    c.json({ ping: true });
    await this._awaitAckOrQuarantine(expectChaseAck(c, m, 'setConfig'));
    this._reportWriteLatency('setConfig', Date.now() - t0);
    return obj;
  }

  /**
   * Live status frame: fps, mem, uptime, storage, vm error state — every
   * connection receives it unsolicited ~1/s (no request needed, confirmed
   * live). Wire field names intact (read-method layering house rule).
   */
  async getStatus() {
    const c = await this._getConn();
    // Wait for the NEXT frame rather than taking the oldest queued one. Status
    // frames arrive unsolicited about once a second, so on a long-lived
    // connection the oldest is as stale as the connection is old. Allow a
    // little over one interval.
    const m = c.mark();
    const msg = await c.waitText('{"fps"', 3000, m);
    if (!msg) throw new Error('getStatus: no status frame received from device');
    return JSON.parse(msg);
  }

  /**
   * Sync-group peers (wire field names intact).
   */
  async getPeers() {
    const c = await this._getConn();
    const m = c.mark();
    c.json({ getPeers: 1 });
    const msg = await c.waitText('{"peers"', 3000, m);
    if (!msg) throw new Error('getPeers: no response from device');
    return JSON.parse(msg).peers;
  }

  /**
   * Status-popup contents, built on getConfig + getStatus + getPeers (never
   * parses their frames inline — read-method layering house rule). Pass-
   * through fields keep wire names (ver, uptime, storageUsed, …); only fields
   * that bake in a decode get added: `expansion` from the `exp` bitmask
   * (verified in the web UI's own status-popup handler: bit1 = Sensor Board
   * 1.0, bit2 = 6-axis) and computed `groupRole` (Leader if peers report
   * following us, Follower if we have a leaderId, else Solo — this rig is
   * Solo unless you have actually set up a sync group).
   * Cosmetic labeling (ver -> "firmware version", uptime -> H:MM:SS, …) is
   * the CLI's job, not this method's.
   */
  async getInfo() {
    const [cfg, status, peers] = await Promise.all([this.getConfig(), this.getStatus(), this.getPeers()]);
    const followers = peers.filter(p => p.isFollowing);
    return {
      ...cfg, ...status,
      expansion: { sensorBoard: !!(cfg.exp & 1), sixAxis: !!(cfg.exp & 2) },
      groupRole: followers.length ? 'Leader' : (cfg.leaderId ? 'Follower' : 'Solo'),
      peers,
    };
  }

  /**
   * Pixel-map source text (HTTP GET) — the human-readable, committable form,
   * returned as-is (read-method layering house rule: no interpretation here).
   * `opts.coords`: also compute the normalized `[[x,y],…]` render coordinates
   * — the SAME headless evaluate-then-normalize path setMap() uses to build
   * the wire frame, via getConfig() for pixelCount/mapperFit (a composite
   * built on accessors, not a second wire shape folded in here). This is the
   * only way to answer "does the device's live geometry match this source?"
   * — the device can't eval the map JS itself (same reason it can't compile
   * patterns; see lib/compiler.mjs).
   */
  async getMap(opts = {}) {
    const res = await httpFetch(`http://${this.host}/pixelmap.txt`);
    if (!res.ok) throw new Error(`GET /pixelmap.txt -> ${res.status}`);
    const source = await res.text();
    if (!opts.coords) return source;
    const [cfg, { normalizeMap }] = await Promise.all([this.getConfig(), this.loadTooling()]);
    await this._firmwareMatchingTooling('getMap', { reads: true }); // cached by the getConfig above
    const raw = evalMapSource(source, cfg.pixelCount);
    return normalizeMap(raw, cfg.mapperFit).pixelMap;
  }

  /**
   * Set the pixel map: source text -> raw coords (evalMapSource) -> normalized
   * coords (the extracted normalizeMap, using this device's live pixelCount/
   * mapperFit) -> packed type-8 frame, sent live over the wire (updates the
   * render geometry immediately) — THEN the source text is persisted via
   * `POST /edit` + `{savePixelMap:true}` (survives reboot, reloads into the
   * Mapper editor). Both steps are required: a text-only upload leaves the
   * live geometry stale until the Mapper tab is opened and re-saved by hand.
   */
  async setMap(text) {
    const [cfg, { normalizeMap }] = await Promise.all([this.getConfig(), this.loadTooling()]);
    const fw = await this._firmwareMatchingTooling('setMap'); // cached by the getConfig above
    const raw = evalMapSource(text, cfg.pixelCount);
    const { pixelMap, dimensions } = normalizeMap(raw, cfg.mapperFit);
    const frame = buildPixelMapFrame(pixelMap, dimensions);

    const c = await this._getConn();
    if (fw.v4) await this._sendGated(c, frame, 8); // PacketType.PIXELMAP
    else c.sendBytecode(frame, 8);
    await sleep(200);

    const body = new FormData();
    body.append('data', new Blob([text || ' ']), '/pixelmap.txt');
    const res = await httpFetch(`http://${this.host}/edit`, { method: 'POST', body });
    if (!res.ok) throw new Error(`POST /edit -> ${res.status}`);

    c.json({ savePixelMap: true });
    await sleep(150);
    return { pixelCount: pixelMap.length, dimensions };
  }

  /**
   * Snapshot every file on the device (patterns, config, playlist, map) into
   * one JSON `.pbb` — the same shape the web UI's own Settings->Backup button
   * assembles client-side over HTTP; there is no dedicated device-side backup
   * endpoint (that's the separate, opt-in backupFsImage below). Skips the
   * `*.gz` web-app files (both the web UI and the Python client exclude
   * them) and verifies each fetched file's size against the /list listing —
   * catches a truncated transfer instead of silently backing up garbage.
   */
  async saveBackup(file) {
    const listRes = await httpFetch(`http://${this.host}/list`);
    if (!listRes.ok) throw new Error(`GET /list -> ${listRes.status}`);
    const entries = parseFileList(await listRes.text()).filter(e => !e.path.endsWith('.gz'));
    const files = {};
    for (const e of entries) {
      const p = e.path.startsWith('/') ? e.path : `/${e.path}`;
      const res = await httpFetch(`http://${this.host}${p}`);
      if (!res.ok) throw new Error(`GET ${p} -> ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length !== e.size) throw new Error(`${e.path}: fetched ${buf.length} bytes, /list says ${e.size}`);
      files[e.path] = buf;
    }
    let outFile = file;
    if (!outFile) {
      const cfg = await this.getConfig();
      outFile = defaultBackupName(cfg.name, cfg.chipId, Date.now());
    }
    await writeFile(outFile, buildBackup(files));
    return { file: outFile, count: Object.keys(files).length };
  }

  /**
   * Restore a .pbb onto the device: POST each file back through the same
   * multipart /edit endpoint the pixel-map source upload uses (setMap), then
   * reboot so config/playlist/map changes take effect. Overwrite-only by
   * default — gentler than the web UI's own restore, which wipes first —
   * pass opts.prune to also delete on-device files absent from the backup.
   * WiFi config is never included (the web UI says so at export time, and
   * nothing in /list's inventory is a WiFi credential file).
   *
   * Patterns in the other firmware's format are converted (backup.mjs
   * planRestore): a v3 backup onto v4 lands as /x/ records compiled by the
   * device's own compiler, and the boot pointer follows. Finding the target's
   * format costs one page fetch, only when the backup holds patterns; the
   * compiler is built only when something needs converting. If any pattern
   * fails to convert, nothing is written. `opts.convert: false` skips all of
   * it and writes every file as it is (defrag, which restores the board's own
   * backup). If the page cannot be fetched, every file is written as it is and
   * the result carries a `warning`; if it loads but is not a page pbz knows and
   * the backup holds patterns, the restore refuses before touching anything.
   * Pure HTTP throughout, so it works while the ws server is wedged.
   */
  async restoreBackup(file, opts = {}) {
    const files = parseBackup(await readFile(file, 'utf8'));
    let writes = Object.entries(files).map(([path, buf]) => ({ path, buf }));
    let converted = [];
    let format = null;
    let warning;
    let html = null;
    if (opts.convert !== false && hasPatternRecords(files)) {
      let bytes = null;
      try {
        bytes = await fetchWebUIBytes(this.host);
      } catch (e) {
        // A board whose web UI is missing (HTTP error, network failure) must
        // still restore: write as-is.
        warning = `the device's web UI could not be read (${e.message}), so the pattern format was not checked and no pattern was converted`;
      }
      if (bytes !== null) {
        // A 200 whose body won't decode is a page we don't know, not one we
        // couldn't read: refuse like any other unknown page.
        try {
          html = decodeWebUI(bytes);
        } catch (e) {
          throw new Error(
            `restore: the firmware's web UI could not be decoded (${e.message}), so the pattern format ` +
            'cannot be told. Nothing was changed: no file was written or deleted.');
        }
      }
      if (html !== null) format = pageFormat(html);
      if (html !== null && format === null) {
        throw new Error(
          "restore: the firmware's web UI was not recognised (neither a v3 nor a v4 page), so the pattern format " +
          'cannot be told. Nothing was changed: no file was written or deleted.');
      }
    }
    if (format !== null) {
      let tooling = null;
      const t = () => (tooling ??= makeTooling(html));
      const plan = planRestore(files, {
        format,
        compileToBytes: (src) => t().compileToBytes(src),
        lzDecompress: (bytes) => t().lzDecompress(bytes),
      });
      if (plan.failures.length) {
        const each = plan.failures.map(f => `${f.name !== undefined ? `"${f.name}" ` : ''}(${f.id}): ${f.reason}`).join('; ');
        throw new Error(
          `restore: ${plan.failures.length} pattern(s) could not be converted to this device's format ` +
          `(${format === 3 ? '/x/, firmware v4' : '/p/, firmware v3'}), so nothing was written — ${each}.` +
          (format === 3 ? ' On v4 the web UI\'s "Convert your patterns" converts /p/ patterns already on the device one at a time.' : ''));
      }
      writes = plan.writes;
      converted = plan.converted;
    }
    const pruned = [];
    let written = 0;
    let step = null; // what was in flight, for the error if it fails
    try {
      for (const w of writes) {
        // Old and new records side by side can overfill a small flash (v4's are
        // larger), so with --prune a converted pattern's original goes first.
        // It is in the backup either way.
        if (opts.prune && w.replaces) {
          step = `deleting ${w.replaces}`;
          const del = await httpFetch(`http://${this.host}/delete?path=${encodeURIComponent(w.replaces)}`);
          if (del.ok) pruned.push(w.replaces);
        }
        step = `writing ${w.path}`;
        const body = new FormData();
        body.append('data', new Blob([w.buf]), w.path);
        const res = await httpFetch(`http://${this.host}/edit`, { method: 'POST', body });
        if (!res.ok) throw new Error(`POST /edit ${w.path} -> ${res.status}`);
        written++;
      }
    } catch (e) {
      throw new Error(
        `restore stopped while ${step}: ${written} of ${writes.length} writes completed, ` +
        `${pruned.length} original(s) deleted (all of them are in the backup file). ` +
        `The device was not rebooted. Running the same restore command again completes it. Cause: ${e.message}`,
        { cause: e });
    }
    if (opts.prune) {
      const listRes = await httpFetch(`http://${this.host}/list`);
      if (!listRes.ok) throw new Error(`GET /list -> ${listRes.status}`);
      const onDevice = parseFileList(await listRes.text()).filter(e => !e.path.endsWith('.gz'));
      // What was WRITTEN, not the backup's keys: a converted restore keeps the
      // /x/ files it just wrote and drops the /p/ ones they replace.
      const kept = new Set(writes.map(w => w.path.startsWith('/') ? w.path : `/${w.path}`));
      for (const e of onDevice) {
        const p = e.path.startsWith('/') ? e.path : `/${e.path}`;
        if (kept.has(p) || pruned.includes(p)) continue;
        const res = await httpFetch(`http://${this.host}/delete?path=${encodeURIComponent(p)}`);
        if (res.ok) pruned.push(p);
      }
    }
    await this.reboot();
    return { restored: writes.length, pruned, converted: converted.length, format, ...(warning && { warning }) };
  }

  /**
   * OTA deep clean (PBZ-PLAN.md Chunk 28). The firmware exposes no GC/format
   * endpoint, but GC runs as a side effect of writes, and deletes give it
   * something reclaimable — so a full reclamation is composable over the
   * existing API on a still-healthy board: backup -> delete every pattern +
   * the playlist -> restore from that same backup -> reboot -> verify. After
   * the mass delete most blocks hold little live data, GC's copy step is
   * nearly free, blocks get erased wholesale, and the restore lands in
   * freshly-erased space — the serial-erase recovery this project's own
   * incident needed, minus the web-app region, minus the bench.
   *
   * `file` is optional and exists for programmatic callers who want to pin a
   * location; the CLI never passes one (`saveBackup()`'s own default naming
   * is used). Fails loud mid-sequence, one connection throughout (this
   * instance's shared ws connection covers every ws-based step; the HTTP
   * steps — saveBackup/restoreBackup/the delete loop — need none), and every
   * thrown message says exactly how far it got plus the verified backup to
   * recover from — a half-defragged board with a verified `.pbb` in hand is
   * inconvenient, not lost.
   */
  async defrag(file, opts = {}) {
    // (1) Fresh backup FIRST, and re-read + decode the bytes actually
    // written to disk — not the in-memory object saveBackup() already
    // assembled — because this is the step that proves the backup a future
    // `pbz restore` would read is real, not just that saveBackup() ran
    // without throwing.
    const backup = await this.saveBackup(file);
    const backupFile = backup.file;
    let files;
    try {
      files = parseBackup(await readFile(backupFile, 'utf8'));
    } catch (e) {
      throw new Error(`defrag: fresh backup ${backupFile} does not decode (${e.message}) — aborting before mutating the device. Nothing was deleted.`);
    }

    // Steps (2)-(3) below only READ from the device (plus the gate's own
    // single idempotent write) — nothing has been deleted yet at any point
    // in this block. Wrap every one of them the same way step (1) is
    // wrapped: name what was being attempted, and that a fresh, decode-
    // verified backup already exists with nothing deleted. This matters
    // most for the LAST of these — the gate's own setConfig() — because the
    // single likeliest failure of the whole bunch is exactly that write
    // hitting its own 8s ack timeout (Chunk 26) on a board that's already
    // struggling, which is precisely the disease this health gate exists to
    // catch before deleting anything.
    const preDelete = async (label, fn) => {
      try {
        return await fn();
      } catch (e) {
        throw new Error(
          `defrag: ${label} failed (${e.message}) — a fresh, decode-verified backup is at ${backupFile}; nothing was deleted.`
        );
      }
    };

    // (2) Before-figures + pre-delete pattern inventory, for the verify step
    // and for the refusal message below.
    const before = await preDelete('reading storage status', () => this.getStatus());
    const beforePatterns = await preDelete('listing patterns', () => this.list());

    // (3) Health gate: getConfig() first warms the connection (so its open
    // time doesn't pollute the sample), then one idempotent write is timed —
    // setConfig({name: cfg.name}) round-trips through the real ping-chased,
    // watchdog-instrumented write path on purpose: the sample updating the
    // per-host baseline via onWriteLatency is desired (the health gate and
    // the ordinary watchdog should agree on what "normal" looks like), and a
    // possible duplicate stderr warning here — the watchdog's own hook firing
    // on this same sample, on top of the refusal thrown below — is an
    // accepted redundancy, not a bug.
    const cfg = await preDelete('reading device config', () => this.getConfig());
    const gateT0 = Date.now();
    await preDelete('the health-check write (setConfig)', () => this.setConfig({ name: cfg.name }));
    const gateMs = Date.now() - gateT0;
    if (opts.healthGate) {
      const gate = opts.healthGate(gateMs);
      if (!gate.ok) {
        // gate.message is optional in the d.mts (a caller-supplied gate may
        // omit it) — guard the interpolation rather than printing "undefined".
        const reason = gate.message ?? `health-check write took ${Math.round(gateMs)}ms.`;
        throw new Error(
          `defrag: refusing — ${reason} A board already grinding may not survive the delete phase ` +
          `(the incident board's own deletes never completed) — this is a triage situation, not a defrag one. ` +
          `Storage before: ${before.storageUsed}/${before.storageSize} bytes. ` +
          `A fresh, decode-verified backup is at ${backupFile} — the only write since was the health check itself ` +
          `(setConfig({name}), already sent and persisted); nothing was deleted.`
        );
      }
    }

    // (4) Delete loop. Classifies the BACKUP's own key set, not a fresh
    // /list() — the structural invariant this whole command leans on:
    // nothing is ever deleted unless it was already captured and
    // decode-verified in the backup taken in step (1).
    const { deletable, kept } = classifyForDefrag(Object.keys(files));
    for (let i = 0; i < deletable.length; i++) {
      const p = deletable[i];
      const res = await httpFetch(`http://${this.host}/delete?path=${encodeURIComponent(p)}`);
      if (!res.ok) {
        throw new Error(
          `defrag: failed to delete ${p} (${i + 1}/${deletable.length}) — GET /delete -> ${res.status}. ` +
          `A verified backup is at ${backupFile}; recover with: pbz restore ${shellQuote(backupFile)} --host=${shellQuote(this.host)} --yes`
        );
      }
    }

    // (5) Restore from the SAME backup just taken. No opts.prune — moot
    // here, not merely omitted: prune deletes on-device files absent from
    // the backup, and the delete loop above already removed exactly the
    // files a prune pass would otherwise go looking for, so it would find
    // nothing to do.
    let restoreRes;
    try {
      // convert:false: this is the board's own backup, and converting a v4
      // board's /p/ leftovers on a board defrag treats as sick could fail
      // after the deletes above, with a recovery command that fails the same way.
      restoreRes = await this.restoreBackup(backupFile, { convert: false });
    } catch (e) {
      throw new Error(
        `defrag: deleted ${deletable.length}/${deletable.length} files, but restore failed (${e.message}) — ` +
        `a verified backup is at ${backupFile}; retry with: pbz restore ${shellQuote(backupFile)} --host=${shellQuote(this.host)} --yes`
      );
    }

    // restoreBackup() already POSTed /reboot; that only sends the request —
    // it does not wait for the device to actually come back. Verifying
    // against a stale pre-reboot connection would silently check the wrong
    // state, so wait first.
    try {
      await this._waitForReboot(opts.rebootTimeoutMs, opts.rebootPollMs);
    } catch (e) {
      throw new Error(
        `defrag: restore posted ${restoreRes.restored} files and rebooted, but the device did not come back to verify (${e.message}) — ` +
        `the .pbb at ${backupFile} matches what was sent; check manually: pbz list --host=${shellQuote(this.host)}`
      );
    }

    // (6) Verify both directions: nothing missing, nothing extra.
    const afterPatterns = await this.list();
    const beforeIds = new Set(beforePatterns.map(r => r.id));
    const afterIds = new Set(afterPatterns.map(r => r.id));
    const missing = [...beforeIds].filter(id => !afterIds.has(id));
    const extra = [...afterIds].filter(id => !beforeIds.has(id));
    if (missing.length || extra.length) {
      throw new Error(
        `defrag: pattern inventory mismatch after restore` +
        (missing.length ? ` — missing: ${missing.join(', ')}` : '') +
        (extra.length ? ` — extra: ${extra.join(', ')}` : '') +
        `. A verified backup is at ${backupFile}; investigate before trusting the device.`
      );
    }
    const after = await this.getStatus();

    return {
      file: backupFile,
      count: Object.keys(files).length,
      deleted: deletable.length,
      kept: kept.length,
      restored: restoreRes.restored,
      before: { storageUsed: before.storageUsed, storageSize: before.storageSize },
      after: { storageUsed: after.storageUsed, storageSize: after.storageSize },
      patterns: afterPatterns,
    };
  }

  /**
   * Device-side full-flash image (v3.67+) — the other half of "backup",
   * opt-in and heavier: LEDs go dark while it writes flash, and restoring it
   * means holding the button at power-up, not `pbz restore`. Deliberate-use
   * only, not part of the default `pbz backup` flow.
   */
  async backupFsImage(file) {
    const res = await httpFetch(`http://${this.host}/backupFsImage`, { method: 'POST' });
    if (!res.ok) throw new Error(`POST /backupFsImage -> ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    await writeFile(file, buf);
    return { file, bytes: buf.length };
  }

  /**
   * Restart the device. HTTP POST, not a websocket message (the Python client
   * gets this wrong — verified against the web UI's own reboot button, which
   * hits this endpoint). No response body to parse; the device drops off the
   * network for several seconds.
   */
  async reboot() {
    const res = await httpFetch(`http://${this.host}/reboot`, { method: 'POST' });
    if (!res.ok) throw new Error(`POST /reboot -> ${res.status}`);
  }

  /**
   * Round-trip latency to the device over the websocket. `{"ack":1}` comes
   * back (not `{"ack":true}` — the Appendix's schematic form; verified live).
   */
  async ping() {
    const c = await this._getConn();
    const m = c.mark();
    const t0 = Date.now();
    c.json({ ping: true });
    const msg = await c.waitText('{"ack"', 3000, m);
    if (!msg) throw new Error('ping: no response from device');
    return Date.now() - t0;
  }

  /**
   * Listen for Pixelblaze UDP beacons on port 1889 (LAN broadcast, sent when
   * discoveryEnable is on) for `ms`, returning the distinct devices heard.
   * Static: discovery is how you find a host, so it doesn't need one. Beacon
   * packet (verified live against this device): 12 bytes, three little-endian
   * uint32s — [packetType (42 = beacon), chipId, timestamp (ms since boot)].
   * Listen-only — doesn't send anything (the cloud-discovery path at
   * discover.electromage.com is a separate, out-of-scope mechanism).
   */
  static discover(ms = 3000) {
    return new Promise((resolve, reject) => {
      const seen = new Map(); // chipId (hex) -> {address, chipId, lastSeen}
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', reject);
      sock.on('message', (msg, rinfo) => {
        if (msg.length !== 12 || msg.readUInt32LE(0) !== 42) return;
        const chipId = msg.readUInt32LE(4).toString(16);
        seen.set(chipId, { address: rinfo.address, chipId, lastSeen: msg.readUInt32LE(8) });
      });
      sock.bind(1889, () => {
        setTimeout(() => { sock.close(); resolve([...seen.values()]); }, ms);
      });
    });
  }
}
