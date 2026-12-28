import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const requirePeer = createRequire(import.meta.url);

const { JSDOM } = requirePeer('jsdom');
const baseDom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://127.0.0.1:59293/' });
globalThis.window = baseDom.window;
globalThis.document = baseDom.window.document;
globalThis.HTMLElement = baseDom.window.HTMLElement;
globalThis.Node = baseDom.window.Node;
globalThis.localStorage = baseDom.window.localStorage;
const React = requirePeer('react');
const { act } = React;
const ReactDOM = requirePeer('react-dom');
const ReactDOMClient = requirePeer('react-dom/client');

function makeSource(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    set: (next) => { value = next; for (const fn of [...listeners]) fn(); },
  };
}

function loadClientPlugin(targetWindow) {
  const code = fs.readFileSync(path.resolve(import.meta.dirname, '../client.js'), 'utf8');
  let loaded = null;
  targetWindow.__ModuleLoader__ = { load(def) { loaded = def; } };
  new Function('window', code)(targetWindow);
  assert.ok(loaded && typeof loaded.factory === 'function', 'client.js must register a ModuleLoader factory');
  const zodMod = requirePeer('zod');
  return loaded.factory((name) => {
    if (name === 'react') return React;
    if (name === 'react-dom') return ReactDOM;
    if (name === 'zod') return zodMod;
    throw new Error(`Unexpected module request: ${name}`);
  });
}

function makeCard(id, overrides = {}) {
  return {
    sessionId: id,
    title: overrides.title ?? `Thread ${id}`,
    cwd: overrides.cwd ?? 'D:\\repo\\proj-a',
    workspaceId: overrides.workspaceId ?? 'ws-a',
    section: overrides.section ?? 'active',
    pinned: overrides.pinned ?? false,
    needsYou: false,
    running: overrides.running ?? false,
    waiting: overrides.waiting ?? false,
    blank: overrides.blank ?? false,
    archived: overrides.archived ?? false,
    canSettle: overrides.canSettle ?? (overrides.section !== 'settled' && !overrides.running),
    canSnooze: overrides.canSnooze ?? true,
    completeness: 'complete',
    context: `ctx-${id}`,
    members: [],
    pending: [],
    newResult: overrides.newResult ?? false,
    manualUnread: overrides.manualUnread ?? false,
    unreadAt: overrides.unreadAt ?? null,
    result: overrides.result ?? { seq: 10, time: 2000, sessionId: id, kind: 'turn-end', turn: 1, reason: { kind: 'completed' } },
    settledAt: overrides.section === 'settled' ? (overrides.settledAt ?? 5000) : null,
    sortAt: overrides.sortAt ?? 5000,
    revision: 1,
    settledThrough: {},
    runtime: { running: Boolean(overrides.running), queue: [], completeness: 'complete' },
    ...overrides,
  };
}

function makeSessionStatusMock({ initial = [], ready = true, autoEcho = false, markImpl = null } = {}) {
  const mapSource = makeSource(new Map(initial));
  const readySource = makeSource(ready);
  const readingState = makeSource({
    ready,
    items: Object.fromEntries(initial.map(([id, entry]) => [
      id,
      {
        sessionId: id,
        completedTurn: entry.completionUnread ? 2 : 1,
        readTurn: entry.completionUnread ? 1 : 2,
        manualUnread: Boolean(entry.completionUnread),
        failed: Boolean(entry.completionFailed),
      },
    ])),
  });
  const markCalls = [];
  const status = {
    getSnapshot: mapSource.getSnapshot,
    subscribe: mapSource.subscribe,
    readingReady: readySource,
    reading: { state: readingState },
    markCalls,
    setReady(nextReady) {
      readySource.set(nextReady);
      readingState.set({ ...readingState.getSnapshot(), ready: nextReady });
    },
    setEntry(sessionId, entry) {
      const next = new Map(mapSource.getSnapshot());
      if (entry == null) next.delete(sessionId);
      else next.set(sessionId, entry);
      const prevItems = readingState.getSnapshot().items;
      const nextItems = { ...prevItems };
      if (entry == null) delete nextItems[sessionId];
      else {
        nextItems[sessionId] = {
          sessionId,
          completedTurn: entry.completionUnread ? 2 : 1,
          readTurn: entry.completionUnread ? 1 : 2,
          manualUnread: Boolean(entry.completionUnread),
          failed: Boolean(entry.completionFailed),
        };
      }
      readingState.set({ ...readingState.getSnapshot(), items: nextItems });
      mapSource.set(next);
    },
    async mark(sessionId, unread) {
      markCalls.push({ sessionId, unread });
      if (markImpl) {
        const res = await markImpl(sessionId, unread);
        if (autoEcho) status.setEntry(sessionId, { running: false, pendingInteraction: undefined, completionUnread: Boolean(unread), completionFailed: false });
        return res;
      }
      if (autoEcho) {
        status.setEntry(sessionId, { running: false, pendingInteraction: undefined, completionUnread: Boolean(unread), completionFailed: false });
      }
    },
  };
  return status;
}

function makeDataTransfer() {
  const store = new Map();
  let dragImage = null;
  return {
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    setData(type, val) { store.set(type, String(val)); },
    getData(type) { return store.get(type) ?? ''; },
    clearData(type) { if (type) store.delete(type); else store.clear(); },
    setDragImage(el, x, y) { dragImage = { el, x, y }; },
    get types() { return [...store.keys()]; },
    get _dragImage() { return dragImage; },
  };
}

