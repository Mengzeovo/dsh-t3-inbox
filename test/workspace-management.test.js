import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Service } from '@deepseek-ai/cordis';
import { createRequire } from 'node:module';

const requirePeer = createRequire(import.meta.url);
import T3InboxService from '../index.js';

const { JSDOM } = requirePeer('jsdom');
const baseDom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:59293/' });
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
    workspaceId: 'workspaceId' in overrides ? overrides.workspaceId : 'ws-a',
    workspaceTitle: 'workspaceTitle' in overrides ? overrides.workspaceTitle : 'Project A',
    section: overrides.section ?? 'active',
    pinned: overrides.pinned ?? false,
    needsYou: false,
    running: false,
    archived: overrides.archived ?? false,
    canSettle: true,
    canSnooze: true,
    completeness: 'complete',
    context: `ctx-${id}`,
    members: [],
    pending: [],
    result: { seq: 10, time: 2000, sessionId: id, kind: 'turn-end', turn: 1, reason: { kind: 'completed' } },
    settledAt: null,
    sortAt: overrides.sortAt ?? 5000,
    revision: 1,
    settledThrough: {},
    runtime: { running: false, queue: [], completeness: 'complete' },
    ...overrides,
  };
}

async function mountWorkspaceFixture({
  cards,
  workspaceItems = [
    { workspaceId: 'ws-a', title: 'Project A', path: 'D:\\repo\\proj-a', sessionIds: ['c1'] },
    { workspaceId: 'ws-b', title: 'Project B', path: 'D:\\repo\\proj-b', sessionIds: ['c2'] },
  ],
  locale = 'zh',
  withDeleteApi = true,
  withRenameApi = true,
  editProject = null,
  environments = null,
  updateEnvironment = null,
  createRemote = null,
  deleteImpl = null,
  renameImpl = null,
  remoteAccessMap = null,
} = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><div id="settings-root"></div></body></html>', { url: 'http://127.0.0.1:59293/' });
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
    phase: 'ready',
    items: structuredClone(workspaceItems),
    pinnedSessionIds: [],
    archivedSessionIds: (cards ?? []).filter((c) => c.archived).map((c) => c.sessionId),
  });
  const sessions = makeSource({ byId: {} });
  const localeSrc = makeSource({ active: locale, locales: [], revision: 0 });
  const dictionaries = {};
  const registered = [];
  const disposers = [];
  const deleteCalls = [];
  const renameCalls = [];
  const createCalls = [];
  const contextMenus = [];

  let currentSnap = {
    schemaVersion: 1,
    generation: 'gen-ws-test',
    revision: 1,
    phase: 'ready',
    error: null,
    receipts: [],
    snoozeSettings: { revision: 0, presets: [] },
    capabilities: { pendingIdentity: false, durableTree: true, awaitedWork: false },
    cards: structuredClone(cards ?? []),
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
    act: async () => ({ ok: true, value: { status: 'committed', operationId: 'op', revision: 1, effect: 'effective' } }),
    pin: async () => ({ ok: true, value: { pinned: true } }),
    prepare: async () => ({ ok: true, value: { status: 'ready' } }),
    saveSnoozeSettings: async (req) => ({ ok: true, value: { status: 'committed', settings: { revision: req.revision + 1, presets: req.presets, error: null } } }),
  };

  const workspacesService = {
    list: workspaces,
    ...(environments ? { environments } : {}),
    ...(updateEnvironment ? { updateEnvironment } : {}),
    create: async ({ path: dir }) => {
      createCalls.push(dir);
      const id = `ws-new-${createCalls.length}`;
      const title = dir.split(/[\\/]/).filter(Boolean).pop() || dir;
      const cur = workspaces.getSnapshot();
      const added = { workspaceId: id, title, path: dir, sessionIds: [] };
      if (updateEnvironment) added.defaultEnvironmentId = `env-${id}`;
      workspaces.set({ ...cur, items: [...cur.items, added] });
      return added;
    },
    ...(withDeleteApi ? {
      delete: async (workspaceId) => {
        deleteCalls.push(workspaceId);
        if (deleteImpl) return await deleteImpl(workspaceId, workspaces);
        const cur = workspaces.getSnapshot();
        workspaces.set({ ...cur, items: cur.items.filter((w) => w.workspaceId !== workspaceId) });
      },
    } : {}),
    ...(withRenameApi ? {
      rename: async (workspaceId, title) => {
        renameCalls.push({ workspaceId, title });
        if (renameImpl) return await renameImpl(workspaceId, title, workspaces);
        const cur = workspaces.getSnapshot();
        const nextItems = cur.items.map((w) => (w.workspaceId === workspaceId ? { ...w, title } : w));
        workspaces.set({ ...cur, items: nextItems });
        return nextItems.find((w) => w.workspaceId === workspaceId);
      },
    } : {}),
  };

  const remoteAccessService = remoteAccessMap
    ? {
        source: (_kind, workspaceId, action) => ({
          getSnapshot: () => remoteAccessMap[`${workspaceId}:${action}`] ?? remoteAccessMap[action] ?? true,
        }),
      }
    : undefined;

  const workspaceRemote = updateEnvironment ? {
    create: async (request) => {
      if (createRemote) {
        createCalls.push(request.path);
        return createRemote(request);
      }
      const workspace = await workspacesService.create(request);
      return { ok: true, value: { created: true, workspace } };
    },
  } : undefined;
  let nextPickedPath = 'D:\\repo\\added-folder';
  const ctx = {
    get: (name) => {
      if (name === 'remote.t3InboxPlus') return remote;
      if (name === 'remote:workspace') return workspaceRemote;
      if (name === 'remoteAccess') return remoteAccessService;
      return undefined;
    },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    on: () => () => {},
    locale: {
      current: localeSrc,
      getLocale: () => localeSrc.getSnapshot(),
      register: (_ns, langOrMap, dict) => {
        if (typeof langOrMap === 'string') dictionaries[langOrMap] = dict;
        else if (langOrMap && typeof langOrMap === 'object') Object.assign(dictionaries, langOrMap);
        return () => {};
      },
    },
    layout: { panelInfo, openPanel: () => {}, closePanel: () => {} },
    uiWorkspace: {
      openSession: () => {},
      startSession: () => {},
      ...(editProject ? { editProject } : {}),
      pickDirectory: async () => nextPickedPath,
    },
    remote: {
      $mount: async () => {},
      // In Cordis 4.3, injecting remote does not grant property access to remote:workspace.
      get workspace() {
        if (!plugin.inject.includes('remote:workspace')) throw new Error('cannot get property "remote:workspace" without inject');
        return workspaceRemote;
      },
    },
    sessions: { list: sessions },
    workspaces: workspacesService,
    ...(remoteAccessService ? { remoteAccess: remoteAccessService } : {}),
    cordisInspect: { register: () => () => {} },
    shortcuts: { register: () => () => {}, catalog: makeSource([]) },
    contextMenus: {
      register: (entry) => { contextMenus.push(entry); return () => {}; },
    },
    slots: {
      inject: (_name, factory) => {
        const res = factory();
        if (res && typeof res[Symbol.iterator] === 'function') {
          for (const item of res) if (typeof item === 'function') disposers.push(item);
        } else if (typeof res === 'function') {
          disposers.push(res);
        }
        return () => {};
      },
      register: (opts, component) => {
        const entry = { opts, component };
        registered.push(entry);
        return () => {
          const idx = registered.indexOf(entry);
          if (idx >= 0) registered.splice(idx, 1);
        };
      },
      entries: () => [],
      entriesOfSlot: () => [],
      subscribe: () => () => {},
      onEntryError: () => () => {},
    },
  };

  await plugin.apply(ctx);
  await new Promise((r) => setTimeout(r, 15));

  const browserEntry = registered.find((e) => e.opts?.name === 'sidebar.workspaces');
  const settingsEntry = registered.find((e) => e.opts?.name === 'settings.section');
  assert.ok(browserEntry, 'InboxBrowser should mount on sidebar.workspaces');
  assert.ok(settingsEntry, 'InboxSettingsSection should mount on settings.section');
  const runtime = browserEntry.opts.inject().inbox;

  const t = (key, params) => {
    let text = String(dictionaries[locale]?.[key] ?? dictionaries.en?.[key] ?? key);
    if (params) for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
    return text;
  };
  const useWorkspaces = (sel) => React.useSyncExternalStore(
    (cb) => workspaces.subscribe(cb),
    () => sel(workspaces.getSnapshot()),
  );
  const usePanelInfo = (sel) => React.useSyncExternalStore(
    (cb) => panelInfo.subscribe(cb),
    () => sel(panelInfo.getSnapshot()),
  );
  const useSessions = (sel) => React.useSyncExternalStore(
    (cb) => sessions.subscribe(cb),
    () => sel(sessions.getSnapshot()),
  );

  const container = dom.window.document.getElementById('root');
  const useRemoteAccess = (action) => remoteAccessMap?.[action] ?? true;
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(React.createElement(browserEntry.component, {
      wide: true,
      expandSidebar: () => {},
      useWorkspaces,
      usePanelInfo,
      useSessions,
      useRemoteAccess,
      t,
      inbox: runtime,
    }));
  });

  const settingsContainer = dom.window.document.getElementById('settings-root');
  const settingsRoot = ReactDOMClient.createRoot(settingsContainer);
  await act(async () => {
    settingsRoot.render(React.createElement(settingsEntry.component, { inbox: runtime, t, useRemoteAccess }));
  });

  return {
    dom,
    container,
    settingsContainer,
    runtime,
    workspaces,
    deleteCalls,
    renameCalls,
    createCalls,
    contextMenus,
    pushSnapshot,
    setNextPickedPath: (p) => { nextPickedPath = p; },
    cleanup: async () => {
      await act(async () => {
        root.unmount();
        settingsRoot.unmount();
      });
      for (const d of disposers.reverse()) { try { d(); } catch {} }
      globalThis.window = prev.window;
      globalThis.document = prev.document;
      globalThis.HTMLElement = prev.HTMLElement;
      globalThis.Node = prev.Node;
      globalThis.localStorage = prev.localStorage;
      globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
      dom.window.close();
    },
  };
}

