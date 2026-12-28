/**
 * Cold-Session reads for the Inbox: one pass per log, no Host replay.
 *
 * Per cold Session the Inbox folds a few facts: its own progress projection, the Host `title`,
 * `modelSelection` and `subagentCatalog` units, and the logical header. The Host observation path parses,
 * freezes and folds every row through every registered projection, and the cold build used to run it three
 * times per Session (observeSession, sessionController.state, subagents.listDescendants). Here each v4 log
 * is read once: frame boundaries come from the zstd headers, every frame is decoded through one reused
 * native context, each row is classified by its leading {"type":"…","seq":N bytes, and only the rows these
 * folds read are parsed (about 5% of the bytes on real logs; message content and tool lists are skipped).
 *
 * Anything not handled exactly here yields null and the caller keeps the Host path for that Session: another
 * format generation or layout, a torn or row-splitting frame, a seq gap, an event type the Host would refuse,
 * an unmarked seed cut, a retired request/header.system, an unexpected row shape, a decode failure.
 * Deeper per-row validation of rows this reader skips stays with the Host when the Session is opened.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { constants as bufferConstants } from 'node:buffer';
import { createZstdDecompress, zstdDecompressSync } from 'node:zlib';
import { initialProgress, foldProgress, projectionView } from './model.js';

const ZSTD_MAGIC = 0xFD2FB528;
const DECODE_CHUNK = 1024 * 1024;
/** Longest synchronous stretch before yielding the Host event loop. */
const SLICE_MS = 8;
const LOG_FILENAME = 'session.v4.jsonl.zstd';

/** dsh-session KNOWN_SESSION_EVENT_TYPES of the Host this was written against; an unknown type without the
    envelope's ignorable marker makes the Host refuse the log, so such logs go to the Host path.
    Synced with DSH 0.3.0-rc.2 (adds action-cards/decision and workspace-root/change; neither feeds these folds). */
const KNOWN_EVENT_TYPES = new Set([
  'action-cards/decision', 'agent-preset/selected', 'agent/inbox/spliced', 'approval/asked', 'approval/decided', 'approval/policy',
  'assistant/attempt', 'assistant/message', 'command/done', 'command/run', 'compaction/end', 'compaction/prune',
  'compaction/start', 'compaction/summary', 'deliverables/presented', 'developer/message', 'feedback/message-delete',
  'feedback/message-put', 'feedback/record', 'goal/change', 'hook/invoked', 'hook/result', 'image/offload',
  'job/registered', 'job/settled', 'llm/retry', 'llm/retry-started', 'model/selection', 'permission/preset',
  'plan/mode', 'request/context', 'request/header', 'sandbox/mode', 'schedule/change',
  'session-log-deepseek/delivery-accepted', 'session/end-seed', 'session/title', 'session/title-llm-request',
  'step/end', 'step/start', 'subagent/catalog', 'subagent/descriptor', 'subagent/model-selection-policy',
  'system/message', 'team/member', 'team/message/delivered', 'team/message/queued', 'team/mode', 'team/task',
  'todo/write', 'tool-workflow/agent-end', 'tool-workflow/agent-start', 'tool-workflow/run-end',
  'tool-workflow/run-start', 'tool/call', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start', 'tool/result',
  'turn/end', 'turn/start', 'user/message', 'web/deepseek-search-llm-request', 'working-directory/change',
  'workspace-root/change', 'workspace/changes',
]);
/** Rows parsed whole (all small). */
const PARSED = new Set(['turn/start', 'turn/end', 'model/selection', 'request/context', 'session/title', 'session/end-seed', 'subagent/catalog']);
/** Rows whose bulky members the folds never read. */
const PICKED = { 'user/message': { data: { content: 'skip' } }, 'request/header': { data: { header: { tools: 'skip' } } } };
/** Rows after which an interrupted turn's pending tool calls restart (dsh-session ToolCallRecovery). */
const BOUNDARY = new Set(['turn/start', 'turn/end', 'step/end']);
const IGNORABLE_SUFFIX = Buffer.from(',"ignorable":true}');

