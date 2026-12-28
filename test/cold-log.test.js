import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import T3InboxService from '../index.js';
import {
  readColdSession, deriveColdSession, listCatalogDescendants, sessionLogPath, sessionRootOf, zstdFrameRanges,
} from '../lib/cold-log.js';

const CHECKSUM = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };

/** Rows with contiguous seqs from 0, as the Host writes them. */
function rows(...specs) {
  return specs.map((spec, seq) => ({ type: spec.type, seq, time: 1_000 + seq, data: spec.data, ...(spec.extra ?? {}) }));
}
/** A v4 artifact: a header frame, then one zstd frame per batch of rows. */
function artifact(header, events, batch = 3) {
  const lines = [JSON.stringify({ type: 'session', version: 4, ...header }), ...events.map((event) => JSON.stringify(event))];
  const frames = [[lines[0]]];
  for (let i = 1; i < lines.length; i += batch) frames.push(lines.slice(i, i + batch));
  return Buffer.concat(frames.map((frame) => zstdCompressSync(Buffer.from(frame.join('\n') + '\n'), CHECKSUM)));
}
async function onDisk(buf) {
  const dir = await mkdtemp(join(tmpdir(), 't3i-cold-'));
  const path = join(dir, 'session.v4.jsonl.zstd');
  await writeFile(path, buf);
  return { path, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
/** Reference: decode every frame, parse every row, fold through the same derivation. */
function reference(buf) {
  const ranges = zstdFrameRanges(buf);
  const text = Buffer.concat(Array.from({ length: ranges.length / 2 }, (_, i) => zstdDecompressSync(buf.subarray(ranges[2 * i], ranges[2 * i + 1])))).toString('utf8');
  const [head, ...rest] = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const folded = new Set(['turn/start', 'turn/end', 'model/selection', 'request/context', 'request/header', 'user/message', 'session/title', 'session/end-seed', 'subagent/catalog']);
  let boundary = -1;
  rest.forEach((row, i) => { if (row.type === 'turn/start' || row.type === 'turn/end' || row.type === 'step/end') boundary = i; });
  const tail = rest.slice(boundary + 1).filter((row) => ['assistant/message', 'tool/call', 'tool/result', 'step/start'].includes(row.type));
  const last = rest.length ? { seq: rest.at(-1).seq, time: rest.at(-1).time } : null;
  return deriveColdSession(head, rest.filter((row) => folded.has(row.type)), last, tail);
}

const header = { id: 'root-1', createdAt: 900, cwd: 'C:\\work\\proj', isSeeded: false, delegationDepth: 0 };
const big = 'x'.repeat(5_000);
const busyLog = rows(
  { type: 'model/selection', data: { provider: 'p1', model: 'm1' } },
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'step/start', data: { turn: 1, step: 1 } },
  { type: 'system/message', data: { turn: 1, step: 1, message: { role: 'system', content: big } }, extra: { surfaceOp: 'append' } },
  { type: 'user/message', data: { content: [{ type: 'text', text: 'he said "source":{"kind":"x"} \\ "quoted" \u2028 ok' }, { type: 'image', source: { kind: 'base64', data: big } }], source: { kind: 'user' }, role: 'user', id: 'u1' }, extra: { surfaceOp: 'append' } },
  { type: 'request/header', data: { header: { config: { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, tools: [{ name: 't', description: 'mentions "config":{"provider":"evil"}', schema: { a: [1, { b: '}' }] } }], adapterDefaults: { reasoningEffort: true } }, reason: 'initial' } },
  { type: 'request/context', data: { provider: 'p1', model: 'm1', contextWindow: 1000 } },
  { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: big }, { type: 'tool-call', id: 'c1', name: 'x', input: {} }] } }, extra: { surfaceOp: 'append' } },
  { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1' } },
  { type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: big }] } }, extra: { surfaceOp: 'append' } },
  { type: 'step/end', data: { turn: 1, step: 1 } },
  { type: 'session/title', data: { title: 'First title' } },
  { type: 'subagent/catalog', data: { version: 3, childId: 'child-1', childCreatedAt: 5, mode: 'continuable', label: 'helper', name: 'helper' } },
  { type: 'subagent/catalog', data: { version: 3, childId: 'ext-1', childCreatedAt: 6, mode: 'external', label: 'ext' } },
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } },
  { type: 'plugin:demo/note', data: { anything: true }, extra: { ignorable: true } },
  { type: 'user/message', data: { content: [{ type: 'text', text: 'relay' }], source: { kind: 'user-rpc', principal: { kind: 'guest' } }, role: 'user', id: 'u2' } },
  { type: 'model/selection', data: { provider: 'p2', model: 'm2' } },
  { type: 'turn/start', data: { turn: 2 } },
  { type: 'request/header', data: { header: { config: { provider: 'p2', model: 'm2' }, tools: [] }, reason: 'model-change' } },
  { type: 'session/title', data: { title: 'Second title' } },
  { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
);

