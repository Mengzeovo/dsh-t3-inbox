import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const requirePeer = createRequire(import.meta.url);

const React = requirePeer('react');
const { act } = React;
const ReactDOM = requirePeer('react-dom');
const ReactDOMClient = requirePeer('react-dom/client');
const { JSDOM } = requirePeer('jsdom');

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
    running: false,
    archived: overrides.archived ?? false,
    canSettle: overrides.canSettle ?? (overrides.section !== 'settled'),
    canSnooze: true,
    completeness: 'complete',
    context: `ctx-${id}`,
    members: [],
    pending: [],
    result: { seq: 10, time: 2000, sessionId: id, kind: 'turn-end', turn: 1, reason: { kind: 'completed' } },
    settledAt: overrides.section === 'settled' ? (overrides.settledAt ?? 5000) : null,
    sortAt: overrides.sortAt ?? 5000,
    revision: 1,
    settledThrough: {},
    runtime: { running: false, queue: [], completeness: 'complete' },
    ...overrides,
  };
}

async function mountInboxFixture({ cards, locale = 'zh', withArchiveApi = true }) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1:59293/' });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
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
  const sessions = makeSource({ byId: {} });
  const localeSrc = makeSource({ id: locale });
  const dictionaries = {};
  const registered = [];
  const disposers = [];
  const actCalls = [];
  const archiveCalls = [];
  const unarchiveCalls = [];

  let currentSnap = {
    schemaVersion: 1,
    generation: 'gen-archive-test',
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
          if (queue.length) {
            yield queue.shift();
          } else {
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
        if (req.kind === 'settle') return { ...c, section: 'settled', settledAt: Date.now(), canSettle: false, revision: c.revision + 1 };
        if (req.kind === 'restore') return { ...c, section: 'active', settledAt: null, canSettle: true, revision: c.revision + 1 };
        return c;
      });
      pushSnapshot({ ...currentSnap, revision: currentSnap.revision + 1, cards: nextCards });
      return {
        ok: true,
        value: {
          status: 'committed',
          operationId: req.operationId,
          revision: (currentSnap.cards.find((c) => c.sessionId === req.sessionId)?.revision ?? 1),
          effect: 'effective',
          receipt: {
            operationId: req.operationId,
            committedAt: Date.now(),
            expiresAt: Date.now() + 5000,
            revision: 2,
            before: { settledThrough: {}, settledAt: null, snooze: null },
          },
        },
      };
    },
  };

  const workspacesApi = {
    list: workspaces,
    ...(withArchiveApi ? {
      archiveSession: async (sessionId, opts) => {
        archiveCalls.push({ sessionId, opts });
        const cur = workspaces.getSnapshot();
        if (!cur.archivedSessionIds.includes(sessionId)) {
          workspaces.set({ ...cur, archivedSessionIds: [...cur.archivedSessionIds, sessionId] });
        }
        return { ok: true };
      },
      unarchiveSession: async (sessionId) => {
        unarchiveCalls.push(sessionId);
        const cur = workspaces.getSnapshot();
        workspaces.set({ ...cur, archivedSessionIds: cur.archivedSessionIds.filter((id) => id !== sessionId) });
        return { ok: true };
      },
    } : {}),
  };

  const ctx = {
    remote: { $mount: async () => {} },
    get: (name) => (name === 'remote.t3InboxPlus' ? remote : undefined),
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {}; },
    on() { return () => {}; },
    locale: {
      register: (_ns, lang, dict) => { dictionaries[lang] = dict; return () => {}; },
      getLocale: localeSrc.getSnapshot,
      subscribe: localeSrc.subscribe,
    },
    layout: {
      panelInfo,
      selectPanel(id) { panelInfo.set({ activePanelId: id }); },
    },
    workspaces: workspacesApi,
    sessions: { list: sessions },
    uiWorkspace: { openSession() {}, startSession() {} },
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
    globalThis.localStorage = prev.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
    dom.window.close();
  };

  return { dom, container, runtime: inboxRuntime, dictionaries, actCalls, archiveCalls, unarchiveCalls, cleanup };
}