async function mountFixture({
  cards,
  locale = 'en',
  sessionsExtra = {},
  serviceSeparator = '.',
  sessionStatus = null,
  injectSessionStatusViaCordis = true,
  remoteAccessMarkAllowed = true,
  activeSessionId = null,
  windowsTitlebar = false,
} = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1:59293/' });
  if (windowsTitlebar) dom.window.document.documentElement.setAttribute('data-windows-titlebar', '');
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  globalThis.Event = dom.window.Event;
  globalThis.MouseEvent = dom.window.MouseEvent;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const plugin = loadClientPlugin(dom.window);
  const panelInfo = makeSource({ activePanelId: null });
  const workspaces = makeSource({
    items: [
      { workspaceId: 'ws-a', title: 'Project A', path: 'D:\\repo\\proj-a' },
      { workspaceId: 'ws-b', title: 'Project B', path: 'D:\\repo\\proj-b' },
    ],
    pinnedSessionIds: cards.filter((c) => c.pinned).map((c) => c.sessionId),
    archivedSessionIds: cards.filter((c) => c.archived).map((c) => c.sessionId),
  });
  const initialById = Object.fromEntries(cards.map((c) => [
    c.sessionId,
    {
      id: c.sessionId,
      title: c.title,
      blank: Boolean(c.blank),
      running: Boolean(c.running),
      updatedAt: c.sortAt ?? 5000,
      retainedBy: activeSessionId === c.sessionId ? { mainView: 1 } : {},
    },
  ]));
  const sessions = makeSource({ ids: cards.map((c) => c.sessionId), byId: initialById, phase: 'ready' });
  const localeSrc = makeSource({ id: locale });
  const dictionaries = {};
  const registered = [];
  const disposers = [];
  const actCalls = [];
  const openedSessions = [];
  const startedSessions = [];

  let currentSnap = {
    schemaVersion: 1,
    generation: 'gen-compat-test',
    revision: 1,
    phase: 'ready',
    error: null,
    receipts: [],
    snoozeSettings: { revision: 0, presets: [] },
    capabilities: { pendingIdentity: false, durableTree: true, awaitedWork: false },
    cards: structuredClone(cards),
  };
  const streamListeners = new Set();
  const pushSnapshot = (nextSnap) => {
    currentSnap = nextSnap;
    for (const fn of streamListeners) fn(structuredClone(nextSnap));
  };

  const remote = {
    snapshot: async () => ({ ok: true, value: structuredClone(currentSnap) }),
    follow: async function* (_req, signal) {
      const queue = [structuredClone(currentSnap)];
      let wake = null;
      const onSnap = (snap) => {
        queue.push(snap);
        if (wake) { const r = wake; wake = null; r(); }
      };
      streamListeners.add(onSnap);
      try {
        while (!signal?.aborted) {
          if (queue.length) yield queue.shift();
          else {
            await new Promise((resolve) => {
              wake = resolve;
              signal?.addEventListener('abort', resolve, { once: true });
            });
          }
        }
      } finally {
        streamListeners.delete(onSnap);
      }
    },
    act: async (req) => {
      actCalls.push(req);
      const nextCards = currentSnap.cards.map((c) => {
        if (c.sessionId !== req.sessionId) return c;
        if (req.kind === 'settle') return { ...c, section: 'settled', settledAt: Date.now(), canSettle: false, manualUnread: false, unreadAt: null, revision: c.revision + 1 };
        if (req.kind === 'restore') return { ...c, section: 'active', settledAt: null, canSettle: true, revision: c.revision + 1 };
        if (req.kind === 'mark-unread') return { ...c, manualUnread: true, unreadAt: Date.now(), revision: c.revision + 1 };
        if (req.kind === 'clear-unread') return { ...c, manualUnread: false, unreadAt: null, revision: c.revision + 1 };
        return c;
      });
      pushSnapshot({ ...currentSnap, revision: currentSnap.revision + 1, cards: nextCards });
      const updated = nextCards.find((c) => c.sessionId === req.sessionId);
      return {
        ok: true,
        value: {
          status: 'committed',
          operationId: req.operationId,
          revision: updated?.revision ?? 2,
          effect: 'effective',
          receipt: {
            operationId: req.operationId,
            committedAt: Date.now(),
            expiresAt: Date.now() + 5000,
            revision: updated?.revision ?? 2,
            before: { settledThrough: {}, settledAt: null, snooze: null },
          },
        },
      };
    },
  };

  const remoteAccess = {
    source: (_kind, _id, endpoint) => {
      const allowed = endpoint === 'sessionStatus/mark'
        ? (typeof remoteAccessMarkAllowed === 'function' ? remoteAccessMarkAllowed(_id) : remoteAccessMarkAllowed)
        : true;
      return makeSource(allowed);
    },
  };

  const ctx = {
    remote: { $mount: async () => {} },
    get: (name) => {
      if (name === `remote${serviceSeparator}t3InboxPlus`) return remote;
      if (name === 'remoteAccess') return remoteAccess;
      if (name === `uiSession${serviceSeparator}sessionStatus` && sessionStatus) return sessionStatus;
      return undefined;
    },
    remoteAccess,
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {}; },
    on() { return () => {}; },
    ...(injectSessionStatusViaCordis ? {
      inject(deps, fn) {
        const statusKey = `uiSession${serviceSeparator}sessionStatus`;
        if (Array.isArray(deps) && deps.includes(statusKey) && sessionStatus) {
          const scope = {
            get: (name) => (name === statusKey ? sessionStatus : undefined),
            effect: ctx.effect,
          };
          fn(scope);
        }
      },
    } : {
      ...(sessionStatus ? { uiSession: { sessionStatus } } : {}),
    }),
    locale: {
      register: (_ns, lang, dict) => { dictionaries[lang] = dict; return () => {}; },
      getLocale: localeSrc.getSnapshot,
      subscribe: localeSrc.subscribe,
    },
    layout: {
      panelInfo,
      selectPanel(id) { panelInfo.set({ activePanelId: id }); },
    },
    workspaces: { list: workspaces },
    sessions: { list: sessions, ...sessionsExtra },
    uiWorkspace: {
      openSession(id) {
        openedSessions.push(id);
        const cur = sessions.getSnapshot();
        const nextById = {};
        for (const [sid, item] of Object.entries(cur.byId)) {
          nextById[sid] = { ...item, retainedBy: sid === id ? { mainView: 1 } : {} };
        }
        sessions.set({ ...cur, byId: nextById });
      },
      startSession(wsId) { startedSessions.push(wsId); },
    },
    cordisInspect: { register: () => () => {} },
    slots: {
      inject(_name, fn) { return ctx.effect(fn); },
      register(options, component) { registered.push({ options, component }); return () => {}; },
      entries: () => [],
      entriesOfSlot: () => [],
      subscribe: () => () => {},
    },
  };

  await plugin.apply(ctx);
  await new Promise((r) => setTimeout(r, 30));

  const browserEntry = registered.find((e) => e.options?.name === 'sidebar.workspaces');
  assert.ok(browserEntry, 'InboxBrowser should register on sidebar.workspaces');
  const Browser = browserEntry.component;
  const inboxRuntime = browserEntry.options.inject().inbox;
  const useSub = (src) => (sel) => React.useSyncExternalStore(src.subscribe, () => sel(src.getSnapshot()));
  const t = (key, params) => {
    const dict = dictionaries[locale] ?? dictionaries.en ?? {};
    let value = dict[key] ?? dictionaries.en?.[key] ?? key;
    if (params) {
      for (const [k, v] of Object.entries(params)) value = value.replaceAll(`{${k}}`, String(v));
    }
    return value;
  };

  const container = dom.window.document.getElementById('root');
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(React.createElement(Browser, {
      wide: true,
      expandSidebar: () => {},
      useWorkspaces: useSub(workspaces),
      usePanelInfo: useSub(panelInfo),
      useSessions: useSub(sessions),
      renderFactorySlot: () => null,
      t,
      inbox: inboxRuntime,
    }));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

  const cleanup = async () => {
    await act(async () => { root.unmount(); });
    for (const d of disposers.reverse()) { try { d(); } catch {} }
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.Node = prev.Node;
    globalThis.Event = prev.Event;
    globalThis.MouseEvent = prev.MouseEvent;
    globalThis.localStorage = prev.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
    dom.window.close();
  };

  return {
    dom, container, runtime: inboxRuntime, actCalls, openedSessions, startedSessions,
    pushSnapshot, getSnapshot: () => currentSnap, sessions, cleanup,
  };
}