test('Filter popover shows path disambiguation, deletes workspace with native-consistent modal convergence, handles errors, and prunes active filter + stale card metadata', async () => {
  let rejectNext = true;
  let resolvePendingDelete = null;
  let releaseProjection = null;
  const fixture = await mountWorkspaceFixture({
    locale: 'zh',
    workspaceItems: [
      { workspaceId: 'ws-fe', title: 'app', path: 'D:\\work\\frontend\\app', sessionIds: ['c1'] },
      { workspaceId: 'ws-be', title: 'app', path: 'D:\\work\\backend\\app', sessionIds: ['c2'] },
    ],
    cards: [
      makeCard('c1', { title: 'Frontend Task', workspaceId: 'ws-fe', workspaceTitle: 'app', cwd: 'D:\\work\\frontend\\app' }),
      makeCard('c2', { title: 'Backend Task', workspaceId: 'ws-be', workspaceTitle: 'app', cwd: 'D:\\work\\backend\\app' }),
    ],
    deleteImpl: async (workspaceId, workspaces) => {
      if (rejectNext) {
        rejectNext = false;
        throw new Error('temporary network error');
      }
      await new Promise((resolve) => { resolvePendingDelete = resolve; });
      releaseProjection = () => {
        const cur = workspaces.getSnapshot();
        workspaces.set({ ...cur, items: cur.items.filter((w) => w.workspaceId !== workspaceId) });
      };
    },
  });

  try {
    // Filter by ws-fe first so we verify orphan-filter pruning on delete.
    await act(async () => { fixture.runtime.setWorkspaceFilter(['ws-fe']); });
    assert.deepEqual(fixture.runtime.store.getSnapshot().workspaceIds, ['ws-fe']);
    assert.equal(fixture.container.querySelectorAll('.t3i-item').length, 1);

    // Open filter popover and verify same-titled path suffixes + trailing actions + Add project footer.
    const filterBtn = fixture.container.querySelector('.t3i-project-filter');
    await act(async () => { filterBtn.click(); });
    const popover = fixture.container.querySelector('.t3i-filter-popover');
    assert.ok(popover);
    const suffixes = [...popover.querySelectorAll('.t3i-project-path-suffix')].map((el) => el.textContent.trim());
    assert.deepEqual(suffixes, ['frontend\\app', 'backend\\app']);
    assert.ok(popover.querySelector('.t3i-filter-add-btn')?.textContent?.includes('添加项目'));

    // Click Delete button for ws-fe -> popover closes, confirmation modal opens.
    const feDeleteBtn = popover.querySelector('.t3i-project-row[data-workspace-id="ws-fe"] .t3i-project-row-action-danger');
    assert.ok(feDeleteBtn);
    await act(async () => { feDeleteBtn.click(); });
    assert.equal(fixture.container.querySelector('.t3i-filter-popover'), null, 'Popover closes when delete modal opens');

    const modal = document.body.querySelector('.t3i-project-delete-modal');
    assert.ok(modal, 'Delete modal opens in portal');
    assert.equal(modal.getAttribute('data-shortcut-modal'), 't3i-project-delete');
    assert.equal(modal.querySelector('.t3i-modal-title')?.textContent, '删除工作区');
    assert.match(modal.querySelector('.t3i-modal-help')?.textContent ?? '', /保留.*未分组/);
    assert.equal(modal.querySelector('.t3i-project-modal-path')?.textContent, 'D:\\work\\frontend\\app');

    // First attempt fails -> modal stays open and displays alert.
    const confirmBtn = modal.querySelector('button[data-danger="true"]');
    await act(async () => { confirmBtn.click(); });
    assert.equal(modal.querySelector('[role="alert"]')?.textContent, 'temporary network error');
    assert.equal(confirmBtn.disabled, false);

    // Second attempt enters in-flight state -> buttons disabled & Escape blocked.
    await act(async () => { confirmBtn.click(); });
    assert.equal(confirmBtn.disabled, true);
    assert.equal(modal.querySelector('[role="status"]')?.textContent, '正在删除工作区…');
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    assert.ok(document.body.querySelector('.t3i-project-delete-modal'), 'Escape cannot close modal while deleting');

    // RPC resolves, but projection has not yet dropped ws-fe -> modal stays open until projection converges.
    await act(async () => { resolvePendingDelete(); });
    assert.ok(document.body.querySelector('.t3i-project-delete-modal'), 'Waits for workspaces.list projection convergence');
    assert.deepEqual(fixture.runtime.store.getSnapshot().workspaceIds, [], 'Active filter on deleted workspace is pruned immediately');

    // Projection drops ws-fe -> modal closes, focus returns, and both threads are visible without fake-empty state.
    await act(async () => { releaseProjection(); });
    assert.equal(document.body.querySelector('.t3i-project-delete-modal'), null, 'Modal closes once projection omits deleted id');
    assert.equal(fixture.container.querySelectorAll('.t3i-item').length, 2, 'Deleted workspace filter cleared so Inbox shows all threads');

    // Card c1's stale workspaceId is cleared immediately by enrichCard, so context menu no longer offers filtering by deleted ws-fe.
    const filterMenuEntry = fixture.contextMenus.find((m) => m.id === 't3inbox.filter');
    assert.ok(filterMenuEntry);
    const itemsForC1 = filterMenuEntry.resolve({ sessionId: 'c1' });
    assert.deepEqual(itemsForC1, [], 'Context menu hides filter action for deleted workspace');
    const itemsForC2 = filterMenuEntry.resolve({ sessionId: 'c2' });
    assert.equal(itemsForC2.length, 1, 'Surviving workspace keeps filter action');
  } finally {
    await fixture.cleanup();
  }
});