/* ---------- Host artifact layout (dsh-session-persistence-jsonl format.ts) ---------- */

function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment');
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    out += ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch) ? ch : '~' + code.toString(16).toUpperCase().padStart(4, '0');
  }
  return out;
}

function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root';
  return `--${slug.slice(0, 251)}--`;
}

/** The current-generation compressed artifact path the Host writes for a Session. */
export function sessionLogPath(root, cwd, id) {
  return join(root, cwd === undefined ? '_no-cwd' : projectKey(cwd), encodeSegment(id), LOG_FILENAME);
}

/** The persistence root, recovered from one artifact path the Host reports for a Session with a cwd. */
export function sessionRootOf(path, cwd, id) {
  const suffix = sessionLogPath('', cwd, id);
  if (!path.endsWith(suffix)) return null;
  const root = path.slice(0, path.length - suffix.length).replace(/[\\/]+$/, '');
  return root || null;
}

/* ---------- zstd frames ---------- */

/**
 * Locate complete zstd frames from their headers without decompressing.
 * @returns {number[] | null} flat [start, end, start, end, ...], or null for a torn or foreign stream.
 */
export function zstdFrameRanges(buf) {
  const out = [];
  const n = buf.length;
  let off = 0;
  while (off < n) {
    if (off + 4 > n) return null;
    const magic = buf.readUInt32LE(off);
    if ((magic & 0xFFFFFFF0) === 0x184D2A50) {
      if (off + 8 > n) return null;
      off += 8 + buf.readUInt32LE(off + 4);
      if (off > n) return null;
      continue;
    }
    if (magic !== ZSTD_MAGIC) return null;
    const start = off;
    let p = off + 4;
    if (p >= n) return null;
    const fhd = buf[p++];
    const fcsFlag = fhd >> 6, single = (fhd >> 5) & 1, checksum = (fhd >> 2) & 1, dictFlag = fhd & 3;
    if (!single) p += 1;
    p += dictFlag === 3 ? 4 : dictFlag;
    p += fcsFlag === 0 ? single : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
    for (;;) {
      if (p + 3 > n) return null;
      const bh = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
      p += 3;
      p += ((bh >> 1) & 3) === 1 ? 1 : (bh >>> 3);
      if (p > n) return null;
      if (bh & 1) break;
    }
    if (checksum) p += 4;
    if (p > n) return null;
    out.push(start, p);
    off = p;
  }
  return out;
}

/** One native zstd context reused across frames (Node exposes multi-frame sync decoding only privately). */
function reusedFrameDecoder() {
  let stream;
  try { stream = createZstdDecompress({ chunkSize: DECODE_CHUNK }); } catch { return null; }
  const errorKey = Reflect.ownKeys(stream).find((key) => typeof key === 'symbol' && key.description === 'kError');
  const handle = stream._handle;
  if (!handle || typeof handle.writeSync !== 'function' || !(stream._writeState instanceof Uint32Array)
    || stream._writeState.length < 2 || typeof stream._defaultFlushFlag !== 'number'
    || errorKey === undefined || stream[errorKey] !== null) { stream.close(); return null; }
  let failure;
  stream.on('error', (error) => { failure ??= error; });
  const output = Buffer.allocUnsafe(DECODE_CHUNK);
  return {
    /** The returned view is scratch memory, valid until the next decode() call. */
    decode(input) {
      let inputOffset = 0, inputRemaining = input.length, total = 0;
      const chunks = [];
      for (;;) {
        handle.writeSync(stream._defaultFlushFlag, input, inputOffset, inputRemaining, output, 0, output.length);
        if (failure) throw failure;
        const internal = stream[errorKey];
        if (internal !== null) throw internal instanceof Error ? internal : new Error('zstd decoder failed');
        const outputAfter = stream._writeState[0];
        const inputAfter = stream._writeState[1];
        const produced = output.length - outputAfter;
        total += produced;
        if (total > bufferConstants.MAX_LENGTH) throw new Error('zstd frame exceeds the Buffer limit');
        if (outputAfter !== 0) {
          if (inputAfter !== 0) throw new Error('zstd frame left trailing input');
          const last = output.subarray(0, produced);
          if (!chunks.length) return last;
          if (produced) chunks.push(Buffer.from(last));
          return Buffer.concat(chunks, total);
        }
        chunks.push(Buffer.from(output));
        inputOffset += inputRemaining - inputAfter;
        inputRemaining = inputAfter;
      }
    },
    close() { stream.close(); },
  };
}