test('DSH 0.4 shows pending hits and fetches a bounded continuation after hidden results', async () => {
  const gate = Promise.withResolvers();
  const requests = [];
  const fixture = await mountFixture({
    cards: [makeCard('visible'), makeCard('other'), makeCard('urgent', { archived:true, needsYou:true })],
    sessionsExtra: {
      async *searchStream(request) {
        requests.push(request);
        if (!request.expanded) {
          yield { type:'matches', items:[{ sessionId:'hidden' }, { sessionId:'visible', field:'response', snippet:'zebra zebra', highlights:[{start:0,end:5},{start:6,end:11}] }] };
          await gate.promise;
        } else {
          yield { type:'matches', items:[{ sessionId:'other', field:'title', snippet:'Thread other' }] };
        }
        yield { type:'done', available:true, complete:true, hasMore:true };
      },
    },
  });
  try {
    await act(async () => { fixture.runtime.changeView({ search:'zebra' }); });
    const notice = () => fixture.container.querySelector('.t3i-empty[role=status]')?.textContent;
    assert.match(notice(), /Searching/);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
    assert.equal(fixture.container.querySelectorAll('.t3i-search-excerpt mark').length, 2);
    await act(async () => { gate.resolve(); });
    assert.deepEqual(requests[1], { query:'zebra', archived:'include', expanded:true, continuation:true, seen:['hidden','visible'] });
    assert.equal(requests.length, 2);
    assert.equal(fixture.container.querySelectorAll('.t3i-search-row').length, 2);
    assert.equal(fixture.container.querySelectorAll('.t3i-search-excerpt').length, 1);
    assert.match(notice(), /narrow/i);
  } finally { gate.resolve(); await fixture.cleanup(); }
});

test('DSH 0.4 distinguishes index coverage and failures from empty results and bounds pasted text', async () => {
  const queries = [];
  const fixture = await mountFixture({ cards: [makeCard('a')], sessionsExtra: {
    async *searchStream({query}) {
      queries.push(query);
      if (query === 'error') throw new Error('offline');
      if (query === 'truncated') return;
      yield { type:'done', hasMore:false, available:query !== 'offline', complete:query !== 'building' };
    },
  } });
  try {
    const search = async (query) => {
      await act(async () => { fixture.runtime.changeView({ search:query }); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 190)); });
      return fixture.container.querySelector('.t3i-empty[role=status]')?.textContent;
    };
    assert.match(await search('offline'), /unavailable/);
    assert.match(await search('building'), /incomplete/);
    assert.match(await search('error'), /failed/);
    assert.match(await search('truncated'), /failed/);
    const text = 'x'.repeat(499);
    assert.equal(await search('\0' + text + '🙂tail'), 'No threads found');
    assert.equal(queries.at(-1), text);
    assert.equal(fixture.runtime.store.getSnapshot().search, text);
  } finally { await fixture.cleanup(); }
});

