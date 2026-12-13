// Pure .pbb parsing/assembly (PBZ-PLAN.md Chunk 14). Not a zip — a JSON text
// file, `{"files": {"<path>": "<base64>", …}}`, same shape the web UI's
// Settings->Backup assembles client-side. No device I/O here; see
// Pixelblaze#saveBackup/restoreBackup for the fetch/verify/POST side.
import { parsePBP, buildPBPRaw } from './pbp.mjs';

/**
 * GET /list's body: one "<path>\tsize" per line, trailing blank line.
 */
export function parseFileList(text) {
  return text.split('\n').filter(Boolean).map(line => {
    const i = line.lastIndexOf('\t');
    return { path: line.slice(0, i), size: Number(line.slice(i + 1)) };
  });
}

/**
 * Tolerates a leading BOM (the Python client decodes utf-8-sig, so one shows
 * up in the wild). Returns {path: Buffer}.
 */
export function parseBackup(text) {
  const obj = JSON.parse(text.replace(/^﻿/, ''));
  if (!obj.files) throw new Error('not a pbz backup: missing "files"');
  const files = {};
  for (const [path, b64] of Object.entries(obj.files)) files[path] = Buffer.from(b64, 'base64');
  return files;
}

/**
 * files: {path: Buffer}. No BOM on write — only tolerated on read.
 */
export function buildBackup(files) {
  const out = { files: {} };
  for (const [path, buf] of Object.entries(files)) out.files[path] = Buffer.from(buf).toString('base64');
  return JSON.stringify(out);
}