test('one-pass cold read equals parsing and folding every row', async () => {
  const buf = artifact(header, busyLog);
  const { path, cleanup } = await onDisk(buf);
  try {
    const value = await readColdSession(path, 'root-1');
    assert.ok(value);
    assert.deepEqual(value, reference(buf));
    assert.deepEqual(value.header, { version: 4, ...header });
    assert.equal(value.title, 'Second title');
    assert.deepEqual(value.modelSelection, { lastUsed: { provider: 'p2', model: 'm2' }, next: { provider: 'p2', model: 'm2' } });
    assert.equal(value.progress.latestFailure.seq, 14);
    assert.equal(value.progress.latestResult.seq, 21);
    assert.equal(value.progress.latestHumanInput.messageId, 'u1');
    assert.deepEqual(value.progress.providerHistory, [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }]);
    assert.deepEqual(value.catalog.map((entry) => [entry.id, entry.mode, entry.label]), [['child-1', 'continuable', 'helper'], ['ext-1', 'external', 'ext']]);
  } finally { await cleanup(); }
});

test('event types added in DSH 0.3 keep the one-pass read instead of falling back to the Host', async () => {
  const log = rows(
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'workspace-root/change', data: { cwd: 'C:\\work\\other' } },
    { type: 'action-cards/decision', data: { cardId: 'card-1', choice: 'accept' } },
    { type: 'session/title', data: { title: 'Moved' } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  );
  const buf = artifact(header, log);
  const { path, cleanup } = await onDisk(buf);
  try {
    const value = await readColdSession(path, 'root-1');
    assert.ok(value);
    assert.deepEqual(value, reference(buf));
    assert.equal(value.title, 'Moved');
  } finally { await cleanup(); }
});

test('an interrupted final turn gets the Host closer: pending tool results and the open step precede its turn/end', async () => {
  const log = rows(
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
    { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'x', input: {} }, { type: 'tool-call', id: 'c3', name: 'y', input: {} }] } }, extra: { surfaceOp: 'append' } },
    { type: 'tool/call', data: { turn: 2, step: 1, callId: 'c2' } },
    { type: 'tool/result', data: { turn: 2, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'c3' }, content: [] } }, extra: { surfaceOp: 'append' } },
  );
  const buf = artifact(header, log, 2);
  const { path, cleanup } = await onDisk(buf);
  try {
    const value = await readColdSession(path, 'root-1');
    assert.deepEqual(value, reference(buf));
    // last real seq 6, one unanswered call (c2), one open step: closer turn/end at 6 + 1 + 1 + 1
    assert.deepEqual(value.progress.latestResult, { seq: 9, time: 1_006, sessionId: 'root-1', kind: 'turn-end', turn: 2, reason: { kind: 'interrupted' } });
  } finally { await cleanup(); }
});

