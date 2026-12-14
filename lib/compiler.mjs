// Pulls the pattern COMPILER and LZString source-packer out of the device's own
// web UI (Ben Hencke's code) and runs them headless in node:vm. Because the
// compiler comes from the device, it always matches the installed firmware.
// No browser, no Python — this is what makes the class able to compile at all.
import zlib from 'node:zlib';
import vm from 'node:vm';
import { httpFetch } from './http.mjs';
import { buildBytecode } from './pbp.mjs';
import { normalizeMap as normalizeMapV4 } from './map.mjs';

// The page's bytes as the device serves them. Throws for a non-OK status or a
// failed fetch, and for nothing else: whether the body decodes is a separate
// question (decodeWebUI), because a page that loads but won't decode is an
// unknown page, not an unreadable one (restoreBackup tells them apart).
export async function fetchWebUIBytes(host) {
  const res = await httpFetch(`http://${host}/index.html.gz`);
  if (!res.ok) throw new Error(`GET /index.html.gz -> ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
export function decodeWebUI(bytes) {
  return zlib.gunzipSync(bytes).toString('utf8').replace(/^\uFEFF/, '');
}
export async function fetchWebUI(host) {
  return decodeWebUI(await fetchWebUIBytes(host));
}
function sub(text, startValue, endValue) {
  const start = text.indexOf(startValue);
  if (start < 0) throw new Error(`web UI marker not found: ${startValue}`);
  const finish = text.indexOf(endValue, start);
  if (finish < 0) throw new Error(`web UI end marker not found: ${endValue}`);
  return text.slice(start, finish);
}
// brace-match a `{...}` object literal starting at `openBraceIdx`, skipping string contents
function matchBraces(text, openBraceIdx) {
  let depth = 0, quote = null;
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === '\\') { i++; continue; } if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  throw new Error('unbalanced braces while extracting from web UI');
}

// v3's compiler lives in a plain <script> block that defines window.compile.
function findV3CompilerScript(html) {
  let rest = html;
  while (rest.length) {
    const a = rest.indexOf('<script>'); if (a < 0) break;
    const after = rest.slice(a + 8); const b = after.indexOf('</script>');
    const s = b < 0 ? after : after.slice(0, b);
    if (s.includes('window.compile')) return s;
    rest = b < 0 ? '' : after.slice(b + 9);
  }
  return '';
}

/**
 * Build a compile(src)->{compiled,exports} function using the device's own compiler (v3.5+ web UI).
 */
export function makeCompiler(html) {
  const hardwareVariant = 'var ' + sub(html, 'hardwareVariant=', ',varWatcherPoller') + ';';
  const extendedOperators = sub(html, 'extendedOperators={', ',lastErrorMarkers=') + ';';
  const constants = 'var constants;' + sub(html, '"ESP8266"===hardwareVariant&&', ',[])') + ';';
  const compilerScript = findV3CompilerScript(html);
  if (!compilerScript) throw new Error('compiler (window.compile) not found in web UI');
  const ctx = vm.createContext({ window: {}, console });
  vm.runInContext(
    'var predefinedGlobals=["pixelCount"];\n' + hardwareVariant + '\n' + constants + '\n' +
    extendedOperators + '\n' + compilerScript + ';\n' +
    `function __compile(src){
       var p = window.compile(src, {predefinedGlobals:predefinedGlobals, extendedOperators:extendedOperators, constants:constants});
       function surface(l){ return Object.keys(l).reduce(function(r,k){return r.concat(l[k]);}, []); }
       return { compiled: p.compiled, exports: surface(p.exports).map(function(s){return {address:s.address,name:s.name};}) };
     }`, ctx, { filename: 'pb-compiler.js' });
  return (src) => {
    ctx.__src = src;
    try { return vm.runInContext('__compile(__src)', ctx); }
    catch (ex) {
      const where = ex.lineNumber != null ? ` at line ${ex.lineNumber} col ${ex.column}` : '';
      throw new Error(`Pixelblaze compile error: ${ex.description || ex.message}${where}`);
    }
  };
}

// Firmware v4's web UI is a different app: one self-contained compiler in its
// own script block, and none of the v3 anchors above. The page decides which
// tooling to build, not a version number, because the page IS the tooling.
const V4_COMPILER_TAG = '<script id="compiler">';

/**
 * The pattern record version the page's firmware stores: 3 when the page
 * carries v4's compiler block, 2 when it carries v3's (a <script> block
 * defining window.compile), null when it is neither. A marker check only;
 * builds nothing.
 */
export function pageFormat(html) {
  if (html.includes(V4_COMPILER_TAG)) return 3;
  return findV3CompilerScript(html) ? 2 : null;
}

/**
 * v4 compiler: run the page's compiler block in node:vm. Its
 * `window.compile(src)` returns the finished bytecode, so there is no packing
 * step on this side. Returns src -> {program: {format: 3, exports}, bytecode}.
 */
export function makeCompilerV4(html) {
  const start = html.indexOf(V4_COMPILER_TAG);
  if (start < 0) throw new Error('v4 compiler block not found in web UI');
  const from = start + V4_COMPILER_TAG.length;
  const end = html.indexOf('</script>', from);
  if (end < 0) throw new Error('web UI end marker not found: </script> after the compiler block');
  // The bundle encodes source text with TextEncoder; a vm context has none of
  // the host's globals unless they are handed in.
  const ctx = vm.createContext({ window: {}, TextEncoder, TextDecoder });
  vm.runInContext(html.slice(from, end), ctx, { filename: 'pb-compiler-v4.js' });
  const compile = ctx.window.compile;
  if (typeof compile !== 'function') throw new Error('v4 compiler block did not define window.compile');
  return (src) => {
    let r;
    try { r = compile(src); } catch (ex) { throw new Error(`Pixelblaze compile error: ${ex?.message ?? ex}`); }
    // Both keys are always present; a failure is `error` set and `program` null.
    if (r?.error != null) {
      const { message, line, column } = r.error;
      const where = line != null ? ` at line ${line} col ${column}` : '';
      throw new Error(`Pixelblaze compile error: ${message}${where}`);
    }
    if (!r?.program?.bytes) throw new Error('Pixelblaze compile error: the compiler returned no program');
    // Copied out of the vm realm, so callers get plain Buffers and objects.
    const exports = Array.from(r.program.exports, (e) => ({ name: e.name, kind: e.kind, index: e.index }));
    return { program: { format: 3, exports }, bytecode: Buffer.from(r.program.bytes) };
  };
}

/**
 * The tooling a Pixelblaze instance caches, built for whichever firmware the
 * page belongs to. `format` is the record version that firmware stores;
 * `compileToBytes` is what restore conversion compiles with; `build` returns
 * program and bytecode from one compile, for `Pixelblaze#compile`. The v3 side
 * is the same extraction as before, with the same bytes out.
 */
export function makeTooling(html) {
  if (pageFormat(html) === 3) {
    const build = makeCompilerV4(html);
    return {
      format: 3, build,
      compile: (src) => build(src).program,
      compileToBytes: (src) => build(src).bytecode,
      lz: makeLZ(html), lzDecompress: makeLZDecompress(html),
      normalizeMap: normalizeMapV4,
    };
  }
  const compile = makeCompiler(html);
  const build = (src) => {
    const program = { format: 2, ...compile(src) };
    return { program, bytecode: buildBytecode(program) };
  };
  return {
    format: 2, build,
    compile: (src) => build(src).program,
    compileToBytes: (src) => build(src).bytecode,
    lz: makeLZ(html), lzDecompress: makeLZDecompress(html),
    normalizeMap: makeNormalizeMap(html),
  };
}

// v4 bundles LZString as a CommonJS module, `<name>=(exports,module)=>{...}`,
// with minified names that will change between builds. So anchor on the method
// name and take the nearest enclosing two-argument arrow whose body assigns
// `.exports=`. LZString itself is ES5 and has no arrows, so the nearest one
// that encloses the anchor is the module wrapper.
function loadLZStringModule(html) {
  const anchor = html.indexOf('compressToUint8Array:');
  if (anchor < 0) throw new Error('LZString not found in web UI');
  const from = Math.max(0, anchor - 20000);
  const heads = [...html.slice(from, anchor).matchAll(/\(([\w$]+),([\w$]+)\)=>\{/g)].reverse();
  for (const h of heads) {
    const open = from + h.index + h[0].length - 1;
    let close;
    try { close = matchBraces(html, open); } catch { continue; }
    if (close < anchor) continue;
    const wrapper = html.slice(from + h.index, close + 1);
    if (!/\.exports=/.test(wrapper)) continue;
    const ctx = vm.createContext({});
    vm.runInContext(`var module={exports:{}};(${wrapper})(module.exports,module);var s=module.exports;`, ctx, { filename: 'lzstring.js' });
    if (typeof ctx.s?.compressToUint8Array !== 'function' || typeof ctx.s?.decompressFromUint8Array !== 'function') break;
    return ctx;
  }
  throw new Error('LZString module not found in web UI');
}

// Load the device's own LZString object into a fresh vm context (shared by
// makeLZ and makeLZDecompress below), as `s` in either page's layout.
function loadLZString(html) {
  if (pageFormat(html) === 3) return loadLZStringModule(html);
  const vAnchor = html.indexOf('var v=String.fromCharCode,');
  const start = html.lastIndexOf('function n(t,e){', vAnchor);
  const sObj = html.indexOf('s={', vAnchor);
  if (vAnchor < 0 || start < 0 || sObj < 0) throw new Error('LZString not found in web UI');
  const snippet = html.slice(start, matchBraces(html, sObj + 2) + 1) + ';';
  const ctx = vm.createContext({});
  vm.runInContext(snippet, ctx, { filename: 'lzstring.js' });
  return ctx;
}

/**
 * Build lzCompress(str)->Uint8Array using the device's own LZString.compressToUint8Array.
 */
export function makeLZ(html) {
  const ctx = loadLZString(html);
  vm.runInContext('globalThis.__lz = (x)=>Array.from(s.compressToUint8Array(x));', ctx);
  return (str) => Buffer.from(vm.runInContext('__lz', ctx)(str));
}

/**
 * Build lzDecompress(bytes)->str, the inverse of makeLZ (LZString.decompressFromUint8Array) —
 * needed to read a saved pattern's source back off the device (export).
 */
export function makeLZDecompress(html) {
  const ctx = loadLZString(html);
  vm.runInContext('globalThis.__lzd = (arr)=>s.decompressFromUint8Array(Uint8Array.from(arr));', ctx);
  return (bytes) => vm.runInContext('__lzd', ctx)(Array.from(bytes));
}

/**
 * Build normalizeMap(rawCoords, fit) -> {pixelMap, dimensions} using the web
 * UI's own normalizeMap (min/max per dimension, "Fill"/"Contain" fit blend,
 * round to 0..65535) — the device can't run this itself (same reason it
 * can't compile), so setMap/getMap({coords}) must, exactly like the pattern
 * compiler. `$` is stubbed (only `.val()` on "#mapperFit" is real, wired to
 * the `fit` arg) since the DOM doesn't exist headless; `mapperSourceLoaded`
 * is force-reset false each call so the extracted code's own `sendMap()`
 * side effect (fired only when that flag is already true) never triggers —
 * pbz sends the frame itself, from the caller, using the return value.
 */
export function makeNormalizeMap(html) {
  const start = html.indexOf('function normalizeMap(');
  if (start < 0) throw new Error('normalizeMap not found in web UI');
  const braceStart = html.indexOf('{', start);
  const end = matchBraces(html, braceStart);
  const src = html.slice(start, end + 1);
  const chain = { removeClass() { return chain; }, addClass() { return chain; }, find() { return chain; }, text() { return chain; } };
  const ctx = vm.createContext({
    pixelMap: undefined, pixelMapDimensions: 0, pixelMapSmallestRatio: 1,
    mapperSourceLoaded: false, __fit: 0,
    $: (sel) => (sel === '#mapperFit' ? { val: () => String(ctx.__fit) } : chain),
  });
  vm.runInContext(
    src + ';\nfunction __normalize(raw, fit) { __fit = fit; mapperSourceLoaded = false; normalizeMap(raw); return { pixelMap: pixelMap, dimensions: pixelMapDimensions }; }',
    ctx, { filename: 'pb-normalizeMap.js' });
  return (raw, fit = 0) => {
    ctx.__raw = raw;
    return vm.runInContext('__normalize(__raw, ' + fit + ')', ctx);
  };
}