/** 7 days — PBZ-PLAN.md Chunk 27's freshness window. */
export const BACKUP_FRESHNESS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Chunk 28 (`defrag`)'s delete-set selector, over a backup's own key set
 * (see `Pixelblaze#defrag` — it classifies `Object.keys(files)` from the
 * fresh, decode-verified backup, never a fresh `/list`). Normalizes every
 * path to a leading slash first (a bare `p/<id>`, however it got there,
 * classifies the same as `/p/<id>`), then:
 *
 *   eligible = (starts with "/p/", "/x/" or "/l/") AND NOT (case-insensitively ends ".gz")
 *
 * DEFAULT-DENY BY CONSTRUCTION, NOT BY BLOCKLIST. `config.json`/`config2.json`,
 * `pixelmap.txt`/`pixelmap.dat`, `obconf.dat`, the root `.gz` web-app blobs
 * (`index.html.gz`, `recovery.html.gz`), and any path this project has never
 * even observed are all protected for the same reason: none of them start
 * with `/p/`, `/x/` or `/l/`. There is no enumerated list of names to keep in sync
 * with firmware updates or a device this project has never seen — a future
 * file only becomes deletable by living under one of the allow-prefixes,
 * never by someone forgetting to add it to an exclusion list. The `.gz`
 * exclusion is defense-in-depth on top of that: nothing in this project's own
 * naming convention puts a `.gz` file under `/p/`, `/x/` or `/l/`, but the web app
 * lives on the SAME filesystem as patterns, and losing it is the incident's
 * whole recovery-mode dance — worth guarding even against a hypothetical.
 *
 * `/x/` is where firmware v4 keeps patterns (`/p/` is v3's). Both are accepted
 * on any firmware: a v3 board has no `/x/` files, and a v4 board's leftover
 * `/p/` files are in the backup like everything else, so they go through
 * delete-and-restore unchanged. Defrag never converts (see restoreBackup's
 * `convert`).
 *
 * Prefix matching is case-SENSITIVE (`/P/foo` is not `/p/foo`) — the firmware's
 * own paths are lowercase, so an uppercase collision is foreign by definition
 * and default-deny (kept) is the safe read of "unrecognized".
 *
 * Returns the NORMALIZED (leading-slash) form in both lists, not the raw
 * input — `defrag`'s delete loop needs a clean absolute path for `GET
 * /delete?path=…` regardless of how the backup happened to spell it.
 *
 * BELT-AND-BRACES beyond the prefix/`.gz` rule above, applied before either
 * is even checked: any path with leading/trailing whitespace, a doubled `//`
 * separator, or a `.`/`..` path segment is always `kept`, never `deletable`
 * — regardless of what prefix it appears to have. SPIFFS is a flat
 * filesystem, so these shapes almost certainly never occur as literal keys
 * in a real `/list` response or backup; this exists because the "default-
 * deny by construction" claim above is a promise about ANY input this
 * function is handed, not just the well-formed paths this project has
 * actually observed. A `/p/../config.json`-shaped key should read as
 * "reject, don't try to be clever about it" — not as an invitation to
 * resolve `..` and then re-decide.
 */
export function classifyForDefrag(paths) {
  const deletable = [];
  const kept = [];
  for (const raw of paths) {
    const p = raw.startsWith('/') ? raw : `/${raw}`;
    const eligible = isEligibleForDefrag(p);
    (eligible ? deletable : kept).push(p);
  }
  return { deletable, kept };
}

function isEligibleForDefrag(p) {
  if (p !== p.trim()) return false; // leading/trailing whitespace — refuse to interpret
  if (p.includes('//')) return false; // doubled separator
  if (p.split('/').some(seg => seg === '.' || seg === '..')) return false; // traversal-shaped segment
  return (p.startsWith('/p/') || p.startsWith('/x/') || p.startsWith('/l/')) && !/\.gz$/i.test(p);
}

/**
 * `saveBackup()`'s default filename (PBZ-PLAN.md Chunk 27): `<name>-<chipId>-
 * <date>-<time>Z.pbb`, e.g. `wall-42-2026-08-14-183012Z.pbb`. The stamp is
 * already UTC; the trailing `Z` just labels it so the filename is
 * self-describing without a lookup. Pure and clock-free (`date` is a Date or
 * ms, supplied by the caller) so it can be fed straight into
 * `scanBackupFreshness` in a test. `name` is sanitized the same way the old
 * inline version was; `chipId` falls back to `'unknown'`.
 */
export function defaultBackupName(name, chipId, date) {
  const safeName = (name || 'pixelblaze').replace(/[^\w.-]+/g, '_');
  const iso = new Date(date).toISOString();
  const stamp = `${iso.slice(0, 10)}-${iso.slice(11, 19).replace(/:/g, '')}Z`;
  return `${safeName}-${chipId ?? 'unknown'}-${stamp}.pbb`;
}

/**
 * Filename-only freshness scan (PBZ-PLAN.md Chunk 27): does the newest local
 * `.pbb` whose *name* carries this device's chipId look recent enough? Cheap
 * by design — no fetch, no parsing a candidate's contents, just the naming
 * convention `saveBackup()` writes (`<name>-<chipId>-<date>-<time>Z.pbb`). A
 * nudge this cheap can run before every destructive op without adding I/O
 * latency or false confidence from a backup that merely *claims* to match.
 *
 * Matches on the BASENAME only (a chipId digit sitting in a parent directory
 * must never count) and only at the convention's own delimiters — left
 * boundary start-of-name or `-`, right boundary `-` or the `.pbb` extension
 * — so `wall_42-...` (underscore, not hyphen) does not false-match chipId 42
 * the way a bare non-digit boundary would. (The trailing `Z` in the
 * timestamp sits between the time digits and `.pbb`, so it never touches the
 * chipId boundary logic above.)
 *
 * entries: [{path, mtimeMs}], pre-collected by the caller (no fs here).
 */
export function scanBackupFreshness(entries, chipId, { now = Date.now(), maxAgeMs = BACKUP_FRESHNESS_MS } = {}) {
  const escapedId = String(chipId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idRe = new RegExp(`(^|-)${escapedId}(-|\\.pbb$)`, 'i');
  let best = null;
  for (const e of entries) {
    const base = e.path.split(/[\\/]/).pop();
    if (!/\.pbb$/i.test(base)) continue; // extension check stays separate: idRe's own ".pbb$" alternative only anchors the chipId, it does not require the file end in .pbb
    if (!idRe.test(base)) continue;
    if (!best || e.mtimeMs > best.mtimeMs) best = e;
  }
  if (!best) return { fresh: false, file: null, ageMs: null };
  const ageMs = now - best.mtimeMs;
  return { fresh: ageMs <= maxAgeMs, file: best.path, ageMs };
}

// A pattern record or its controls file: /p/<id> (v3) or /x/<id> (v4), with an
// optional `.c`. Ids are 17 characters; anything else under those prefixes is
// not a pattern and restore writes it untouched.
const PATTERN_PATH = /^\/(p|x)\/([A-Za-z0-9]{17})(\.c)?$/;
const LAST_PROGRAM = /("lastProgramPath"\s*:\s*")\/(p|x)\/([A-Za-z0-9]{17})"/;
const prefixFor = (format) => (format === 3 ? 'x' : 'p');
const slash = (p) => (p.startsWith('/') ? p : `/${p}`);

/** True when a backup holds any pattern record, i.e. when a restore needs to know the target's format. */
export function hasPatternRecords(files) {
  return Object.keys(files).some((p) => PATTERN_PATH.test(slash(p)));
}

/**
 * Plan a restore onto firmware that stores `format` records (2 on v3, 3 on
 * v4): which files to write, under which paths, with which bytes. Pure, so the
 * guarantees below follow from its structure rather than from HTTP mocking.
 *
 * Every record is classified before any file is handled, because `/list`
 * order can put `<id>.c` ahead of `<id>`. A record of the other format whose
 * id has no native copy in the backup is converted: parse it, decompress its
 * sources, compile `main` with the target's compiler, and rebuild it with the
 * ORIGINAL compressed sources bytes (so `blockly` and anything else in them
 * survive), under the native prefix. Its `.c` moves with it. A foreign record
 * that does have a native copy is written as it is: a hidden leftover, never
 * converted over the real one. Every `config*.json` whose `lastProgramPath`
 * names an id that is native in the written set points at the native path, by
 * a text edit that leaves the rest of the file byte for byte.
 *
 * `compileToBytes` and `lzDecompress` are only called when there is something
 * to convert, so a caller can build them lazily. Returns
 * `{writes: [{path, buf, replaces?}], converted: [{id, name}], failures: [{id, name?, reason}]}`;
 * `replaces` is the foreign path a converted file stands in for. Any failure
 * means the caller must write nothing.
 */
export function planRestore(files, { format, compileToBytes, lzDecompress }) {
  const native = prefixFor(format);
  // `key` is the backup's own spelling, which an untouched file is written
  // under exactly as before; `path` is the normalized form used to match.
  const entries = Object.entries(files).map(([key, buf]) => ({ key, path: slash(key), buf }));
  const nativeIds = new Set();
  const foreign = new Map(); // id -> record entry
  for (const e of entries) {
    const m = PATTERN_PATH.exec(e.path);
    if (!m || m[3]) continue;
    if (m[1] === native) nativeIds.add(m[2]);
    else foreign.set(m[2], e);
  }

  const rebuilt = new Map(); // id -> converted record bytes
  const converted = [];
  const failures = [];
  for (const [id, e] of foreign) {
    if (nativeIds.has(id)) continue;
    let name;
    try {
      const rec = parsePBP(e.buf);
      name = rec.name;
      const text = lzDecompress(rec.sourcesBytes);
      if (!text) throw new Error('its sources do not decompress');
      const sources = JSON.parse(text);
      if (typeof sources?.main !== 'string') throw new Error('its sources have no main');
      const bytecode = compileToBytes(sources.main);
      rebuilt.set(id, buildPBPRaw({ name, jpeg: rec.jpeg, bytecode, sourcesBytes: rec.sourcesBytes }, { version: format }));
      converted.push({ id, name });
    } catch (err) {
      failures.push({ id, name, reason: err?.message ?? String(err) });
    }
  }

  const written = new Set([...nativeIds, ...rebuilt.keys()]);
  const writes = entries.map((e) => {
    const m = PATTERN_PATH.exec(e.path);
    if (m && m[1] !== native && rebuilt.has(m[2])) {
      const path = `/${native}/${m[2]}${m[3] ?? ''}`;
      return { path, buf: m[3] ? e.buf : rebuilt.get(m[2]), replaces: e.path };
    }
    if (/^\/config[^/]*\.json$/.test(e.path)) {
      const text = e.buf.toString('utf8');
      const lp = LAST_PROGRAM.exec(text);
      if (lp && lp[2] !== native && written.has(lp[3])) {
        return { path: e.key, buf: Buffer.from(text.replace(LAST_PROGRAM, `$1/${native}/$3"`), 'utf8') };
      }
    }
    return { path: e.key, buf: e.buf };
  });
  return { writes, converted, failures };
}