function oneShotFrameDecoder() {
  return { decode: (input) => zstdDecompressSync(input), close() {} };
}

/* One decoder for every read: each frame is decoded and its rows consumed without an await in between, so
   interleaved reads never see each other's scratch output. A failed decoder is dropped and rebuilt. */
let sharedDecoder = null;
function frameDecoder() { return (sharedDecoder ??= reusedFrameDecoder() ?? oneShotFrameDecoder()); }
function dropFrameDecoder() { sharedDecoder?.close(); sharedDecoder = null; }
/** Release the shared native decoder (plugin dispose). */
export function releaseColdLogDecoder() { dropFrameDecoder(); }

let sliceStart = performance.now();
async function yieldIfDue() {
  if (performance.now() - sliceStart < SLICE_MS) return;
  await new Promise((resolve) => setImmediate(resolve));
  sliceStart = performance.now();
}

/* ---------- JSON pieces without parsing what is skipped ---------- */

class RowShapeError extends Error {}

function skipString(buf, i) {
  let j = i + 1;
  for (;;) {
    const q = buf.indexOf(34, j);
    if (q === -1) throw new RowShapeError('unterminated string');
    let k = q - 1, slashes = 0;
    while (buf[k] === 92) { slashes++; k--; }
    if ((slashes & 1) === 0) return q + 1;
    j = q + 1;
  }
}

function skipValue(buf, i, end) {
  const c = buf[i];
  if (c === 34) return skipString(buf, i);
  if (c === 123 || c === 91) {
    let depth = 0;
    while (i < end) {
      const b = buf[i];
      if (b === 34) { i = skipString(buf, i); continue; }
      if (b === 123 || b === 91) depth++;
      else if (b === 125 || b === 93) { depth--; if (depth === 0) return i + 1; }
      i++;
    }
    throw new RowShapeError('unterminated container');
  }
  while (i < end) {
    const b = buf[i];
    if (b === 44 || b === 125 || b === 93 || b === 32 || b === 10 || b === 13 || b === 9) return i;
    i++;
  }
  return i;
}

function skipSpace(buf, i, end) {
  while (i < end) { const b = buf[i]; if (b === 32 || b === 10 || b === 13 || b === 9) i++; else break; }
  return i;
}

/** Parse the object at buf[i]; members named in spec are skipped ('skip') or parsed with a nested spec. */
function pickObject(buf, i, end, spec) {
  if (buf[i] !== 123) throw new RowShapeError('object expected');
  const out = {};
  i = skipSpace(buf, i + 1, end);
  if (buf[i] === 125) return [out, i + 1];
  for (;;) {
    if (buf[i] !== 34) throw new RowShapeError('key expected');
    const keyEnd = skipString(buf, i);
    const key = JSON.parse(buf.utf8Slice(i, keyEnd));
    i = skipSpace(buf, keyEnd, end);
    if (buf[i] !== 58) throw new RowShapeError('colon expected');
    i = skipSpace(buf, i + 1, end);
    const rule = spec?.[key];
    if (rule === 'skip') {
      i = skipValue(buf, i, end);
      out[key] = undefined;
    } else if (rule && typeof rule === 'object' && buf[i] === 123) {
      const [value, next] = pickObject(buf, i, end, rule);
      out[key] = value;
      i = next;
    } else {
      const valueEnd = skipValue(buf, i, end);
      out[key] = JSON.parse(buf.utf8Slice(i, valueEnd));
      i = valueEnd;
    }
    i = skipSpace(buf, i, end);
    if (buf[i] === 44) { i = skipSpace(buf, i + 1, end); continue; }
    if (buf[i] === 125) return [out, i + 1];
    throw new RowShapeError('comma or brace expected');
  }
}