test('DSH 0.4 streams message-only hits into the sidebar without duplicating titles', async () => {
  const calls = [];
  const fixture = await mountFixture({
    cards: [makeCard('a', { title: 'zebra title' }), makeCard('b'), makeCard('c')],
    sessionsExtra: {
      async *searchStream(request, signal) {
        calls.push({ request, signal });
        yield { type: 'matches', items: [{ sessionId: 'b', snippet: 'zebra message' }] };
        yield { type: 'matches', items: [{ sessionId: 'a' }, { sessionId: 'b' }, { sessionId: 'c' }] };
        yield { type: 'done', hasMore: false, available: true, complete: true };
      },
    },
  });
  try {
    await act(async () => { fixture.runtime.changeView({ search: 'zebra' }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].request, { query: 'zebra', archived: 'exclude' });
    const rows = [...fixture.container.querySelectorAll('.t3i-search-row')];
    assert.deepEqual(rows.map((row) => row.dataset.sessionId), ['a', 'b', 'c']);
    assert.equal(rows[1].querySelector('.t3i-search-excerpt').textContent, 'zebra message');
    await act(async () => { fixture.runtime.changeView({ search: '' }); });
    assert.equal(calls[0].signal.aborted, true);
  } finally { await fixture.cleanup(); }
});

test('DSH 0.4 uses colon keys once, prefers streaming and stops an aborted search', async () => {
  const status = makeSessionStatusMock();
  let subscribers = 0;
  status.subscribe = () => { subscribers++; return () => { subscribers--; }; };
  const controller = new AbortController();
  let closed = false;
  const fixture = await mountFixture({
    cards: [makeCard('a')], serviceSeparator: ':', sessionStatus: status,
    sessionsExtra: {
      search() { assert.fail('streaming is available'); },
      async *searchStream(request, signal) {
        try {
          assert.equal(signal, controller.signal);
          controller.abort();
          yield { type: 'matches', items: [{ sessionId: 'a' }] };
          assert.fail('aborted stream was not closed');
        } finally { closed = true; }
      },
    },
  });
  try {
    assert.equal(fixture.runtime.store.getSnapshot().remote.cards.length, 1);
    assert.equal(subscribers, 1);
    await assert.rejects(fixture.runtime.searchSessionContent('test', controller.signal), { name: 'AbortError' });
    assert.equal(closed, true);
  } finally { await fixture.cleanup(); }
  assert.equal(subscribers, 0);
});

test('DSH 0.3 forwards unary search with its original signal and result', async () => {
  const { signal } = new AbortController();
  const result = { value: { items: [{ sessionId: 'a' }] } };
  const fixture = await mountFixture({ cards: [makeCard('a')], sessionsExtra: {
    async search(query, received) {
      assert.equal(query, 'legacy');
      assert.equal(received, signal);
      return result;
    },
  } });
  try {
    assert.equal(await fixture.runtime.searchSessionContent('legacy', signal), result);
  } finally { await fixture.cleanup(); }
});

test('DSH 0.3.0 renameSession uses ctx.sessions.using with workspaceOperation source, handles errors, and falls back to legacy manager.rename', async () => {
  const usingCalls = [];
  const renameCalls = [];
  let nextRenameResult = { ok: true };
  let omitRenameMethod = false;

  const fixture = await mountFixture({
    cards: [makeCard('s1', { title: 'Initial title' })],
    sessionsExtra: {
      using: async (sessionId, opts, fn) => {
        usingCalls.push({ sessionId, opts });
        const ref = omitRenameMethod
          ? { binding: { session: {} } }
          : {
            binding: {
              session: {
                rename: async (title) => {
                  renameCalls.push({ sessionId, title });
                  if (nextRenameResult instanceof Error) throw nextRenameResult;
                  return nextRenameResult;
                },
              },
            },
          };
        return fn(ref);
      },
    },
  });

  try {
    assert.equal(typeof fixture.runtime.renameSession, 'function');
    const card = fixture.runtime.store.getSnapshot().remote.cards[0];

    // 1. Happy path via sessions.using
    const okRes = await fixture.runtime.renameSession(card, '  Renamed via 0.3  ');
    assert.equal(okRes.ok, true);
    assert.deepEqual(usingCalls, [{ sessionId: 's1', opts: { source: 'workspaceOperation' } }]);
    assert.deepEqual(renameCalls, [{ sessionId: 's1', title: 'Renamed via 0.3' }]);

    // 2. Unchanged / blank title is a no-op without calling sessions.using
    const noopRes = await fixture.runtime.renameSession(card, 'Initial title');
    assert.equal(noopRes.ok, true);
    assert.equal(usingCalls.length, 1);

    // 3. RemoteResult { ok: false, error } surfaces rename error toast
    nextRenameResult = { ok: false, error: new Error('permission denied') };
    let failRes;
    await act(async () => { failRes = await fixture.runtime.renameSession(card, 'Blocked title'); });
    assert.equal(failRes.ok, false);
    assert.equal(fixture.runtime.store.getSnapshot().errorToast?.kind, 'rename');

    // 4. Thrown exception is caught and reported cleanly
    await act(async () => { fixture.runtime.dismissError(); });
    nextRenameResult = new Error('binding lost');
    let throwRes;
    await act(async () => { throwRes = await fixture.runtime.renameSession(card, 'Crash title'); });
    assert.equal(throwRes.ok, false);
    assert.equal(fixture.runtime.store.getSnapshot().errorToast?.kind, 'rename');

    // 5. Missing binding.session.rename returns structured failure
    await act(async () => { fixture.runtime.dismissError(); });
    omitRenameMethod = true;
    let missingRes;
    await act(async () => { missingRes = await fixture.runtime.renameSession(card, 'Missing rename'); });
    assert.equal(missingRes.ok, false);
    assert.equal(fixture.runtime.store.getSnapshot().errorToast?.kind, 'rename');
    omitRenameMethod = false;

    // 6. DOM inline double-click rename submits via sessions.using
    nextRenameResult = { ok: true };
    const row = fixture.container.querySelector('.t3i-item[data-session-id="s1"] .t3i-row');
    assert.ok(row);
    await act(async () => {
      row.dispatchEvent(new fixture.dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    const input = fixture.container.querySelector('.t3i-rename-input');
    assert.ok(input, 'double-click should open inline rename input');
    const nativeValueSetter = Object.getOwnPropertyDescriptor(fixture.dom.window.HTMLInputElement.prototype, 'value').set;
    await act(async () => {
      nativeValueSetter.call(input, 'DOM Renamed');
      input.dispatchEvent(new fixture.dom.window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    assert.equal(renameCalls.at(-1)?.title, 'DOM Renamed');
  } finally {
    await fixture.cleanup();
  }

  // 7. Legacy fallback when ctx.sessions.using is absent
  const legacyCalls = [];
  const legacyFixture = await mountFixture({
    cards: [makeCard('s-legacy', { title: 'Old' })],
    sessionsExtra: {
      manager: {
        rename: async (id, title) => {
          legacyCalls.push({ id, title });
          return { ok: true };
        },
      },
    },
  });
  try {
    const card = legacyFixture.runtime.store.getSnapshot().remote.cards[0];
    const res = await legacyFixture.runtime.renameSession(card, 'Legacy New');
    assert.equal(res.ok, true);
    assert.deepEqual(legacyCalls, [{ id: 's-legacy', title: 'Legacy New' }]);
  } finally {
    await legacyFixture.cleanup();
  }
});

test('DSH 0.3.0 application/x-dsh-session drag-out works on active, working/running, and search rows without breaking external drop zones or clicks', async () => {
  const fixture = await mountFixture({
    cards: [
      makeCard('a1', { title: 'Active Alpha', section: 'active' }),
      makeCard('w1', { title: 'Working Beta', section: 'working', running: true, canSettle: false }),
      makeCard('arch1', { title: 'Archived Gamma', section: 'settled', archived: true }),
    ],
  });

  try {
    const { document } = fixture.dom.window;
    const docDragStarts = [];
    const onDocDragStart = (e) => {
      docDragStarts.push({
        mime: e.dataTransfer?.getData('application/x-dsh-session') ?? '',
        plain: e.dataTransfer?.getData('text/plain') ?? '',
        effectAllowed: e.dataTransfer?.effectAllowed ?? '',
      });
    };
    document.addEventListener('dragstart', onDocDragStart);

    try {
      // Expand Working section so w1 renders
      const workingToggle = [...fixture.container.querySelectorAll('.t3i-section-title')]
        .find((btn) => btn.textContent.toLowerCase().includes('working'));
      assert.ok(workingToggle, 'Working section toggle should render');
      await act(async () => { workingToggle.click(); });

      const activeItem = fixture.container.querySelector('.t3i-item[data-session-id="a1"]');
      const workingItem = fixture.container.querySelector('.t3i-item[data-session-id="w1"]');
      assert.ok(activeItem && workingItem);

      assert.equal(activeItem.getAttribute('draggable'), 'true');
      assert.equal(activeItem.getAttribute('data-drag-enabled'), 'true');
      assert.equal(workingItem.getAttribute('draggable'), 'true', 'working/running cards must be draggable out to right sidebar / composer');
      assert.equal(workingItem.getAttribute('data-drag-enabled'), null, 'working/running cards must remain non-reorderable');

      // Give rows geometry so createCardDragPreview creates an offscreen preview
      activeItem.querySelector('.t3i-row').getBoundingClientRect = () => ({ left: 8, top: 40, width: 220, height: 60, right: 228, bottom: 100 });
      workingItem.querySelector('.t3i-row').getBoundingClientRect = () => ({ left: 8, top: 120, width: 220, height: 60, right: 228, bottom: 180 });
      const scrollEl = fixture.container.querySelector('.t3i-scroll');
      scrollEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 240, height: 500, right: 240, bottom: 500 });

      // 1. Active reorderable card dragstart sets copyMove + MIME + text/plain + bubbles to document
      const dtActive = makeDataTransfer();
      const activeStartEvt = new fixture.dom.window.Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(activeStartEvt, 'dataTransfer', { value: dtActive });
      await act(async () => { activeItem.dispatchEvent(activeStartEvt); });

      assert.equal(activeStartEvt.defaultPrevented, false);
      assert.equal(docDragStarts.length, 1);
      assert.deepEqual(docDragStarts[0], { mime: 'a1', plain: 'a1', effectAllowed: 'copyMove' });
      const previewEl = document.querySelector('[data-t3i-drag-preview="true"]');
      assert.ok(previewEl, 'drag preview clone should attach for setDragImage');
      assert.equal(previewEl.querySelector('[data-session-id]'), null, 'drag preview must strip data-session-id');
      assert.equal(previewEl.querySelector('[data-sidebar-row]'), null, 'drag preview must strip data-sidebar-row');

      // Dragging over an external [data-drop-zone] must NOT call preventDefault or overwrite dropEffect
      const dropZone = document.createElement('div');
      dropZone.setAttribute('data-drop-zone', '');
      document.body.appendChild(dropZone);
      const dtOverZone = makeDataTransfer();
      const overZoneEvt = new fixture.dom.window.MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: 520, clientY: 140 });
      Object.defineProperty(overZoneEvt, 'dataTransfer', { value: dtOverZone });
      await act(async () => { dropZone.dispatchEvent(overZoneEvt); });
      assert.equal(overZoneEvt.defaultPrevented, false, 'Inbox dragover must yield to external [data-drop-zone]');
      assert.equal(dtOverZone.dropEffect, 'none', 'Inbox must not force dropEffect=move over external drop zone');
      dropZone.remove();

      // dragend cleans up preview
      await act(async () => { activeItem.dispatchEvent(new fixture.dom.window.Event('dragend', { bubbles: true })); });
      assert.equal(document.querySelector('[data-t3i-drag-preview="true"]'), null, 'dragend must remove drag preview');

      // 2. Working/running card dragstart sets copy + MIME (no text/plain) + bubbles to document
      const dtWorking = makeDataTransfer();
      const workingStartEvt = new fixture.dom.window.Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(workingStartEvt, 'dataTransfer', { value: dtWorking });
      await act(async () => { workingItem.dispatchEvent(workingStartEvt); });

      assert.equal(workingStartEvt.defaultPrevented, false);
      assert.equal(docDragStarts.length, 2);
      assert.deepEqual(docDragStarts[1], { mime: 'w1', plain: '', effectAllowed: 'copy' });
      await act(async () => { workingItem.dispatchEvent(new fixture.dom.window.Event('dragend', { bubbles: true })); });

      // 3. Clicking an interactive child (Snooze trigger) and releasing must NOT leave dragBlockedRef stuck
      const snoozeBtn = activeItem.querySelector('.t3i-snooze-action');
      assert.ok(snoozeBtn, 'active card should have snooze trigger');
      await act(async () => {
        snoozeBtn.dispatchEvent(new fixture.dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        fixture.dom.window.dispatchEvent(new fixture.dom.window.MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
      });
      const dtAfterBtn = makeDataTransfer();
      const afterBtnEvt = new fixture.dom.window.Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(afterBtnEvt, 'dataTransfer', { value: dtAfterBtn });
      await act(async () => { activeItem.dispatchEvent(afterBtnEvt); });
      assert.equal(afterBtnEvt.defaultPrevented, false, 'releasing interactive child click must not leave drag blocked');
      assert.equal(dtAfterBtn.getData('application/x-dsh-session'), 'a1');
      await act(async () => { activeItem.dispatchEvent(new fixture.dom.window.Event('dragend', { bubbles: true })); });

      // 4. Plain click on row (after drag suppression window) still opens session
      await new Promise((r) => setTimeout(r, 170));
      await act(async () => {
        activeItem.querySelector('.t3i-row').click();
      });
      assert.equal(fixture.openedSessions.at(-1), 'a1');

      // 5. HTML5 handoff after mousedown inside .t3i-scroll: dragover inside scroll calls preventDefault + dropEffect=move; leaving X clears move; dragend cleans up
      const mousedownEvt = new fixture.dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: 60, clientY: 60 });
      await act(async () => { activeItem.dispatchEvent(mousedownEvt); });
      const dtHandoff = makeDataTransfer();
      const handoffStart = new fixture.dom.window.MouseEvent('dragstart', { bubbles: true, cancelable: true, clientX: 60, clientY: 62 });
      Object.defineProperty(handoffStart, 'dataTransfer', { value: dtHandoff });
      await act(async () => { activeItem.dispatchEvent(handoffStart); });
      assert.equal(dtHandoff.effectAllowed, 'copyMove');
      assert.equal(dtHandoff.getData('application/x-dsh-session'), 'a1');

      const dtInside = makeDataTransfer();
      const insideOver = new fixture.dom.window.MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: 60, clientY: 80 });
      Object.defineProperty(insideOver, 'dataTransfer', { value: dtInside });
      await act(async () => { activeItem.dispatchEvent(insideOver); });
      assert.equal(insideOver.defaultPrevented, true, 'dragover inside .t3i-scroll must allow internal reorder drop');
      assert.equal(dtInside.dropEffect, 'move');
      assert.equal(document.body.getAttribute('data-t3i-dragging'), 'true');

      // Moving outside sidebar X yields control back to external drop targets
      const dtOutside = makeDataTransfer();
      const outsideOver = new fixture.dom.window.MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: 420, clientY: 80 });
      Object.defineProperty(outsideOver, 'dataTransfer', { value: dtOutside });
      await act(async () => { document.body.dispatchEvent(outsideOver); });
      assert.equal(outsideOver.defaultPrevented, false, 'dragover outside sidebar X must not call preventDefault');
      assert.equal(dtOutside.dropEffect, 'none');

      await act(async () => { activeItem.dispatchEvent(new fixture.dom.window.Event('dragend', { bubbles: true })); });
      assert.equal(document.body.getAttribute('data-t3i-dragging'), null);

      // 6. SearchResultRow supports application/x-dsh-session drag-out with effectAllowed='copy'
      await act(async () => { fixture.runtime.changeView({ search: 'Working' }); });
      const searchRow = fixture.container.querySelector('.t3i-search-row[data-session-id="w1"]');
      assert.ok(searchRow, 'search result row for w1 should render');
      assert.equal(searchRow.getAttribute('draggable'), 'true');
      const dtSearch = makeDataTransfer();
      const searchStartEvt = new fixture.dom.window.Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(searchStartEvt, 'dataTransfer', { value: dtSearch });
      await act(async () => { searchRow.dispatchEvent(searchStartEvt); });
      assert.equal(dtSearch.effectAllowed, 'copy');
      assert.equal(dtSearch.getData('application/x-dsh-session'), 'w1');
      await act(async () => { searchRow.dispatchEvent(new fixture.dom.window.Event('dragend', { bubbles: true })); });
    } finally {
      document.removeEventListener('dragstart', onDocDragStart);
    }
  } finally {
    await fixture.cleanup();
  }
});

