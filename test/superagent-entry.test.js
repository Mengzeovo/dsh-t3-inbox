import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const requirePeer = createRequire(import.meta.url);
import T3InboxService from '../index.js';
import { foldProgress, initialProgress } from '../lib/model.js';

const React = requirePeer('react');
const { act } = React;
const ReactDOMClient = requirePeer('react-dom/client');
const { JSDOM } = requirePeer('jsdom');

function completedProgress(id, seq = 10) {
  let state = initialProgress(0, id);
  state = foldProgress(state, { type: 'turn/start', seq: seq - 1, time: 1000 + seq, data: { turn: 1 } });
  return foldProgress(state, { type: 'turn/end', seq, time: 2000 + seq, data: { turn: 1, reason: { kind: 'completed' } } });
}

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
    if (name === 'zod') return zodMod;
    throw new Error(`Unexpected module request: ${name}`);
  });
}

test('Host buildSnapshot hides Soma and legacy Superagent PA Sessions while keeping Worker and normal Sessions', async () => {
  const service = Object.create(T3InboxService.prototype);
  const stored = new Map();
  const table = {
    get: (id) => stored.get(id),
    entries: () => stored.entries(),
    put: async (id, value) => { stored.set(id, structuredClone(value)); },
    update: async (id, fn) => { const next = fn(stored.get(id)); stored.set(id, structuredClone(next)); return next; },
  };
  service.generation = 'gen-pa-test';
  service.contextSecret = 'secret-pa-test';
  service.pending = new Map();
  service.ownerEpochs = new Map();
  service.followers = new Set();
  service.memberCache = new Map();
  service.rootSummaries = new Map();
  service.disposed = false;
  service.initialEnrolledAt = 1000;
  service.domain = { table: () => table };
  service.readSnoozeSettings = () => ({ revision: 0, presets: [] });
  service.refreshGatewayPendingSeeds = () => {};
  service.scheduleWakeTimer = () => {};
  service.computeReceipts = () => [];
  service.ctx = {
    sessionController: {
      list: async () => ({
        items: [
          { sessionId: 'soma-pa-00000000-0000-4000-8000-000000000001', blank: false, origin: 'user', updatedAt: 5500, cwd: 'C:\\Users\\demo\\.dsh\\soma\\soma-pa' },
          { sessionId: 'soma-pa-cwd-only', blank: false, origin: 'user', updatedAt: 5200, cwd: '/home/demo/.dsh/soma/soma-pa' },
          { sessionId: 'superagent-pa-11111111-1111-4111-8111-111111111111', blank: false, origin: 'user', updatedAt: 5000, cwd: 'C:\\Users\\demo\\.dsh\\superagent\\superagent-pa' },
          { sessionId: 'legacy-pa-id', blank: false, origin: 'user', updatedAt: 4000, cwd: '/home/demo/.dsh/superagent/superagent-pa' },
          { sessionId: 'soma-worker-33333333-3333-4333-8333-333333333333', blank: false, origin: 'user', updatedAt: 6500, cwd: 'D:\\repo\\proj' },
          { sessionId: 'superagent-worker-22222222-2222-4222-8222-222222222222', blank: false, origin: 'user', updatedAt: 6000, cwd: 'D:\\repo\\proj' },
          { sessionId: 'normal-session-1', blank: false, origin: 'user', updatedAt: 7000, cwd: 'D:\\repo\\proj' },
        ],
      }),
    },
    workspaceRegistry: { list: () => [{ id: 'ws-1', title: 'Proj', sessionIds: ['soma-worker-33333333-3333-4333-8333-333333333333', 'superagent-worker-22222222-2222-4222-8222-222222222222', 'normal-session-1'] }] },
    subagents: { listDescendants: async () => [] },
    sessions: { get: () => null },
  };
  service.readMember = async (sessionId, label) => ({
    sessionId, label, title: label, cold: false,
    progress: completedProgress(sessionId),
    runtime: { running: false, queue: [], completeness: 'complete' },
    header: { id: sessionId, createdAt: 1000 },
    pendingInput: [],
  });

  const snap = await service.buildSnapshot();
  const ids = snap.cards.map((c) => c.sessionId);
  assert.deepEqual(ids, [
    'soma-worker-33333333-3333-4333-8333-333333333333',
    'superagent-worker-22222222-2222-4222-8222-222222222222',
    'normal-session-1',
  ]);
  assert.equal(stored.has('soma-pa-00000000-0000-4000-8000-000000000001'), false);
  assert.equal(stored.has('soma-pa-cwd-only'), false);
  assert.equal(stored.has('superagent-pa-11111111-1111-4111-8111-111111111111'), false);
  assert.equal(stored.has('legacy-pa-id'), false);
});