function makeEnvironment(environmentId, ...paths) {
  return {
    environmentId,
    resources: paths.map((path) => ({ kind: 'dir', path })),
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  };
}

test('Folder counts and paths follow environment updates in the filter, settings, and new session menu', async () => {
  const main = 'D:\\work\\frontend';
  const other = 'E:\\shared\\docs';
  const second = makeEnvironment('env-b', 'D:\\work\\other');
  const environments = makeSource([second, makeEnvironment('env-a', main, other)]);
  const fixture = await mountWorkspaceFixture({
    environments,
    workspaceItems: [
      { workspaceId: 'ws-a', title: 'Web', path: main, defaultEnvironmentId: 'env-a', sessionIds: [] },
      { workspaceId: 'ws-b', title: 'Other', path: 'D:\\work\\other', defaultEnvironmentId: 'env-b', sessionIds: [] },
    ],
  });
  try {
    const { container, settingsContainer } = fixture;
    const filter = container.querySelector('.t3i-project-filter');
    await act(async () => { filter.click(); });
    const option = () => container.querySelector('.t3i-project-row[data-workspace-id="ws-a"] .t3i-project-option');
    const pathLabel = () => settingsContainer.querySelector('.t3i-settings-project-item[data-workspace-id="ws-a"] .t3i-settings-project-path');
    assert.match(option().textContent, /2 个文件夹/);
    assert.equal(option().title, [main, other].join('\n'));
    assert.match(pathLabel().textContent, /2 个文件夹/);
    assert.equal(pathLabel().title, option().title);
    assert.doesNotMatch(container.querySelector('.t3i-project-row[data-workspace-id="ws-b"]').textContent, /个文件夹/);

    // DSH delivers a new environment before the workspace's main path catches up.
    await act(async () => { environments.set([makeEnvironment('env-a', other, main), second]); });
    assert.equal(option().title, [other, main].join('\n'));
    assert.ok(pathLabel().textContent.includes(other));
    await act(async () => { filter.click(); });
    await act(async () => { container.querySelector('[aria-label="新建会话"]').click(); });
    const first = container.querySelector('.t3i-new-menu-list .t3i-project-option');
    assert.match(first.textContent, /2 个文件夹/);
    assert.equal(first.title, [other, main].join('\n'));
    await act(async () => { environments.set([second, makeEnvironment('env-a', other)]); });
    assert.equal(pathLabel().textContent, other);
    assert.equal(first.title, other);
    assert.doesNotMatch(first.textContent, /个文件夹/);
  } finally {
    await fixture.cleanup();
  }
});

test('Project search matches added folders, drops removed paths, and falls back to the workspace path', async () => {
  const environments = makeSource([makeEnvironment('env-web', '/srv/main', '/DATA/Team Docs')]);
  const fixture = await mountWorkspaceFixture({
    locale: 'en',
    environments,
    workspaceItems: [
      { workspaceId: 'ws-web', title: 'Portal', path: '/srv/main', defaultEnvironmentId: 'env-web', sessionIds: [] },
      { workspaceId: 'ws-api', title: 'Backend', path: '/srv/api', defaultEnvironmentId: 'env-api', sessionIds: [] },
    ],
  });
  try {
    const { container } = fixture;
    await act(async () => { container.querySelector('.t3i-project-filter').click(); });
    const input = container.querySelector('.t3i-project-query-input');
    const search = (query) => act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, query);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    const results = () => [...container.querySelectorAll('.t3i-project-row')].map((row) => row.dataset.workspaceId);
    await search(' team DOCS ');
    assert.deepEqual(results(), ['ws-web']);
    assert.match(container.querySelector('.t3i-project-row').textContent, /2 folders/);
    assert.ok(container.querySelector('.t3i-project-option').textContent.includes('/DATA/Team Docs'));
    await act(async () => { environments.set([makeEnvironment('env-web', '/srv/main')]); });
    assert.deepEqual(results(), []);
    await act(async () => { environments.set([makeEnvironment('env-api', '/srv/api', '/new/Team Docs')]); });
    assert.deepEqual(results(), ['ws-api']);
    await search('/srv/main');
    assert.deepEqual(results(), ['ws-web']);
    await search('portal');
    assert.deepEqual(results(), ['ws-web']);
    assert.ok(!container.querySelector('.t3i-project-option').textContent.includes('/srv/main'));
    await search('ws-api');
    assert.deepEqual(results(), ['ws-api']);
  } finally {
    await fixture.cleanup();
  }
});

function projectDialog() {
  return document.querySelector('[role="dialog"][aria-label="添加项目"]');
}