/* ---------- the pass ---------- */

/** seq digits right after {"type":"<type>" — the envelope order every current row uses. */
function rowSeq(buf, q, e) {
  // expect ","seq":
  if (buf[q] !== 34 || buf[q + 1] !== 44 || buf[q + 2] !== 34 || buf[q + 3] !== 115 || buf[q + 4] !== 101
    || buf[q + 5] !== 113 || buf[q + 6] !== 34 || buf[q + 7] !== 58) return -1;
  let i = q + 8, v = 0, digits = 0;
  while (i < e) { const b = buf[i]; if (b < 48 || b > 57) break; v = v * 10 + (b - 48); i++; digits++; }
  return digits && buf[i] === 44 ? v : -1;
}

/** time digits after the seq digits: ,"time":N followed by , or } */
function rowTime(buf, q, e) {
  let i = q + 8;
  while (i < e && buf[i] >= 48 && buf[i] <= 57) i++;
  if (buf[i] !== 44 || buf[i + 1] !== 34 || buf[i + 2] !== 116 || buf[i + 3] !== 105 || buf[i + 4] !== 109
    || buf[i + 5] !== 101 || buf[i + 6] !== 34 || buf[i + 7] !== 58) return null;
  i += 8;
  let v = 0, digits = 0;
  while (i < e) { const b = buf[i]; if (b < 48 || b > 57) break; v = v * 10 + (b - 48); i++; digits++; }
  return digits && (buf[i] === 44 || buf[i] === 125) ? v : null;
}

/**
 * Read one cold v4 Session log once and derive what the Inbox folds from it.
 * @param {string} path - the Session's current-generation artifact.
 * @param {string} sessionId - the Session the caller expects in the header.
 */