test('DSH 0.3.0 ui-session-status bidirectional sync avoids loops, respects Ctrl+Shift+U / external toggles, and preserves auto-advance on settle', async () => {
  // 0. Manifest declares @deepseek-ai/dsh-client-ui-session-status in dsh.client.inject
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8'));
  assert.ok(
    Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-session-status'),
    'package.json dsh.client.inject must include @deepseek-ai/dsh-client-ui-session-status',
  );

  // 1. Graceful degradation when uiSession.sessionStatus is absent
  const absentFixture = await mountFixture({
    cards: [makeCard('solo', { newResult: true, result: { seq: 10, time: 3000, sessionId: 'solo', kind: 'turn-end', turn: 1, reason: { kind: 'completed' } } })],
    sessionStatus: null,
  });
  try {
    const soloCard = absentFixture.runtime.store.getSnapshot().remote.cards[0];
    assert.equal(absentFixture.runtime.isUnread(soloCard), true);
    await act(async () => { absentFixture.runtime.openCard(soloCard); });
    assert.equal(absentFixture.runtime.isUnread(soloCard), false);
  } finally {
    await absentFixture.cleanup();
  }

  // 2. Full bidirectional sync + settle auto-advance regression
  const status = makeSessionStatusMock({
    initial: [
      ['a1', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
      ['a2', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
    ],
    ready: true,
    autoEcho: true,
  });

  const fixture = await mountFixture({
    cards: [
      makeCard('a1', { title: 'First Active', sortAt: 6000, newResult: false }),
      makeCard('a2', { title: 'Second Active', sortAt: 5000, newResult: false }),
    ],
    sessionStatus: status,
    injectSessionStatusViaCordis: true,
    activeSessionId: 'a1',
  });

  try {
    const getCard = (id) => fixture.runtime.store.getSnapshot().remote.cards.find((c) => c.sessionId === id);

    // 2a. External Host marks a1 unread (e.g., Ctrl+Shift+U) -> Inbox reflects unread without calling mark() back
    await act(async () => {
      status.setEntry('a1', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false });
    });
    assert.equal(fixture.runtime.isUnread(getCard('a1')), true);
    assert.equal(fixture.container.querySelector('.t3i-item[data-session-id="a1"]')?.getAttribute('data-unread'), 'true');
    assert.equal(status.markCalls.length, 0, 'Host -> Inbox unread update must not echo mark() back to Host');

    // 2b. External Host marks a1 read (e.g., Ctrl+Shift+U again) -> Inbox clears unread without looping mark() back
    await act(async () => {
      status.setEntry('a1', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false });
    });
    assert.equal(fixture.runtime.isUnread(getCard('a1')), false);
    assert.equal(fixture.container.querySelector('.t3i-item[data-session-id="a1"]')?.getAttribute('data-unread'), null);
    assert.equal(status.markCalls.length, 0, 'Host -> Inbox read transition must not loop mark() back to Host');

    // 2c. Inbox markUnread -> commits mark-unread and mirrors mark(id, true) to Host exactly once
    await act(async () => {
      await fixture.runtime.markUnread(getCard('a1'));
    });
    assert.deepEqual(status.markCalls, [{ sessionId: 'a1', unread: true }]);
    assert.equal(fixture.runtime.isUnread(getCard('a1')), true);

    // 2d. External Host clears an Inbox manualUnread session -> Inbox clears unread and issues clear-unread with skipHostStatusSync (no loop!)
    const actCountBefore = fixture.actCalls.length;
    await act(async () => {
      status.setEntry('a1', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false });
      await new Promise((r) => setTimeout(r, 25));
    });
    assert.equal(fixture.runtime.isUnread(getCard('a1')), false);
    assert.equal(fixture.actCalls.slice(actCountBefore).some((req) => req.sessionId === 'a1' && req.kind === 'clear-unread'), true);
    assert.equal(status.markCalls.length, 1, 'clear-unread triggered by Host read transition must NOT re-call sessionStatus.mark');

    // 2e. Inbox openCard on a Host-unread card mirrors mark(id, false) once
    await act(async () => {
      status.setEntry('a2', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false });
    });
    assert.equal(fixture.runtime.isUnread(getCard('a2')), true);
    await act(async () => {
      fixture.runtime.openCard(getCard('a2'));
    });
    assert.deepEqual(status.markCalls.at(-1), { sessionId: 'a2', unread: false });
    assert.equal(fixture.runtime.isUnread(getCard('a2')), false);

    // 2f. CRITICAL REGRESSION: settling an UNREAD currently-open card must mirror mark(id, false) AND still auto-advance to next candidate!
    await act(async () => {
      fixture.runtime.openCard(getCard('a1'));
      status.setEntry('a1', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false });
    });
    assert.equal(fixture.runtime.store.getSnapshot().currentSessionId, 'a1');
    assert.equal(fixture.runtime.isUnread(getCard('a1')), true);
    const openedBeforeSettle = fixture.openedSessions.length;
    const viewRevBeforeSettle = fixture.runtime.store.getSnapshot().viewRevision;
    await act(async () => {
      await fixture.runtime.act(getCard('a1'), 'settle');
    });
    assert.deepEqual(status.markCalls.at(-1), { sessionId: 'a1', unread: false }, 'settle must mirror mark(id, false) to Host');
    assert.equal(fixture.runtime.store.getSnapshot().viewRevision, viewRevBeforeSettle, 'sessionStatus sync must NOT mutate viewRevision');
    assert.equal(
      fixture.openedSessions.slice(openedBeforeSettle).at(-1),
      'a2',
      'settling an unread currently-open session must still auto-advance to next candidate a2',
    );
  } finally {
    await fixture.cleanup();
  }

  // 3. Respects remoteAccess sessionStatus/mark = false and readingReady = false
  const gatedStatus = makeSessionStatusMock({
    initial: [['g1', { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }]],
    ready: true,
  });
  const gatedFixture = await mountFixture({
    cards: [makeCard('g1')],
    sessionStatus: gatedStatus,
    remoteAccessMarkAllowed: false,
  });
  try {
    const card = gatedFixture.runtime.store.getSnapshot().remote.cards[0];
    await act(async () => { gatedFixture.runtime.openCard(card); });
    assert.equal(gatedStatus.markCalls.length, 0, 'must not call sessionStatus.mark when remoteAccess denies sessionStatus/mark');
  } finally {
    await gatedFixture.cleanup();
  }
});