test('Sidebar primary button is restored to Settle (收尾) and does not trigger archiveSession', async () => {
  const fixture = await mountInboxFixture({
    locale: 'zh',
    cards: [
      makeCard('a1', { title: 'Active task', section: 'active' }),
      makeCard('s1', { title: 'Settled task', section: 'settled' }),
    ],
  });
  try {
    const primaryBtn = fixture.container.querySelector('.t3i-item[data-session-id="a1"] .t3i-primary-action');
    assert.ok(primaryBtn, 'Active card must have primary action button');
    assert.equal(primaryBtn.textContent, '收尾');
    assert.equal(primaryBtn.getAttribute('aria-label'), '收尾');
    // Check icon has single checkmark path (not archive rect+paths)
    assert.equal(primaryBtn.querySelectorAll('svg rect').length, 0);
    assert.equal(primaryBtn.querySelector('svg path')?.getAttribute('d'), 'M20 6 9 17l-5-5');

    await act(async () => { primaryBtn.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    assert.equal(fixture.archiveCalls.length, 0, 'Clicking sidebar 收尾 must NOT archive');
    assert.equal(fixture.actCalls.length, 1);
    assert.equal(fixture.actCalls[0].sessionId, 'a1');
    assert.equal(fixture.actCalls[0].kind, 'settle');
    assert.equal(fixture.container.querySelector('.t3i-foot-undo .t3i-foot-undo-text')?.textContent, '已收尾，');
  } finally {
    await fixture.cleanup();
  }
});

test('Footer archive button opens modal defaulting to all settled threads, supports partial selection, one-click archive, and Undo', async () => {
  const fixture = await mountInboxFixture({
    locale: 'zh',
    cards: [
      makeCard('a1', { title: 'Active thread', section: 'active', workspaceId: 'ws-a' }),
      makeCard('p1', { title: 'Pinned thread', section: 'active', pinned: true, workspaceId: 'ws-a' }),
      makeCard('s1', { title: 'Settled One', section: 'settled', settledAt: 9000, workspaceId: 'ws-a' }),
      makeCard('s2', { title: 'Settled Two', section: 'settled', settledAt: 8000, workspaceId: 'ws-a' }),
      makeCard('s3', { title: 'Settled Three', section: 'settled', settledAt: 7000, workspaceId: 'ws-b' }),
      makeCard('arch1', { title: 'Already Archived', section: 'settled', archived: true, workspaceId: 'ws-a' }),
    ],
  });
  try {
    const archiveBtn = fixture.container.querySelector('.t3i-foot-archive');
    assert.ok(archiveBtn, 'Footer archive button must render when archiveSession capability exists');
    assert.equal(archiveBtn.querySelector('.t3i-foot-archive-badge')?.textContent, '3');
    assert.equal(archiveBtn.getAttribute('aria-label'), '批量归档已收尾会话（3）');

    await act(async () => { archiveBtn.click(); });

    const modal = document.body.querySelector('.t3i-archive-modal');
    assert.ok(modal, 'Bulk archive modal must open in portal');
    assert.equal(modal.getAttribute('role'), 'dialog');
    assert.equal(modal.getAttribute('data-shortcut-modal'), 't3i-batch-archive');

    const itemNodes = () => [...modal.querySelectorAll('.t3i-archive-item')];
    const itemCheckbox = (id) => modal.querySelector(`.t3i-archive-item[data-session-id="${id}"] input[type="checkbox"]`);
    const selectAllCheckbox = () => modal.querySelector('.t3i-archive-select-all input[type="checkbox"]');
    const submitBtn = () => modal.querySelector('button[type="submit"]');
    const countText = () => modal.querySelector('.t3i-archive-count')?.textContent;

    // Only non-archived settled threads appear, in settled order, and all are checked by default.
    assert.deepEqual(itemNodes().map((el) => el.getAttribute('data-session-id')), ['s1', 's2', 's3']);
    assert.equal(itemCheckbox('s1').checked, true);
    assert.equal(itemCheckbox('s2').checked, true);
    assert.equal(itemCheckbox('s3').checked, true);
    assert.equal(selectAllCheckbox().checked, true);
    assert.equal(selectAllCheckbox().indeterminate, false);
    assert.equal(countText(), '已选 3 / 3');
    assert.equal(submitBtn().textContent, '一键归档（3）');
    assert.equal(submitBtn().disabled, false);

    // Uncheck s2 -> partial selection (2 / 3), master checkbox indeterminate.
    await act(async () => { itemCheckbox('s2').click(); });
    assert.equal(itemCheckbox('s2').checked, false);
    assert.equal(selectAllCheckbox().checked, false);
    assert.equal(selectAllCheckbox().indeterminate, true);
    assert.equal(countText(), '已选 2 / 3');
    assert.equal(submitBtn().textContent, '一键归档（2）');

    // Click master checkbox from partial -> selects all; click again -> deselects all and disables submit.
    await act(async () => { selectAllCheckbox().click(); });
    assert.equal(countText(), '已选 3 / 3');
    await act(async () => { selectAllCheckbox().click(); });
    assert.equal(countText(), '已选 0 / 3');
    assert.equal(submitBtn().textContent, '一键归档');
    assert.equal(submitBtn().disabled, true);

    // Select a partial subset (s1 and s3) and click one-click archive.
    await act(async () => { itemCheckbox('s1').click(); });
    await act(async () => { itemCheckbox('s3').click(); });
    assert.equal(countText(), '已选 2 / 3');
    assert.equal(submitBtn().textContent, '一键归档（2）');
    assert.equal(submitBtn().disabled, false);

    await act(async () => { submitBtn().click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    assert.equal(document.body.querySelector('.t3i-archive-modal'), null, 'Modal closes after archiving');
    assert.deepEqual(
      fixture.archiveCalls.map((call) => call.sessionId),
      ['s1', 's3'],
      'Only selected settled threads are archived',
    );
    // Remaining settled badge drops from 3 to 1 (s2 kept).
    assert.equal(fixture.container.querySelector('.t3i-foot-archive-badge')?.textContent, '1');
    // Footer Undo reflects Archived (not Settled) and clicking Undo unarchives s1 and s3.
    assert.equal(fixture.container.querySelector('.t3i-foot-undo .t3i-foot-undo-text')?.textContent, '已归档 2 个，');
    const undoBtn = fixture.container.querySelector('.t3i-foot-undo button');
    assert.ok(undoBtn);
    await act(async () => { undoBtn.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    assert.deepEqual(fixture.unarchiveCalls.sort(), ['s1', 's3']);
    assert.equal(fixture.container.querySelector('.t3i-foot-archive-badge')?.textContent, '3');
  } finally {
    await fixture.cleanup();
  }
});

test('Footer archive modal handles empty settled state, Escape close, and project filter scope', async () => {
  const fixture = await mountInboxFixture({
    locale: 'zh',
    cards: [
      makeCard('a1', { title: 'Active A', section: 'active', workspaceId: 'ws-a' }),
      makeCard('s-b', { title: 'Settled B', section: 'settled', workspaceId: 'ws-b' }),
    ],
  });
  try {
    // Filter to ws-a -> 0 settled threads in scope.
    await act(async () => { fixture.runtime.setWorkspaceFilter(['ws-a']); });
    const archiveBtn = fixture.container.querySelector('.t3i-foot-archive');
    assert.ok(archiveBtn);
    assert.equal(archiveBtn.querySelector('.t3i-foot-archive-badge'), null);

    await act(async () => { archiveBtn.click(); });
    const modal = document.body.querySelector('.t3i-archive-modal');
    assert.ok(modal);
    assert.equal(modal.querySelector('.t3i-archive-empty')?.textContent, '当前没有已收尾的会话。');
    assert.equal(modal.querySelector('button[type="submit"]')?.disabled, true);
    assert.match(modal.querySelector('.t3i-modal-help')?.textContent ?? '', /已筛选项目/);

    // Escape closes modal and restores focus to footer archive button.
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    assert.equal(document.body.querySelector('.t3i-archive-modal'), null);
    assert.equal(document.activeElement, archiveBtn);
  } finally {
    await fixture.cleanup();
  }
});

test('Footer archive button hides without archive capability and all 8 locales maintain key & placeholder symmetry', async () => {
  const fixture = await mountInboxFixture({
    locale: 'en',
    withArchiveApi: false,
    cards: [makeCard('s1', { title: 'Settled One', section: 'settled' })],
  });
  try {
    assert.equal(fixture.container.querySelector('.t3i-foot-archive'), null);
    const official = ['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt'];
    assert.deepEqual(Object.keys(fixture.dictionaries).sort(), [...official].sort());
    const enKeys = Object.keys(fixture.dictionaries.en).sort();
    const placeholdersOf = (str) => [...String(str).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const lang of official) {
      const dict = fixture.dictionaries[lang];
      assert.deepEqual(Object.keys(dict).sort(), enKeys, `key mismatch for ${lang}`);
      for (const key of enKeys) {
        const expected = placeholdersOf(fixture.dictionaries.en[key]).filter((p) => !(key === 'undoScreenSummary' && lang !== 'en' && p === 'plural'));
        assert.deepEqual(placeholdersOf(dict[key]), expected, `placeholder mismatch for ${lang}.${key}`);
      }
    }
  } finally {
    await fixture.cleanup();
  }
});