export async function readColdSession(path, sessionId) {
  let buf;
  try { buf = await readFile(path); } catch { return null; }
  const frames = zstdFrameRanges(buf);
  if (!frames || frames.length < 2) return null;
  const decoder = frameDecoder();
  try {
    let header = null;
    const rows = [];
    let expectSeq = 0;
    let last = null;
    let openTurn = false;
    let tailFrame = -1, tailOffset = 0;
    for (let f = 0; f < frames.length; f += 2) {
      const out = decoder.decode(buf.subarray(frames[f], frames[f + 1]));
      const len = out.length;
      let s = 0, lastQ = -1, lastEnd = -1;
      while (s < len) {
        const e = out.indexOf(10, s);
        if (e === -1) return null;
        if (e > s) {
          if (header === null) {
            header = JSON.parse(out.utf8Slice(s, e));
            if (header?.type !== 'session' || header.version !== 4 || header.id !== sessionId) return null;
          } else {
            if (out[s] !== 123 || out[s + 1] !== 34 || out[s + 2] !== 116 || out[s + 3] !== 121 || out[s + 4] !== 112
              || out[s + 5] !== 101 || out[s + 6] !== 34 || out[s + 7] !== 58 || out[s + 8] !== 34) return null;
            const q = out.indexOf(34, s + 9);
            if (q === -1 || q >= e) return null;
            const type = out.latin1Slice(s + 9, q);
            const seq = rowSeq(out, q, e);
            if (seq !== expectSeq) return null;
            expectSeq = seq + 1;
            lastQ = q; lastEnd = e;
            if (!KNOWN_EVENT_TYPES.has(type)) {
              const marked = e - s >= IGNORABLE_SUFFIX.length && out.compare(IGNORABLE_SUFFIX, 0, IGNORABLE_SUFFIX.length, e - IGNORABLE_SUFFIX.length, e) === 0;
              if (!marked && JSON.parse(out.utf8Slice(s, e)).ignorable !== true) return null;
            } else if (PARSED.has(type)) {
              rows.push(JSON.parse(out.utf8Slice(s, e)));
            } else if (type in PICKED) {
              const [row, next] = pickObject(out, s, e, PICKED[type]);
              if (next !== e) return null;
              if (type === 'request/header' && (!row.data?.header || 'system' in row.data.header)) return null;
              rows.push(row);
            }
            if (BOUNDARY.has(type)) {
              if (type === 'turn/start') openTurn = true;
              else if (type === 'turn/end') openTurn = false;
              tailFrame = f; tailOffset = e + 1;
            }
          }
        }
        s = e + 1;
      }
      if (lastQ >= 0) {
        const time = rowTime(out, lastQ, lastEnd);
        if (time === null) return null;
        last = { seq: expectSeq - 1, time };
      }
      await yieldIfDue();
    }
    if (!header) return null;
    let tail = [];
    if (openTurn) {
      // Re-decode only the frames after the last boundary: the interrupted turn's pending tool calls and open step.
      for (let f = tailFrame; f < frames.length; f += 2) {
        const out = decoder.decode(buf.subarray(frames[f], frames[f + 1]));
        let s = f === tailFrame ? tailOffset : 0;
        while (s < out.length) {
          const e = out.indexOf(10, s);
          if (e === -1) break;
          if (e > s) {
            const q = out.indexOf(34, s + 9);
            const type = out.latin1Slice(s + 9, q);
            if (type === 'assistant/message' || type === 'tool/call' || type === 'tool/result' || type === 'step/start') tail.push(JSON.parse(out.utf8Slice(s, e)));
          }
          s = e + 1;
        }
      }
    }
    return deriveColdSession(header, rows, last, tail);
  } catch (error) {
    if (!(error instanceof RowShapeError) && !(error instanceof SyntaxError)) dropFrameDecoder();
    return null;
  }
}

/* Mirrors of the Host folds, kept to the versions they were written against:
   title unit v1, modelSelection unit v3, subagentCatalog unit v6, dsh-session openTurnClosers. */
const sameRoute = (a, b) => a.provider === b.provider && a.model === b.model;
const sameModelSelection = (a, b) => a === b || (a !== null && b !== null && sameRoute(a, b) && a.reasoningEffort === b.reasoningEffort);
const toSelection = (provider, model, reasoningEffort) => ({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) });
const selectionOfHeader = ({ config, adapterDefaults }) => toSelection(config.provider, config.model, adapterDefaults?.reasoningEffort === true ? undefined : config.reasoningEffort);

/** The synthetic turn/end the Host appends to a cold log whose final turn never closed (null when balanced). */
function interruptedTurnEnd(rows, last, tail) {
  let openTurn = null;
  for (const row of rows) {
    if (row.type === 'turn/start') openTurn = row.data.turn;
    else if (row.type === 'turn/end') openTurn = null;
  }
  if (openTurn === null || !last) return null;
  // tail = rows after the last turn/start|turn/end|step/end boundary, in order.
  let openStep = null;
  const pending = new Map();
  for (const row of tail) {
    if (row.type === 'step/start') openStep = row.data.step;
    else if (row.type === 'assistant/message') {
      for (const block of row.data.message.content) if (block.type === 'tool-call') pending.set(block.id, { turn: row.data.turn, step: row.data.step });
    } else if (row.type === 'tool/call') {
      const entry = pending.get(row.data.callId);
      if (entry) entry.callSeq = row.seq;
    } else if (row.type === 'tool/result') {
      const callId = row.data.message.source.callId;
      const entry = pending.get(callId);
      if (row.surfaceOp === 'append' && entry !== undefined && entry.turn === row.data.turn && entry.step === row.data.step) pending.delete(callId);
    }
  }
  const seq = last.seq + pending.size + (openStep !== null ? 1 : 0) + 1;
  return { type: 'turn/end', seq, time: last.time, data: { turn: openTurn, reason: { kind: 'interrupted' } } };
}