test('DSH 0.3.0 Windows [data-windows-titlebar] sidebar chrome CSS avoids invalid :is(::before), scopes AppFrame .frame, and preserves toggle/collapsed controls', async () => {
  const fixture = await mountFixture({
    cards: [makeCard('w1')],
    windowsTitlebar: true,
  });

  try {
    const styleEl = fixture.dom.window.document.querySelector('style[data-t3-inbox]');
    assert.ok(styleEl, 'dsh-t3-inbox-plus stylesheet must be installed');
    const cssText = styleEl.textContent ?? '';

    // 1. Never put pseudo-elements (::before / ::after) inside :is(...) (invalid per CSS Selectors Level 4)
    assert.doesNotMatch(
      cssText,
      /:is\([^)]*::(?:before|after)/,
      'pseudo-elements must never be placed inside :is(...) because browsers silently drop them',
    );

    // 2. Windows titlebar t3/custom background rule must scope .frame to AppFrame (:has(> ..._sidebarCol...)) and cover ::before outside :is()
    assert.match(
      cssText,
      /html\[data-windows-titlebar\]\[data-t3-inbox="wide"\]:is\(\[data-t3-inbox-background="t3"\],\[data-t3-inbox-background="custom"\]\)\s+:is\(\[class\$="_frame"\],\[class\*="_frame "\]\):has\(\s*>\s*:is\(\[class\$="_sidebarCol"\],\[class\*="_sidebarCol "\]\)\)/,
      'Windows background rule must scope AppFrame .frame via :has(> sidebarCol) so ChatView/MessageImage .frame elements are untouched',
    );
    assert.match(
      cssText,
      /:is\(\[class\$="_frame"\],\[class\*="_frame "\]\):has\(\s*>\s*:is\(\[class\$="_sidebarCol"\],\[class\*="_sidebarCol "\]\)\)::before/,
      'Windows titlebar strip (.frame::before) must be matched outside :is()',
    );

    // 3. Expanded & collapsed Windows logoRow, brand, brandIdentity/brandMark, collapsed newSession/panelList/regionArea, scrollRegion
    assert.match(cssText, /html\[data-windows-titlebar\]\[data-t3-inbox="wide"\][^\{]*_logoRow[^\{]*\{\s*height:40px;\s*padding:0;\s*margin:0;/);
    assert.match(cssText, /html\[data-windows-titlebar\]\[data-t3-inbox="wide"\][^\{]*_collapsed[^\{]*_logoRow[^\{]*\{\s*height:0;\s*padding:0;\s*margin:0;\s*\}/);
    assert.match(cssText, /html\[data-windows-titlebar\]\[data-t3-inbox="wide"\][^\{]*_brand[^\{]*\{\s*padding:0 8px;\s*box-sizing:border-box;\s*\}/);
    assert.match(cssText, /html\[data-windows-titlebar\]\[data-t3-inbox="wide"\][^\{]*_brandIdentity[^\{]*_brandMark[^\{]*\{\s*transform:none;\s*\}/);
    assert.match(cssText, /html\[data-windows-titlebar\]\[data-t3-inbox="wide"\][^\{]*_collapsed[^\{]*_newSessionRow[^\{]*_newSession[^\{]*\{\s*display:flex !important;\s*\}/);
    assert.match(cssText, /html\[data-windows-titlebar\]\[data-t3-inbox="wide"\][^\{]*_collapsed[^\{]*_panelList[^\{]*_regionArea[^\{]*\{\s*display:none !important;\s*\}/);
    assert.match(cssText, /html\[data-t3-inbox="wide"\][^\{]*_root[^\{]*:not\([^)]*_collapsed[^)]*\)[^\{]*_scrollRegion[^\{]*\{\s*container-type:normal;\s*\}/);

    // 4. Must NOT override fixed .toggle positioning or break macOS topStrip + logoRow rules
    assert.doesNotMatch(cssText, /_toggle\b[^\{]*\{[^}]*(?:position|left|top|display\s*:\s*none)/);
    assert.match(cssText, /html\[data-t3-inbox="wide"\][^\{]*_topStrip[^\{]*\+[^\{]*_logoRow/);
  } finally {
    await fixture.cleanup();
  }
});