test('a seeded log keeps its inherited prefix out of progress and catalog but not out of title or model selection', async () => {
  const log = rows(
    { type: 'session/title', data: { title: 'Inherited title' } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'subagent/catalog', data: { version: 3, childId: 'old-child', childCreatedAt: 1, mode: 'continuable', label: 'old' } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } },
    { type: 'session/end-seed', data: { inherited: true } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  );
  const buf = artifact({ ...header, isSeeded: true }, log);
  const { path, cleanup } = await onDisk(buf);
  try {
    const value = await readColdSession(path, 'root-1');
    assert.deepEqual(value, reference(buf));
    assert.equal(value.inheritedEventCount, 4);
    assert.equal(value.progress.latestFailure, null);
    assert.equal(value.progress.latestResult.seq, 6);
    assert.deepEqual(value.catalog, []);
    assert.equal(value.title, 'Inherited title');
  } finally { await cleanup(); }
});

test('logs the Host would refuse or that need its recovery fall back (null)', async (t) => {
  const cases = {
    'unknown type without the ignorable marker': artifact(header, rows({ type: 'superagent/managed', data: {} }, { type: 'turn/start', data: { turn: 1 } })),
    'seq gap': artifact(header, rows({ type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }).map((row) => (row.seq === 1 ? { ...row, seq: 2 } : row))),
    'retired request/header.system': artifact(header, rows({ type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' }, system: 'old', tools: [] }, reason: 'initial' } })),
    'older format generation': Buffer.concat([zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', version: 3, ...header }) + '\n'), CHECKSUM), zstdCompressSync(Buffer.from('{"type":"turn/start","seq":0,"time":1,"data":{"turn":1}}\n'), CHECKSUM)]),
    'seeded without a marked cut': artifact({ ...header, isSeeded: true }, rows({ type: 'turn/start', data: { turn: 1 } })),
    'header for another Session': artifact({ ...header, id: 'someone-else' }, rows({ type: 'turn/start', data: { turn: 1 } })),
  };
  const good = artifact(header, busyLog);
  cases['torn final frame'] = good.subarray(0, good.length - 7);
  const line = JSON.stringify({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } });
  cases['row split across frames'] = Buffer.concat([
    zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', version: 4, ...header }) + '\n'), CHECKSUM),
    zstdCompressSync(Buffer.from(line.slice(0, 10)), CHECKSUM),
    zstdCompressSync(Buffer.from(line.slice(10) + '\n'), CHECKSUM),
  ]);
  for (const [name, buf] of Object.entries(cases)) {
    await t.test(name, async () => {
      const { path, cleanup } = await onDisk(buf);
      try { assert.equal(await readColdSession(path, 'root-1'), null); } finally { await cleanup(); }
    });
  }
  await t.test('missing file', async () => { assert.equal(await readColdSession(join(tmpdir(), 'no-such-t3i', 'x.zstd'), 'root-1'), null); });
});

test('artifact paths follow the Host persistence layout and give back the root', () => {
  const root = join(tmpdir(), 'sessions');
  assert.equal(sessionLogPath(root, 'C:\\Users\\me\\My Project~1', 'a/b.c'), join(root, '--C-Users-me-My~0020Project~007E1--', 'a~002Fb.c', 'session.v4.jsonl.zstd'));
  assert.equal(sessionLogPath(root, '/srv/app', '..'), join(root, '--srv-app--', '~002E~002E', 'session.v4.jsonl.zstd'));
  assert.equal(sessionLogPath(root, undefined, 'x'), join(root, '_no-cwd', 'x', 'session.v4.jsonl.zstd'));
  assert.equal(sessionRootOf(sessionLogPath(root, '/srv/app', 'id-1'), '/srv/app', 'id-1'), root);
  assert.equal(sessionRootOf(join(root, 'elsewhere', 'session.v4.jsonl.zstd'), '/srv/app', 'id-1'), null);
});

test('descendants mirror the Host walk: pre-order, first visit wins, external leaves, diagnostics for unreadable parents', async () => {
  const catalogs = {
    root: [{ id: 'a', mode: 'continuable', label: 'A', createdAt: 1 }, { id: 'x', mode: 'external', label: 'X', createdAt: 2 }, { id: 'u', mode: 'unknown', createdAt: 3 }, { id: 'gone', mode: 'continuable', label: 'G', createdAt: 4 }],
    a: [{ id: 'a1', mode: 'one-shot', label: 'A1', createdAt: 5 }, { id: 'a', mode: 'continuable', label: 'again', createdAt: 6 }],
    a1: [], u: [],
  };
  const catalogOf = async (id) => { if (catalogs[id]) return catalogs[id]; throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' }); };
  const listed = await listCatalogDescendants('root', catalogOf);
  assert.deepEqual(listed.map((item) => [item.kind, item.id, item.reason ?? item.label]), [
    ['child', 'a', 'A'], ['child', 'a1', 'A1'], ['child', 'x', 'X'], ['diagnostic', 'u', 'unsupported'], ['diagnostic', 'gone', 'unavailable'],
  ]);
  await assert.rejects(listCatalogDescendants('root', async (id) => { if (id === 'root') return catalogs.root; throw Object.assign(new Error('no catalog unit'), { fatal: true }); }), /no catalog unit/);
});

/* ---------- service level: the cold build reads each log once and matches the Host path ---------- */

async function sessionStore() {
  const root = await mkdtemp(join(tmpdir(), 't3i-store-'));
  const cwd = join(root, 'proj');
  const logs = {
    'root-1': [{ id: 'root-1', createdAt: 900, cwd, isSeeded: false, delegationDepth: 0 }, busyLog],
    'child-1': [{ id: 'child-1', createdAt: 950, cwd, parentSession: 'root-1', isSeeded: false, origin: 'subagent', delegationDepth: 1 }, rows(
      { type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'helper' } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    )],
    'solo-2': [{ id: 'solo-2', createdAt: 800, cwd, isSeeded: false, delegationDepth: 0 }, rows(
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } },
    )],
  };
  const bufs = {};
  for (const [id, [head, events]] of Object.entries(logs)) {
    const path = sessionLogPath(root, cwd, id);
    await mkdir(dirname(path), { recursive: true });
    bufs[id] = artifact(head, events);
    await writeFile(path, bufs[id]);
  }
  return { root, cwd, bufs, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function serviceOver(store, { hostPath }) {
  const calls = { observe: 0, state: 0, tree: 0, stat: 0, writes: 0 };
  const records = new Map();
  const table = {
    get: (id) => records.get(id),
    entries: () => records.entries(),
    put: async (id, value) => { calls.writes++; records.set(id, structuredClone(value)); },
    update: async (id, fn) => { calls.writes++; const next = fn(records.get(id)); if (next !== undefined) records.set(id, structuredClone(next)); return next; },
  };
  const truth = Object.fromEntries(Object.entries(store.bufs).map(([id, buf]) => [id, reference(buf)]));
  const service = Object.create(T3InboxService.prototype);
  service.ctx = {
    get: (name) => (name === 'sessionPersistence' && !hostPath ? {
      stat: async (id) => { calls.stat++; return { formatStatus: 'current', location: { kind: 'jsonl', path: sessionLogPath(store.root, store.cwd, id) } }; },
    } : undefined),
    sessions: { get: () => undefined },
    typertGateway: { getPendingRemoteEvents: () => [] },
    workspaceRegistry: { list: () => [] },
    sessionController: {
      list: async () => ({ items: Object.keys(store.bufs).map((id) => ({ sessionId: id, cwd: store.cwd, updatedAt: 1_000, blank: false, ...(id.startsWith('child') ? { origin: 'subagent' } : {}), projections: { values: { title: truth[id].title } } })) }),
      state: async () => { calls.state++; return { active: false, running: false, queue: null, pendingInput: [] }; },
    },
    sessionQuery: {
      observeSession: async (id) => {
        calls.observe++;
        const value = truth[id];
        if (!value) throw Object.assign(new Error(`session "${id}" not found`), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
        return { header: value.header, projections: { values: { t3InboxProgress: value.progress, title: value.title, modelSelection: value.modelSelection, subagentCatalog: value.catalog } }, [Symbol.dispose]() {} };
      },
    },
    subagents: {
      listDescendants: async (id) => { calls.tree++; return listCatalogDescendants(id, async (child) => { const value = truth[child]; if (!value) throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' }); return value.catalog; }); },
    },
  };
  Object.assign(service, {
    generation: 'gen-1', contextSecret: 'secret', pending: new Map(), ownerEpochs: new Map(), followers: new Set(), memberCache: new Map(),
    rootSummaries: new Map(), lastSnapshotSignature: null, internalDomainWrites: 0, snapshotMutationEpoch: 0, stats: {}, refreshing: null, refreshAgain: false,
    domain: { table: () => table }, initialEnrolledAt: 1,
    currentSnapshot: { schemaVersion: 1, generation: 'gen-1', revision: 0, phase: 'building', error: null, cards: [], receipts: [] },
  });
  service.readSnoozeSettings = () => null;
  return { service, calls, records };
}

const withoutTokens = (cards) => cards.map(({ context: _context, ...card }) => card);

test('the cold build reads each cold log once, skips Host replays, and builds the same cards as the Host path', async () => {
  const store = await sessionStore();
  try {
    const host = serviceOver(store, { hostPath: true });
    const viaHost = await host.service.buildSnapshot();
    assert.ok(host.calls.observe > 0 && host.calls.state > 0 && host.calls.tree > 0);
    const cold = serviceOver(store, { hostPath: false });
    const viaLogs = await cold.service.buildSnapshot();
    assert.deepEqual(withoutTokens(viaLogs.cards), withoutTokens(viaHost.cards));
    // only the external child (no local log) reaches the Host, as a not-found member
    assert.equal(cold.calls.state, 0);
    assert.equal(cold.calls.tree, 0);
    assert.equal(cold.calls.observe, 1);
    const rootCard = viaLogs.cards.find((card) => card.sessionId === 'root-1');
    assert.deepEqual(rootCard.members.map((member) => member.sessionId), ['root-1', 'child-1', 'ext-1']);
    assert.equal(rootCard.treeError, 'External subagent progress is unavailable');
  } finally { await store.cleanup(); }
});

test('a restart (new generation) does not rewrite records whose members did not change', async () => {
  const store = await sessionStore();
  try {
    const first = serviceOver(store, { hostPath: false });
    await first.service.buildSnapshot();
    const writesAfterFirstBuild = first.calls.writes;
    assert.ok(writesAfterFirstBuild > 0);
    const restarted = serviceOver(store, { hostPath: false });
    for (const [id, value] of first.records) restarted.records.set(id, structuredClone(value));
    restarted.service.generation = 'gen-2';
    await restarted.service.buildSnapshot();
    assert.equal(restarted.calls.writes, 0);
  } finally { await store.cleanup(); }
});

test('a member retired before this process stays unavailable; one seen by this process keeps its runtime', async () => {
  const store = await sessionStore();
  try {
    const { service, records } = serviceOver(store, { hostPath: false });
    await service.buildSnapshot();
    const saved = records.get('solo-2');
    const ghost = (id, generation) => ({ progress: { ...saved.knownMembers['solo-2'].progress, sessionId: id, latestResult: { seq: 99, time: 5, sessionId: id, kind: 'turn-end', turn: 9, reason: { kind: 'completed' } } }, label: id, runtime: { running: false, queue: [], startedAt: 5, completeness: 'complete' }, pending: [], lastSeenGeneration: generation });
    records.set('solo-2', { ...saved, knownMembers: { ...saved.knownMembers, 'gone-before': ghost('gone-before', 'gen-0'), 'gone-now': ghost('gone-now', 'gen-0') } });
    service.seenMembers.add('gone-now');
    const next = await service.buildSnapshot();
    const card = next.cards.find((item) => item.sessionId === 'solo-2');
    const retired = Object.fromEntries(card.members.filter((member) => member.retired).map((member) => [member.sessionId, member.runtime.completeness]));
    assert.deepEqual(retired, { 'gone-before': 'unavailable', 'gone-now': 'complete' });
  } finally { await store.cleanup(); }
});