function dialogButton(label) {
  const button = [...projectDialog().querySelectorAll('button')].find((b) => b.textContent === label);
  assert.ok(button, `Missing project action: ${label}`);
  return button;
}

async function pickFolder(fixture, path) {
  fixture.setNextPickedPath(path);
  await act(async () => { dialogButton('添加文件夹').click(); });
}

test('Add project starts a folder draft instead of creating one workspace per picked folder', async () => {
  const environments = makeSource([]);
  const updates = [];
  const fixture = await mountWorkspaceFixture({
    environments,
    editProject: () => {},
    updateEnvironment: async (id, resources) => {
      updates.push({ ...makeEnvironment(id), resources });
      environments.set(updates.slice());
    },
  });
  try {
    const { container, createCalls } = fixture;
    await act(async () => { container.querySelector('button[aria-label="添加项目"]').click(); });
    assert.deepEqual(createCalls, [], 'opening Add project must not create a workspace');
    const dialog = projectDialog();
    assert.ok(dialog, 'a multi-folder dialog is visible before picking a single folder');
    const main = 'D:/repo/web';
    const shared = 'E:/work/shared docs';
    assert.ok(dialogButton('创建项目').disabled);
    await pickFolder(fixture, main);
    await pickFolder(fixture, shared);
    assert.ok(dialog.textContent.includes(main) && dialog.textContent.includes(shared));
    assert.match(dialog.textContent, /主目录/);
    assert.deepEqual(createCalls, [], 'picking folders changes only the draft');
    assert.deepEqual(updates, []);
    await act(async () => { dialogButton('创建项目').click(); });
    assert.deepEqual(createCalls, [main]);
    assert.deepEqual(updates, [makeEnvironment('env-ws-new-1', main, shared)]);
    assert.equal(projectDialog(), null);
    assert.match(fixture.settingsContainer.querySelector('[data-workspace-id="ws-new-1"] .t3i-settings-project-path').textContent, /2 个文件夹/);
  } finally {
    await fixture.cleanup();
  }
});

function folderFixture(options = {}) {
  return mountWorkspaceFixture({
    environments: makeSource([]),
    updateEnvironment: async () => assert.fail('Unexpected environment write'),
    editProject: () => assert.fail('Unexpected edit'),
    ...options,
  });
}

async function clickAdd(fixture) {
  await act(async () => { fixture.container.querySelector('button[aria-label="添加项目"]').click(); });
}

function pressDialogKey(key, shiftKey = false) {
  return act(async () => { document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })); });
}

function projectNameInput() {
  const field = projectDialog().querySelector('input[type="text"]');
  assert.ok(field, 'New project offers a project name before choosing folders');
  return field;
}