/** Exported for tests: derive the folded values from the parsed header and folded rows. */
export function deriveColdSession(physicalHeader, rows, last, tail) {
  const { type: _type, ...header } = physicalHeader;
  let inheritedEventCount = 0;
  if (header.isSeeded) {
    let marker = null;
    for (const row of rows) if (row.type === 'session/end-seed' && row.data?.inherited === true) marker = row.seq;
    if (marker === null) return null;
    inheritedEventCount = marker;
  }
  const closer = interruptedTurnEnd(rows, last, tail);
  const events = closer ? [...rows, closer] : rows;
  let progress = initialProgress(inheritedEventCount, header.id);
  let title = null;
  let selection = { lastUsed: null, pending: null };
  const catalog = [];
  for (const event of events) {
    progress = foldProgress(progress, event);
    if (event.type === 'session/title') title = event.data.title;
    else if (event.type === 'model/selection') {
      if (!sameModelSelection(selection.pending, event.data)) selection = { ...selection, pending: event.data };
    } else if (event.type === 'request/header') {
      const lastUsed = selectionOfHeader(event.data.header);
      const pending = sameModelSelection(selection.pending, lastUsed) ? null : selection.pending;
      if (!(sameModelSelection(selection.lastUsed, lastUsed) && pending === selection.pending)) selection = { lastUsed, pending };
    } else if (event.type === 'subagent/catalog' && event.seq >= inheritedEventCount) {
      const { version: _version, childId, childCreatedAt, ...descriptor } = event.data;
      catalog.push({ id: childId, createdAt: childCreatedAt, ...descriptor });
    }
  }
  return {
    header, inheritedEventCount, progress: projectionView(progress), title,
    modelSelection: { lastUsed: selection.lastUsed, next: selection.pending ?? selection.lastUsed },
    catalog,
  };
}

/**
 * Mirror of dsh-subagent listDescendants over per-parent catalogs: stable pre-order, first visit wins,
 * external children are leaves, unknown modes and unreadable parents become diagnostics.
 * @param {string} rootId
 * @param {(id: string) => Promise<object[]>} catalogOf - rejects for an unreadable parent; errors with `fatal` propagate.
 */
export async function listCatalogDescendants(rootId, catalogOf) {
  const stack = (await catalogOf(rootId)).map((entry) => ({ entry, parentId: rootId, depth: 1 })).reverse();
  const visited = new Set([rootId]);
  const result = [];
  for (let position = stack.pop(); position !== undefined; position = stack.pop()) {
    const { entry, parentId, depth } = position;
    if (visited.has(entry.id)) continue;
    visited.add(entry.id);
    let children;
    try {
      children = entry.mode === 'external' ? [] : await catalogOf(entry.id);
    } catch (error) {
      if (error?.fatal) throw error;
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      result.push({ kind: 'diagnostic', id: entry.id, parentId, depth,
        reason: code === 'SESSION_QUERY_CORRUPT_SESSION' || code === 'SESSION_QUERY_SOURCE_CONFLICT' ? 'corrupt' : 'unavailable' });
      continue;
    }
    if (entry.mode === 'unknown') {
      result.push({ kind: 'diagnostic', id: entry.id, parentId, depth, reason: 'unsupported' });
    } else {
      const { createdAt: _createdAt, ...identity } = entry;
      result.push({ ...identity, kind: 'child', parentId, depth, hasChildren: children.length > 0 });
    }
    for (const child of [...children].reverse()) stack.push({ entry: child, parentId: entry.id, depth: depth + 1 });
  }
  return result;
}