test('Client renders fixed Soma entry with live attention badge, deduplicates footer, and hides Soma & legacy PA cards', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1:59293/' });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    fetch: globalThis.fetch,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const workbenchResponses = [
    {
      ok: true,
      activeWorkers: 1,
      failedAckBaselineAt: '2026-11-27T00:00:00Z',
      tasks: [
        { id: 't1', status: 'waiting' },
        { id: 't2', status: 'failed', updatedAt: '2026-11-27T01:00:00Z', events: [] },
        { id: 't3', status: 'failed', updatedAt: '2026-11-20T01:00:00Z', events: [] }, // older than baseline - 24h -> ignored
        { id: 't4', status: 'completed' },
      ],
      pendingToolApprovals: [{ id: 'ap1' }],
      deployments: [{ id: 'dep1', status: 'pending' }],
      proposals: [{ id: 'prop1', status: 'pending' }],
      schedules: [{ id: 'sch1', status: 'paused', pauseReason: 'project-denied' }],
    },
    {
      ok: true,
      activeWorkers: 2,
      tasks: [{ id: 't5', status: 'running' }],
      pendingToolApprovals: [],
      deployments: [],
      proposals: [],
      schedules: [],
    },
  ];
  let fetchCount = 0;
  globalThis.fetch = async (url) => {
    assert.equal(url, '/api/soma/workbench');
    const body = workbenchResponses[Math.min(fetchCount++, workbenchResponses.length - 1)];
    return { ok: true, status: 200, json: async () => body };
  };

  let root = null;
  const disposers = [];
  try {
    const plugin = loadClientPlugin(dom.window);
    const panelInfo = makeSource({ activePanelId: null });
    const workspaces = makeSource({ items: [{ workspaceId: 'ws-1', title: 'Proj', path: 'D:\\repo\\proj' }], pinnedSessionIds: [], archivedSessionIds: [] });
    const sessions = makeSource({ byId: {} });
    const slotListeners = new Map();
    const registered = [];
    const panelEntries = [
      { options: { id: 'soma', order: 50, label: 'Soma' } },
      { options: { id: 'plugins', order: 10, label: '插件' } },
      { options: { id: 'automations', order: 20, label: '自动化任务' } },
    ];
    let selectedPanel = null;
    const remoteSnap = {
      schemaVersion: 1, generation: 'g1', revision: 1, phase: 'ready', error: null, receipts: [], snoozeSettings: { revision: 0, presets: [] },
      capabilities: { pendingIdentity: false, durableTree: true, awaitedWork: false },
      cards: [
        { sessionId: 'soma-pa-cafebabe', title: 'Soma 助理', cwd: 'C:\\Users\\demo\\.dsh\\soma\\soma-pa', workspaceId: null, section: 'active', needsYou: false, running: false, archived: false, members: [], pending: [], result: null, revision: 1, settledThrough: {}, runtime: { running: false, queue: [], completeness: 'complete' } },
        { sessionId: 'superagent-pa-deadbeef', title: 'Superagent 助理', cwd: 'C:\\Users\\demo\\.dsh\\superagent\\superagent-pa', workspaceId: null, section: 'active', needsYou: false, running: false, archived: false, members: [], pending: [], result: null, revision: 1, settledThrough: {}, runtime: { running: false, queue: [], completeness: 'complete' } },
        { sessionId: 'normal-1', title: 'Normal thread', cwd: 'D:\\repo\\proj', workspaceId: 'ws-1', section: 'active', needsYou: false, running: false, archived: false, members: [], pending: [], result: null, revision: 1, settledThrough: {}, runtime: { running: false, queue: [], completeness: 'complete' } },
      ],
    };

    const remote = {
      snapshot: async () => ({ ok: true, value: structuredClone(remoteSnap) }),
      follow: async function* (_req, signal) {
        yield structuredClone(remoteSnap);
        await new Promise((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener('abort', resolve, { once: true });
        });
      },
    };
    const localeSrc = makeSource({ id: 'zh' });
    const ctx = {
      remote: { $mount: async () => {} },
      get: (name) => (name === 'remote.t3InboxPlus' ? remote : undefined),
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {}; },
      on() { return () => {}; },
      locale: { register: () => () => {}, getLocale: localeSrc.getSnapshot, subscribe: localeSrc.subscribe },
      layout: {
        panelInfo,
        selectPanel(id) { selectedPanel = id; panelInfo.set({ activePanelId: id }); },
      },
      workspaces: { list: workspaces },
      sessions: { list: sessions },
      uiWorkspace: { openSession() {}, startSession() {} },
      cordisInspect: { register: () => () => {} },
      slots: {
        inject(_name, fn) { return ctx.effect(fn); },
        register(options, component) {
          const entry = { options, component };
          registered.push(entry);
          return () => {};
        },
        entries: (name) => (name === 'sidebar.panellist' ? panelEntries : []),
        entriesOfSlot: (name) => (name === 'sidebar.panellist' ? panelEntries : []),
        subscribe(name, fn) {
          if (!slotListeners.has(name)) slotListeners.set(name, new Set());
          slotListeners.get(name).add(fn);
          return () => slotListeners.get(name)?.delete(fn);
        },
      },
    };

    plugin.apply(ctx);
    // Let remote follow() deliver initial ready snapshot so InboxBrowser mounts.
    await new Promise((r) => setTimeout(r, 30));

    const browserEntry = registered.find((e) => e.options?.name === 'sidebar.workspaces');
    assert.ok(browserEntry, 'InboxBrowser should register on sidebar.workspaces');
    const Browser = browserEntry.component;
    const inboxRuntime = browserEntry.options.inject().inbox;
    const useSub = (src) => (sel) => React.useSyncExternalStore(src.subscribe, () => sel(src.getSnapshot()));

    const container = dom.window.document.getElementById('root');
    root = ReactDOMClient.createRoot(container);
    const renderBrowser = async (wide = true) => {
      await act(async () => {
        root.render(React.createElement(Browser, {
          wide,
          expandSidebar: () => {},
          useWorkspaces: useSub(workspaces),
          usePanelInfo: useSub(panelInfo),
          useSessions: useSub(sessions),
          renderFactorySlot: (_name, props) => React.createElement('svg', { 'data-icon-for': props.id }),
          t: (k) => k,
          inbox: inboxRuntime,
        }));
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    };

    await renderBrowser(true);

    // 1. Fixed Soma entry exists right between .t3i-head and .t3i-scroll, with attention badge = 6
    // (waiting t1 + unacked failed t2 + approval ap1 + deployment dep1 + proposal prop1 + broken schedule sch1 = 6).
    const saDock = container.querySelector('.t3i-sa-dock');
    const saBtn = container.querySelector('[data-soma-entry="true"]');
    assert.ok(saDock && saBtn, 'Fixed Soma entry must render');
    assert.equal(saBtn.getAttribute('data-panel-id'), 'soma');
    assert.equal(saBtn.querySelector('.t3i-sa-label')?.textContent, 'Soma');
    assert.equal(saDock.previousElementSibling?.className, 't3i-head');
    assert.equal(saDock.nextElementSibling?.className, 't3i-scroll');
    assert.equal(saBtn.querySelector('[data-soma-badge]')?.textContent, '6');

    // 2. Footer must deduplicate soma while keeping other panels.
    const footerPanelIds = [...container.querySelectorAll('.t3i-foot-panel')].map((el) => el.getAttribute('data-panel-id'));
    assert.equal(footerPanelIds.includes('soma'), false, 'soma must not duplicate in footer');
    assert.deepEqual(footerPanelIds, ['plugins', 'automations']);

    // 3. Both Soma and legacy PA cards are hidden even if pushed in remote snapshot; normal thread remains visible.
    const renderedSessionIds = [...container.querySelectorAll('.t3i-item[data-session-id]')].map((el) => el.getAttribute('data-session-id'));
    assert.deepEqual(renderedSessionIds, ['normal-1']);

    // 4. Clicking fixed entry opens soma panel and triggers fresh badge poll (second response: 0 attention, 2 activeWorkers).
    await act(async () => { saBtn.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    assert.equal(selectedPanel, 'soma');
    assert.equal(container.querySelector('[data-soma-entry="true"]')?.getAttribute('aria-current'), 'page');
    assert.equal(container.querySelector('[data-soma-badge]'), null, 'badge hides when attention reaches 0');
    assert.equal(container.querySelector('.t3i-sa-working')?.textContent, '2', 'shows activeWorkers indicator when attention=0');

    // 5. Clicking again toggles back to null (conversation).
    await act(async () => { container.querySelector('[data-soma-entry="true"]').click(); });
    assert.equal(selectedPanel, null);

    // 6. Narrow rail (!wide) also renders quick Soma icon button.
    await renderBrowser(false);
    const railSa = container.querySelector('.t3i-rail-sa');
    assert.ok(railSa, 'Narrow rail must render Soma button');
    assert.equal(railSa.getAttribute('data-panel-id'), 'soma');
  } finally {
    if (root) await act(async () => { root.unmount(); });
    for (const d of disposers.reverse()) { try { d(); } catch {} }
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.Node = prev.Node;
    globalThis.fetch = prev.fetch;
    globalThis.localStorage = prev.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
    dom.window.close();
  }
});

test('Client keeps legacy superagent-p0 fallback, omits entry when absent, and degrades silently on fetch failure', async () => {
  for (const scenario of ['legacy', 'absent', 'fetch-error']) {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1:59293/' });
    const prev = {
      window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement,
      Node: globalThis.Node, fetch: globalThis.fetch, localStorage: globalThis.localStorage,
      IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.Node = dom.window.Node;
    globalThis.localStorage = dom.window.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const fetchedUrls = [];
    globalThis.fetch = async (url) => {
      fetchedUrls.push(url);
      if (scenario === 'legacy') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            activeWorkers: 0,
            tasks: [{ id: 't1', status: 'waiting' }],
            pendingToolApprovals: [],
            deployments: [],
            proposals: [],
            schedules: [],
          }),
        };
      }
      throw new Error('offline');
    };

    let root = null;
    const disposers = [];
    try {
      const plugin = loadClientPlugin(dom.window);
      const panelInfo = makeSource({ activePanelId: null });
      const workspaces = makeSource({ items: [], pinnedSessionIds: [], archivedSessionIds: [] });
      const sessions = makeSource({ byId: {} });
      const localeSrc = makeSource({ id: 'zh' });
      const registered = [];
      const panelEntries = scenario === 'absent'
        ? [{ options: { id: 'plugins', order: 10, label: '插件' } }]
        : scenario === 'legacy'
          ? [{ options: { id: 'superagent-p0', order: 50, label: 'Superagent' } }]
          : [{ options: { id: 'soma', order: 50, label: 'Soma' } }];
      const remoteSnap = {
        schemaVersion: 1, generation: 'g2', revision: 1, phase: 'ready', error: null, receipts: [], snoozeSettings: { revision: 0, presets: [] },
        capabilities: { pendingIdentity: false, durableTree: true, awaitedWork: false }, cards: [],
      };
      const remote = {
        snapshot: async () => ({ ok: true, value: structuredClone(remoteSnap) }),
        follow: async function* (_req, signal) {
          yield structuredClone(remoteSnap);
          await new Promise((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener('abort', resolve, { once: true });
          });
        },
      };
      const ctx = {
        remote: { $mount: async () => {} },
        get: (name) => (name === 'remote.t3InboxPlus' ? remote : undefined),
        effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {}; },
        on() { return () => {}; },
        locale: { register: () => () => {}, getLocale: localeSrc.getSnapshot, subscribe: localeSrc.subscribe },
        layout: { panelInfo, selectPanel(id) { panelInfo.set({ activePanelId: id }); } },
        workspaces: { list: workspaces },
        sessions: { list: sessions },
        uiWorkspace: { openSession() {}, startSession() {} },
        cordisInspect: { register: () => () => {} },
        slots: {
          inject(_name, fn) { return ctx.effect(fn); },
          register(options, component) { registered.push({ options, component }); return () => {}; },
          entries: (name) => (name === 'sidebar.panellist' ? panelEntries : []),
          entriesOfSlot: (name) => (name === 'sidebar.panellist' ? panelEntries : []),
          subscribe: () => () => {},
        },
      };
      plugin.apply(ctx);
      await new Promise((r) => setTimeout(r, 30));
      const browserEntry = registered.find((e) => e.options?.name === 'sidebar.workspaces');
      const Browser = browserEntry.component;
      const inboxRuntime = browserEntry.options.inject().inbox;
      const useSub = (src) => (sel) => React.useSyncExternalStore(src.subscribe, () => sel(src.getSnapshot()));
      const container = dom.window.document.getElementById('root');
      root = ReactDOMClient.createRoot(container);
      await act(async () => {
        root.render(React.createElement(Browser, {
          wide: true, expandSidebar: () => {},
          useWorkspaces: useSub(workspaces), usePanelInfo: useSub(panelInfo), useSessions: useSub(sessions),
          renderFactorySlot: () => null, t: (k) => k, inbox: inboxRuntime,
        }));
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      if (scenario === 'absent') {
        assert.equal(container.querySelector('[data-soma-entry="true"]'), null);
        assert.equal(fetchedUrls.length, 0, 'must not poll Soma when panel is absent');
      } else if (scenario === 'legacy') {
        const btn = container.querySelector('[data-soma-entry="true"]');
        assert.ok(btn, 'legacy superagent-p0 fallback entry must render');
        assert.equal(btn.getAttribute('data-panel-id'), 'superagent-p0');
        assert.equal(btn.querySelector('[data-soma-badge]')?.textContent, '1');
        assert.deepEqual(fetchedUrls, ['/api/superagent-p0/workbench']);
      } else {
        assert.ok(container.querySelector('[data-soma-entry="true"]'), 'entry still renders on fetch failure');
        assert.equal(container.querySelector('[data-soma-badge]'), null);
        assert.equal(container.querySelector('.t3i-toast'), null, 'fetch failure must not surface error toast');
        assert.deepEqual(fetchedUrls, ['/api/soma/workbench']);
      }
    } finally {
      if (root) await act(async () => { root.unmount(); });
      for (const d of disposers.reverse()) { try { d(); } catch {} }
      globalThis.window = prev.window;
      globalThis.document = prev.document;
      globalThis.HTMLElement = prev.HTMLElement;
      globalThis.Node = prev.Node;
      globalThis.fetch = prev.fetch;
      globalThis.localStorage = prev.localStorage;
      globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
      dom.window.close();
    }
  }
});