async function enterProjectName(value) {
  const field = projectNameInput();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    field.focus();
    setter.call(field, value);
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

test('A new project keeps its custom name across folder picks and saves it only after confirmation', async () => {
  const updates = [];
  const fixture = await folderFixture({ updateEnvironment: async (...args) => updates.push(args) });
  try {
    await clickAdd(fixture);
    assert.match(projectDialog().textContent, /项目名称/);
    await enterProjectName('  数据平台  ');
    await pickFolder(fixture, 'D:/repo/client');
    await pickFolder(fixture, 'E:/docs');
    assert.equal(projectNameInput().value, '  数据平台  ');
    await act(async () => { dialogButton('已有项目').click(); });
    assert.equal(projectDialog().querySelector('input'), null);
    await act(async () => { dialogButton('新建项目').click(); });
    assert.equal(projectNameInput().value, '  数据平台  ');
    assert.deepEqual(fixture.renameCalls, []);
    assert.deepEqual(fixture.createCalls, []);
    await act(async () => { dialogButton('创建项目').click(); });
    assert.deepEqual(fixture.createCalls, ['D:/repo/client']);
    assert.deepEqual(fixture.renameCalls, [{ workspaceId: 'ws-new-1', title: '数据平台' }]);
    assert.deepEqual(updates, [['env-ws-new-1', makeEnvironment('env-ws-new-1', 'D:/repo/client', 'E:/docs').resources]]);
    assert.equal(fixture.settingsContainer.querySelector('[data-workspace-id="ws-new-1"] .t3i-settings-project-name').textContent, '数据平台');
    assert.equal(projectDialog(), null);
  } finally {
    await fixture.cleanup();
  }
});

test('The default name follows the main folder, and clearing a typed name keeps the host default', async () => {
  const fixture = await folderFixture();
  try {
    await clickAdd(fixture);
    assert.match(projectNameInput().placeholder, /主文件夹名/);
    await pickFolder(fixture, 'D:\\Code\\应用\\');
    await pickFolder(fixture, 'E:/api');
    assert.equal(projectNameInput().placeholder, '应用');
    await enterProjectName('自定义名称');
    await act(async () => { projectDialog().querySelector('li button[aria-label^="移除"]').click(); });
    assert.equal(projectNameInput().value, '自定义名称');
    await enterProjectName('   ');
    assert.equal(projectNameInput().placeholder, 'api');
    await act(async () => { dialogButton('创建项目').click(); });
    assert.deepEqual(fixture.createCalls, ['E:/api']);
    assert.deepEqual(fixture.renameCalls, []);
    assert.equal(fixture.workspaces.getSnapshot().items.at(-1).title, 'api');
    assert.equal(projectDialog(), null);
  } finally {
    await fixture.cleanup();
  }
});

test('Setting a different main folder changes the preview, create path and folder order without renaming', async () => {
  const writes = [];
  const fixture = await folderFixture({ updateEnvironment: async (...args) => writes.push(args) });
  try {
    await clickAdd(fixture);
    await pickFolder(fixture, '/code/shell');
    await pickFolder(fixture, '/code/backend');
    await pickFolder(fixture, '/shared/icons');
    const promote = dialogButton('设为主目录');
    await act(async () => { promote.focus(); promote.click(); });
    assert.ok(document.activeElement === projectDialog().querySelector('li'), 'focus stays with the promoted folder');
    await pressDialogKey('Tab', true);
    assert.ok(document.activeElement === projectNameInput(), 'back-tab goes to the name, not the footer');
    assert.equal(projectNameInput().placeholder, 'backend');
    assert.equal(projectNameInput().value, '');
    assert.match(projectDialog().querySelector('li').textContent, /backend.*主目录/);
    assert.deepEqual(fixture.createCalls, []);
    await act(async () => { dialogButton('创建项目').click(); });
    assert.deepEqual(fixture.createCalls, ['/code/backend']);
    assert.deepEqual(fixture.renameCalls, []);
    assert.deepEqual(writes, [['env-ws-new-1', makeEnvironment('env-ws-new-1', '/code/backend', '/code/shell', '/shared/icons').resources]]);
  } finally {
    await fixture.cleanup();
  }
});

test('Naming a project with an IME does not submit the selected candidate; Enter then creates once', async () => {
  const fixture = await folderFixture();
  try {
    await clickAdd(fixture);
    await pickFolder(fixture, '/code/site');
    await enterProjectName('前端');
    const input = projectNameInput();
    await act(async () => { input.dispatchEvent(new window.Event('compositionstart', { bubbles: true })); });
    await pressDialogKey('Enter');
    assert.deepEqual(fixture.createCalls, []);
    await act(async () => { input.dispatchEvent(new window.Event('compositionend', { bubbles: true })); });
    await pressDialogKey('Enter');
    assert.deepEqual(fixture.createCalls, ['/code/site']);
    assert.deepEqual(fixture.renameCalls, [{ workspaceId: 'ws-new-1', title: '前端' }]);
    assert.equal(projectDialog(), null);
  } finally {
    await fixture.cleanup();
  }
});

test('Add project from settings deduplicates Windows paths, removes folders and cancels without writes', async () => {
  const fixture = await folderFixture();
  try {
    const trigger = [...fixture.settingsContainer.querySelectorAll('button')].find((b) => b.textContent === '添加项目');
    await act(async () => { trigger.click(); });
    assert.ok(document.activeElement === projectNameInput());
    await pressDialogKey('Tab');
    assert.ok(document.activeElement === dialogButton('添加文件夹'));
    await pickFolder(fixture, null);
    assert.ok(dialogButton('创建项目').disabled);
    await pickFolder(fixture, 'D:/Team/UI/');
    await pickFolder(fixture, 'd:\\team\\ui');
    assert.match(projectDialog().querySelector('[role=alert]').textContent, /已添加/);
    await pickFolder(fixture, 'E:/api');
    const remove = () => projectDialog().querySelectorAll('button[aria-label^="移除 "]');
    assert.equal(remove().length, 2);
    await act(async () => { remove()[0].click(); });
    assert.ok(!projectDialog().textContent.includes('Team'));
    assert.match(projectDialog().querySelector('li').textContent, /主目录/);
    await pressDialogKey('Escape');
    assert.equal(projectDialog(), null);
    assert.ok(document.activeElement === trigger);
    assert.deepEqual(fixture.createCalls, []);
    await clickAdd(fixture);
    assert.ok(dialogButton('创建项目').disabled);
  } finally {
    await fixture.cleanup();
  }
});

test('Add project from the filter offers existing projects by ID without replacing their folders', async () => {
  const edits = [];
  const fixture = await folderFixture({
    editProject: (id) => edits.push(id),
    remoteAccessMap: { 'ws-b:workspace/rename': false },
  });
  try {
    const trigger = fixture.container.querySelector('.t3i-project-filter');
    await act(async () => { trigger.click(); });
    await act(async () => { fixture.container.querySelector('.t3i-filter-add-btn').click(); });
    assert.equal(fixture.container.querySelector('.t3i-filter-popover'), null);
    await act(async () => { dialogButton('已有项目').click(); });
    assert.doesNotMatch(projectDialog().textContent, /Project B/);
    const item = [...projectDialog().querySelectorAll('button')].find((el) => el.textContent.includes('Project A'));
    await act(async () => { item.click(); });
    assert.deepEqual(edits, ['ws-a']);
    assert.deepEqual(fixture.createCalls, []);
    assert.equal(projectDialog(), null);
  } finally {
    await fixture.cleanup();
  }
});

test('Empty state opens the folder dialog and respects global create and folder permissions', async () => {
  const access = { 'workspace/updateEnvironment': false };
  const writes = [];
  const fixture = await folderFixture({ workspaceItems: [], remoteAccessMap: access, updateEnvironment: async (...args) => writes.push(args) });
  try {
    await act(async () => { fixture.container.querySelector('.t3i-empty-add').click(); });
    assert.match(projectDialog().textContent, /单文件夹/);
    assert.ok(document.activeElement === projectNameInput());
    await pressDialogKey('Tab');
    assert.ok(document.activeElement === dialogButton('添加文件夹'));
    await pressDialogKey('Tab');
    assert.ok(document.activeElement === dialogButton('取消'));
    await pressDialogKey('Tab', true);
    assert.ok(document.activeElement === dialogButton('添加文件夹'));
    assert.doesNotMatch(projectDialog().textContent, /已有项目/);
    await pickFolder(fixture, '/code/one');
    assert.ok(dialogButton('添加文件夹').disabled);
    await act(async () => { dialogButton('创建项目').click(); });
    assert.deepEqual(fixture.createCalls, ['/code/one']);
    assert.deepEqual(writes, []);
    assert.equal(projectDialog(), null);
    assert.ok(document.activeElement === fixture.container.querySelector('button[aria-label="添加项目"]'));
    access['workspace/create'] = false;
    await clickAdd(fixture);
    assert.ok(document.activeElement === dialogButton('取消'));
    assert.ok(dialogButton('添加文件夹').disabled);
    assert.ok(dialogButton('创建项目').disabled);
    assert.match(projectDialog().textContent, /无法添加项目/);
  } finally {
    await fixture.cleanup();
  }
});

test('Revoking multi-folder access before confirmation blocks creation, but removing extras restores single-folder creation', async () => {
  const access = {};
  const fixture = await folderFixture({ remoteAccessMap: access });
  try {
    await clickAdd(fixture);
    await pickFolder(fixture, '/code/App');
    await pickFolder(fixture, '/code/app');
    assert.equal(projectDialog().querySelectorAll('li').length, 2, 'POSIX paths are case-sensitive');
    access['workspace/updateEnvironment'] = false;
    await act(async () => { fixture.workspaces.set({ ...fixture.workspaces.getSnapshot() }); });
    assert.ok(dialogButton('创建项目').disabled);
    await act(async () => { dialogButton('创建项目').click(); });
    assert.deepEqual(fixture.createCalls, []);
    await act(async () => { projectDialog().querySelectorAll('li button[aria-label^="移除 "]')[1].click(); });
    assert.equal(dialogButton('创建项目').disabled, false);
  } finally {
    await fixture.cleanup();
  }
});

test('An existing main folder returned by the host never replaces its saved resources', async () => {
  const edits = [];
  const writes = [];
  const workspace = { workspaceId: 'ws-a', defaultEnvironmentId: 'env-a', title: 'Team', path: '/team', sessionIds: [] };
  const environments = makeSource([makeEnvironment('env-a', '/team', '/old')]);
  const fixture = await folderFixture({
    workspaceItems: [workspace], environments,
    editProject: (id) => edits.push(id),
    createRemote: async () => ({ ok: true, value: { workspace, created: false } }),
    updateEnvironment: async (...args) => writes.push(args),
  });
  try {
    await clickAdd(fixture);
    await enterProjectName('不应覆盖 Team');
    await pickFolder(fixture, '/alias-to-team');
    await pickFolder(fixture, '/docs');
    await act(async () => { dialogButton('创建项目').click(); });
    assert.match(projectDialog().querySelector('[role=alert]').textContent, /已有项目/);
    assert.deepEqual(writes, []);
    assert.deepEqual(fixture.renameCalls, []);
    assert.equal(fixture.workspaces.getSnapshot().items[0].title, 'Team');
    assert.deepEqual(environments.getSnapshot(), [makeEnvironment('env-a', '/team', '/old')]);
    await act(async () => { dialogButton('编辑项目').click(); });
    assert.deepEqual(edits, ['ws-a']);
    assert.deepEqual(fixture.createCalls, ['/alias-to-team']);
    assert.equal(projectDialog(), null);
  } finally {
    await fixture.cleanup();
  }
});

test('A failed name save keeps the project and extra folders, and opens editing without a second create', async () => {
  const edits = [];
  const writes = [];
  const fixture = await folderFixture({
    renameImpl: async () => { throw new Error('offline'); },
    editProject: (id) => edits.push(id),
    updateEnvironment: async (...args) => writes.push(args),
  });
  try {
    await clickAdd(fixture);
    await enterProjectName('控制台');
    await pickFolder(fixture, '/repo/ui');
    await pickFolder(fixture, '/repo/sdk');
    await act(async () => { dialogButton('创建项目').click(); });
    assert.match(projectDialog().querySelector('[role=alert]').textContent, /项目已创建.*名称/);
    assert.doesNotMatch(projectDialog().textContent, /创建项目|移除/);
    assert.deepEqual(writes, [['env-ws-new-1', makeEnvironment('env-ws-new-1', '/repo/ui', '/repo/sdk').resources]]);
    assert.deepEqual(fixture.renameCalls, [{ workspaceId: 'ws-new-1', title: '控制台' }]);
    assert.deepEqual(fixture.deleteCalls, []);
    await act(async () => { dialogButton('编辑项目').click(); });
    assert.deepEqual(edits, ['ws-new-1']);
    assert.deepEqual(fixture.createCalls, ['/repo/ui']);
  } finally {
    await fixture.cleanup();
  }
});

test('After a name save fails, editing the new title does not require multi-folder access', async () => {
  const edits = [];
  const fixture = await folderFixture({
    remoteAccessMap: { 'workspace/updateEnvironment': false },
    renameImpl: async () => { throw new Error('offline'); },
    editProject: (id) => edits.push(id),
  });
  try {
    await clickAdd(fixture);
    await enterProjectName('客户端');
    await pickFolder(fixture, '/repo/app');
    await act(async () => { dialogButton('创建项目').click(); });
    assert.match(projectDialog().querySelector('[role=alert]').textContent, /项目已创建.*名称/);
    await act(async () => { dialogButton('编辑项目').click(); });
    assert.deepEqual(edits, ['ws-new-1']);
    assert.deepEqual(fixture.createCalls, ['/repo/app']);
  } finally {
    await fixture.cleanup();
  }
});

test('Rename access is checked for the new project, without losing a valid default or retrying creation', async () => {
  const fixture = await folderFixture({ remoteAccessMap: { 'ws-new-1:workspace/rename': false } });
  try {
    await clickAdd(fixture);
    await pickFolder(fixture, '/repo/client');
    await enterProjectName('网站');
    await act(async () => { dialogButton('创建项目').click(); });
    assert.deepEqual(fixture.createCalls, ['/repo/client']);
    assert.deepEqual(fixture.renameCalls, []);
    assert.equal(fixture.workspaces.getSnapshot().items.at(-1).title, 'client');
    assert.match(projectDialog().querySelector('[role=alert]').textContent, /项目已创建.*名称/);
    assert.doesNotMatch(projectDialog().textContent, /创建项目|编辑项目/);
    await pressDialogKey('Escape');
    assert.equal(projectDialog(), null);
  } finally {
    await fixture.cleanup();
  }
});

test('An incomplete folder update preserves the new primary and offers editing without a second create', async () => {
  const edits = [];
  const writes = [];
  const fixture = await folderFixture({
    editProject: (id) => edits.push(id),
    updateEnvironment: async (...args) => { writes.push(args); throw new Error('offline'); },
  });
  try {
    await clickAdd(fixture);
    await pickFolder(fixture, '/new');
    await pickFolder(fixture, '/shared');
    await act(async () => { dialogButton('创建项目').click(); });
    assert.match(projectDialog().querySelector('[role=alert]').textContent, /项目已创建/);
    assert.ok(projectDialog().textContent.includes('/shared'));
    assert.doesNotMatch(projectDialog().textContent, /创建项目|移除/);
    assert.equal(writes.length, 1);
    assert.deepEqual(fixture.deleteCalls, []);
    await act(async () => { dialogButton('编辑项目').click(); });
    assert.deepEqual(edits, ['ws-new-1']);
    assert.deepEqual(fixture.createCalls, ['/new']);
  } finally {
    await fixture.cleanup();
  }
});

test('The folder draft survives creation errors and only submits once during a slow retry', async () => {
  let resolveCreate;
  const pending = new Promise((resolve) => { resolveCreate = resolve; });
  const writes = [];
  let first = true;
  const fixture = await folderFixture({
    createRemote: async () => {
      if (first) {
        first = false;
        return { ok: false, error: { code: 'workspace/invalid-path' } };
      }
      return pending;
    },
    updateEnvironment: async (...args) => writes.push(args),
  });
  try {
    await clickAdd(fixture);
    await pickFolder(fixture, '/alias');
    await pickFolder(fixture, '/docs');
    await act(async () => { dialogButton('创建项目').click(); });
    assert.match(projectDialog().querySelector('[role=alert]').textContent, /添加项目失败/);
    assert.match(projectDialog().querySelector('[role=alert]').textContent, /主目录/);
    assert.equal(projectDialog().querySelectorAll('li').length, 2);
    assert.deepEqual(writes, []);
    const submit = dialogButton('创建项目');
    await act(async () => { submit.click(); submit.click(); });
    await pressDialogKey('Escape');
    assert.ok(submit.disabled && projectDialog());
    assert.match(submit.textContent, /正在创建/);
    assert.deepEqual(fixture.createCalls, ['/alias', '/alias']);
    const workspace = { workspaceId: 'new', defaultEnvironmentId: 'new-env', path: '/physical' };
    await act(async () => { resolveCreate({ ok: true, value: { created: true, workspace } }); });
    assert.deepEqual(writes, [['new-env', makeEnvironment('new-env', '/physical', '/docs').resources]]);
    assert.equal(projectDialog(), null);
  } finally {
    await fixture.cleanup();
  }
});

test('Native project editing opens the workspace by id from the filter and settings, respecting rename access', async () => {
  const edits = [];
  const remoteAccessMap = { 'ws-b:workspace/rename': false };
  const fixture = await mountWorkspaceFixture({
    editProject: (id) => edits.push(id),
    remoteAccessMap,
  });
  try {
    const { container, settingsContainer } = fixture;
    await act(async () => { container.querySelector('.t3i-project-filter').click(); });
    const pencil = container.querySelector('.t3i-project-row[data-workspace-id="ws-a"] .t3i-project-row-action:not(.t3i-project-row-action-danger)');
    assert.match(pencil.getAttribute('aria-label'), /编辑.*Project A.*文件夹/);
    assert.equal(container.querySelector('.t3i-project-row[data-workspace-id="ws-b"] .t3i-project-row-action:not(.t3i-project-row-action-danger)'), null);
    await act(async () => { pencil.click(); });
    assert.deepEqual(edits, ['ws-a']);
    assert.equal(container.querySelector('.t3i-filter-popover'), null);

    const edit = settingsContainer.querySelector('.t3i-settings-project-item[data-workspace-id="ws-a"] .t3i-setting-subcontrol:not(.t3i-setting-danger)');
    assert.equal(edit.textContent, '编辑');
    assert.equal(settingsContainer.querySelector('.t3i-settings-project-item[data-workspace-id="ws-b"] .t3i-setting-subcontrol:not(.t3i-setting-danger)'), null);
    await act(async () => { edit.click(); });
    assert.deepEqual(edits, ['ws-a', 'ws-a']);
    assert.equal(document.querySelector('.t3i-project-rename-modal'), null);

    remoteAccessMap['ws-a:workspace/rename'] = false;
    await act(async () => { edit.click(); });
    assert.deepEqual(edits, ['ws-a', 'ws-a'], 'revoked access prevents opening the dialog');
    assert.match(document.querySelector('.t3i-toast[role="alert"]')?.textContent ?? '', /权限/);
    assert.equal(edit.isConnected, false);
    assert.deepEqual(fixture.renameCalls, []);
    assert.deepEqual(fixture.createCalls, []);
  } finally {
    await fixture.cleanup();
  }
});

test('Rename modal validates duplicates and IME composition, commits rename, and updates UI', async () => {
  const fixture = await mountWorkspaceFixture({ locale: 'zh' });
  try {
    const filterBtn = fixture.container.querySelector('.t3i-project-filter');
    await act(async () => { filterBtn.click(); });
    const renameBtn = fixture.container.querySelector('.t3i-project-row[data-workspace-id="ws-a"] .t3i-project-row-action:not(.t3i-project-row-action-danger)');
    assert.ok(renameBtn);
    await act(async () => { renameBtn.click(); });

    const modal = document.body.querySelector('.t3i-project-rename-modal');
    assert.ok(modal);
    assert.equal(modal.getAttribute('data-shortcut-modal'), 't3i-project-rename');
    const input = modal.querySelector('input[type="text"]');
    const submitBtn = modal.querySelector('button[type="submit"]');
    assert.equal(input.value, 'Project A');
    assert.equal(submitBtn.disabled, true, 'Unchanged title disables submit');

    const setInput = async (val) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      await act(async () => {
        setter.call(input, val);
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
    };

    // Duplicate title blocks submit and renders conflict alert.
    await setInput('Project B');
    assert.equal(submitBtn.disabled, true);
    assert.match(modal.querySelector('[role="alert"]')?.textContent ?? '', /Project B/);

    // Whitespace-only blocks submit.
    await setInput('   ');
    assert.equal(submitBtn.disabled, true);

    // Valid title during IME composition ignores Enter.
    await setInput('Core Platform');
    assert.equal(submitBtn.disabled, false);
    await act(async () => {
      input.dispatchEvent(new window.Event('compositionstart', { bubbles: true }));
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    assert.equal(fixture.renameCalls.length, 0, 'Enter during IME composition does not submit');

    // End composition and submit with Enter.
    await act(async () => {
      input.dispatchEvent(new window.Event('compositionend', { bubbles: true }));
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    assert.deepEqual(fixture.renameCalls, [{ workspaceId: 'ws-a', title: 'Core Platform' }]);
    assert.equal(document.body.querySelector('.t3i-project-rename-modal'), null);
    assert.equal(fixture.workspaces.getSnapshot().items.find((w) => w.workspaceId === 'ws-a')?.title, 'Core Platform');
  } finally {
    await fixture.cleanup();
  }
});

test('Settings Workspaces section lists folders with thread counts, supports Add/Rename/Delete, and isolates Escape from underlying modals', async () => {
  const fixture = await mountWorkspaceFixture({
    locale: 'zh',
    cards: [
      makeCard('c1', { workspaceId: 'ws-a', workspaceTitle: 'Project A' }),
      makeCard('c2', { workspaceId: 'ws-a', workspaceTitle: 'Project A', archived: true }),
      makeCard('c3', { workspaceId: 'ws-b', workspaceTitle: 'Project B' }),
    ],
  });
  try {
    const section = fixture.settingsContainer.querySelector('.t3i-settings-projects');
    assert.ok(section);
    const items = [...section.querySelectorAll('.t3i-settings-project-item')];
    assert.equal(items.length, 2);
    assert.equal(items[0].querySelector('.t3i-settings-project-name')?.textContent, 'Project A');
    assert.equal(items[0].querySelector('.t3i-settings-project-count')?.textContent, '1 个会话', 'Excludes archived threads from count');
    assert.equal(items[0].querySelector('.t3i-settings-project-path')?.textContent, 'D:\\repo\\proj-a');

    // Add folder from Settings.
    const addBtn = [...fixture.settingsContainer.querySelectorAll('.t3i-setting-control')].find((b) => b.textContent === '添加项目');
    assert.ok(addBtn);
    await act(async () => { addBtn.click(); });
    assert.equal(fixture.createCalls.length, 1);
    assert.equal(fixture.settingsContainer.querySelectorAll('.t3i-settings-project-item').length, 3);

    // Open Delete modal from Settings and verify Escape stops propagation to any outer listener.
    let outerEscCalls = 0;
    const outerEsc = () => { outerEscCalls += 1; };
    window.addEventListener('keydown', outerEsc);
    try {
      const removeBtn = fixture.settingsContainer.querySelector('.t3i-settings-project-item[data-workspace-id="ws-b"] .t3i-setting-danger');
      assert.ok(removeBtn);
      await act(async () => { removeBtn.click(); });
      assert.ok(document.body.querySelector('.t3i-project-delete-modal'));
      await act(async () => {
        window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      assert.equal(document.body.querySelector('.t3i-project-delete-modal'), null);
      assert.equal(outerEscCalls, 0, 'Escape inside modal must not leak to outer Settings modal');

      // Re-open and confirm delete.
      await act(async () => { removeBtn.click(); });
      await act(async () => { document.body.querySelector('.t3i-project-delete-modal button[data-danger="true"]').click(); });
      assert.deepEqual(fixture.deleteCalls, ['ws-b']);
      assert.equal(fixture.settingsContainer.querySelector('.t3i-settings-project-item[data-workspace-id="ws-b"]'), null);
    } finally {
      window.removeEventListener('keydown', outerEsc);
    }
  } finally {
    await fixture.cleanup();
  }
});

test('Capability and remoteAccess gating hide unauthorized Rename/Delete buttons and external workspace deletion prunes filter', async () => {
  const fixture = await mountWorkspaceFixture({
    locale: 'en',
    remoteAccessMap: {
      'ws-a:workspace/delete': false,
      'ws-a:workspace/rename': true,
      'ws-b:workspace/delete': true,
      'ws-b:workspace/rename': false,
    },
  });
  try {
    // Open filter popover and verify per-workspace access gating.
    await act(async () => { fixture.container.querySelector('.t3i-project-filter').click(); });
    const rowA = fixture.container.querySelector('.t3i-project-row[data-workspace-id="ws-a"]');
    const rowB = fixture.container.querySelector('.t3i-project-row[data-workspace-id="ws-b"]');
    assert.equal(rowA.querySelectorAll('.t3i-project-row-action').length, 1);
    assert.equal(rowA.querySelector('.t3i-project-row-action-danger'), null, 'ws-a delete hidden by remoteAccess');
    assert.equal(rowB.querySelectorAll('.t3i-project-row-action').length, 1);
    assert.ok(rowB.querySelector('.t3i-project-row-action-danger'), 'ws-b delete allowed while rename hidden');

    // External deletion (e.g. from native Workspaces View) prunes active filter automatically.
    await act(async () => { fixture.runtime.setWorkspaceFilter(['ws-b']); });
    assert.deepEqual(fixture.runtime.store.getSnapshot().workspaceIds, ['ws-b']);
    await act(async () => {
      const cur = fixture.workspaces.getSnapshot();
      fixture.workspaces.set({ ...cur, items: cur.items.filter((w) => w.workspaceId !== 'ws-b') });
    });
    assert.deepEqual(fixture.runtime.store.getSnapshot().workspaceIds, [], 'External deletion prunes stale filter');
  } finally {
    await fixture.cleanup();
  }
});

test('Host T3InboxService refreshes snapshot on workspace table changes and ignores root workspace state writes', async () => {
  const listeners = new Map();
  let workspacesList = [{ id: 'ws-a', title: 'Alpha', sessionIds: ['s1'] }];
  let listCalls = 0;
  const records = new Map();
  const settings = new Map();
  const makeTable = (map) => ({
    get: (id) => map.get(id),
    entries: () => map.entries(),
    put: async (id, value) => { map.set(id, structuredClone(value)); },
    update: async (id, fn) => {
      const next = fn(map.get(id));
      if (next !== undefined) map.set(id, structuredClone(next));
      return next;
    },
  });
  const progress = (id) => ({
    sessionId: id,
    inheritedEventCount: 0,
    latestWork: { seq: 1, time: 1000, sessionId: id, kind: 'turn-start', turn: 1 },
    latestResult: { seq: 2, time: 2000, sessionId: id, kind: 'turn-end', turn: 1, reason: { kind: 'completed' } },
    latestFailure: null,
    latestHumanInput: null,
    turn: { start: { seq: 1, time: 1000, sessionId: id, kind: 'turn-start', turn: 1 }, end: { seq: 2, time: 2000, sessionId: id, kind: 'turn-end', turn: 1, reason: { kind: 'completed' } } },
  });
  const ctx = {
    invocation: { peer: { principal: { kind: 'owner' } } },
    storageDomain: {
      open: async ({ name }) => ({
        table: () => makeTable(name === 'dsh_t3_inbox_plus' ? records : settings),
        close: async () => {},
      }),
    },
    effect: () => {},
    on: (name, fn) => { listeners.set(name, fn); return () => {}; },
    typert: { register: () => () => {} },
    cordisInspect: { register: () => () => {} },
    sessionProjections: { register: async () => ({ stateOf: (session) => progress(session.id) }) },
    typertGateway: { getPendingRemoteEvents: () => [] },
    sessions: { get: () => undefined },
    sessionQuery: {
      observeSession: async (id) => ({
        header: { id, createdAt: 100 },
        projections: { values: { title: { title: 'One' }, t3InboxProgress: progress(id) } },
        [Symbol.dispose]() {},
      }),
    },
    sessionController: {
      list: async () => {
        listCalls += 1;
        return {
          items: [{ sessionId: 's1', blank: false, updatedAt: 2000, cwd: 'D:\\repo\\alpha', projections: { values: { title: { title: 'One' }, t3InboxProgress: progress('s1') } } }],
        };
      },
      getRuntimeStatus: async () => ({ running: false, queue: [] }),
    },
    subagents: { listDescendants: async () => [] },
    workspaceRegistry: {
      list: () => workspacesList,
      pinnedSessionIds: [],
      archivedSessionIds: [],
    },
  };

  const service = Object.create(T3InboxService.prototype);
  service.ctx = ctx;
  service.generation = 'ws-sync-gen';
  service.contextSecret = 'ws-sync-secret';
  service.pending = new Map();
  service.ownerEpochs = new Map();
  service.followers = new Set();
  service.memberCache = new Map();
  service.rootSummaries = new Map();
  service.lastSnapshotSignature = null;
  service.internalDomainWrites = 0;
  service.snapshotMutationEpoch = 0;
  service.currentSnapshot = { schemaVersion: 1, generation: 'ws-sync-gen', revision: 0, phase: 'building', error: null, cards: [], receipts: [] };
  service.stats = {};
  service.refreshing = null;
  service.refreshAgain = false;
  service.disposed = false;
  service.prepareLimit = (fn) => fn();
  await service[Service.init]();
  if (service.refreshing) await service.refreshing;
  assert.equal(service.currentSnapshot.cards[0]?.workspaceId, 'ws-a');
  assert.equal(service.currentSnapshot.cards[0]?.workspaceTitle, 'Alpha');
  const callsAfterBoot = listCalls;

  // Root table write (pin/archive/order) must NOT trigger full snapshot rebuild.
  listeners.get('domain/changed')?.({ domain: 'workspace', table: '', operation: 'put', key: '' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(listCalls, callsAfterBoot, 'Root workspace state writes do not cause redundant full rebuilds');

  // Workspace deletion on table 'workspaces' triggers refresh and clears card workspace metadata.
  workspacesList = [];
  listeners.get('domain/changed')?.({ domain: 'workspace', table: 'workspaces', operation: 'deleted', key: 'ws-a' });
  await new Promise((r) => setTimeout(r, 15));
  if (service.refreshing) await service.refreshing;
  assert.equal(listCalls, callsAfterBoot + 1);
  assert.equal(service.currentSnapshot.cards[0]?.workspaceId, null);
  assert.equal(service.currentSnapshot.cards[0]?.workspaceTitle, null);
});
