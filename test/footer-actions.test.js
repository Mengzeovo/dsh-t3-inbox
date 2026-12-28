import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const requirePeer = createRequire(import.meta.url);

const React = requirePeer('react');
const { act } = React;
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
    if (name === 'zod') return zodMod;
    throw new Error(`Unexpected module request: ${name}`);
  });
}

// Mounts a wide Inbox inside a host sidebar shaped like dsh-client-ui-sidebar:
// footArea > footerActions > [data-slot="sidebar.footer.action"] (display:contents) + settingsArea.
async function withWideInbox(run) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1:59293/' });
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

  let root = null;
  const disposers = [];
  try {
    const plugin = loadClientPlugin(dom.window);
    const panelInfo = makeSource({ activePanelId: null });
    const workspaces = makeSource({ items: [{ workspaceId: 'ws-1', title: 'Proj', path: 'D:\\repo\\proj' }], pinnedSessionIds: [], archivedSessionIds: [] });
    const sessions = makeSource({ byId: {} });
    const slotListeners = new Map();
    const registered = [];
    const notifySlots = (name) => {
      for (const fn of [...(slotListeners.get(name) ?? [])]) fn();
    };
    const remoteSnap = {
      schemaVersion: 1, generation: 'g1', revision: 1, phase: 'ready', error: null, receipts: [], snoozeSettings: { revision: 0, presets: [] },
      capabilities: { pendingIdentity: false, durableTree: true, awaitedWork: false },
      cards: [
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
      layout: { panelInfo, selectPanel(id) { panelInfo.set({ activePanelId: id }); } },
      workspaces: { list: workspaces },
      sessions: { list: sessions },
      uiWorkspace: { openSession() {}, startSession() {} },
      cordisInspect: { register: () => () => {} },
      slots: {
        inject(_key, cb) { return ctx.effect(cb); },
        register(options, component) {
          const entry = { options, component };
          registered.push(entry);
          notifySlots(options?.name);
          return () => {
            const idx = registered.indexOf(entry);
            if (idx >= 0) registered.splice(idx, 1);
            notifySlots(options?.name);
          };
        },
        entries: (name) => registered.filter((e) => e.options?.name === name),
        entriesOfSlot: (name) => registered.filter((e) => e.options?.name === name),
        subscribe(name, fn) {
          let set = slotListeners.get(name);
          if (!set) { set = new Set(); slotListeners.set(name, set); }
          set.add(fn);
          return () => set.delete(fn);
        },
      },
    };

    const doc = dom.window.document;
    const sidebar = doc.createElement('div');
    sidebar.className = 'wtg9ga_root';
    const scrollRegion = doc.createElement('div');
    scrollRegion.className = 'wtg9ga_scrollRegion';
    const regionArea = doc.createElement('div');
    regionArea.className = 'wtg9ga_regionArea';
    const hostMount = doc.getElementById('root');
    regionArea.append(hostMount);
    scrollRegion.append(regionArea);
    const footArea = doc.createElement('div');
    footArea.className = 'wtg9ga_footArea';
    const footerActions = doc.createElement('div');
    footerActions.className = 'wtg9ga_footerActions';
    const footerOutlet = doc.createElement('div');
    footerOutlet.setAttribute('data-slot', 'sidebar.footer.action');
    footerOutlet.style.display = 'contents';
    footerActions.append(footerOutlet);
    const settingsArea = doc.createElement('div');
    settingsArea.className = 'wtg9ga_settingsArea';
    footArea.append(footerActions, settingsArea);
    sidebar.append(scrollRegion, footArea);
    doc.body.append(sidebar);

    await plugin.apply(ctx);
    const browserEntry = registered.find((e) => e.options?.name === 'sidebar.workspaces');
    assert.ok(browserEntry, 'InboxBrowser should register into sidebar.workspaces');
    const runtime = browserEntry.options.inject().inbox;
    for (let i = 0; i < 10 && !runtime.store.getSnapshot().remote; i++) {
      await new Promise((r) => setImmediate(r));
    }

    root = ReactDOMClient.createRoot(hostMount);
    await act(async () => {
      root.render(React.createElement(browserEntry.component, {
        wide: true,
        expandSidebar() {},
        inbox: runtime,
        useWorkspaces: (sel) => sel(workspaces.getSnapshot()),
        usePanelInfo: (sel) => {
          const snap = React.useSyncExternalStore(panelInfo.subscribe, panelInfo.getSnapshot);
          return sel ? sel(snap) : snap;
        },
        useSessions: (sel) => sel(sessions.getSnapshot()),
        t: (k) => k,
      }));
    });

    await run({ dom, doc, ctx, runtime, panelInfo, container: hostMount, footArea, settingsArea, footerOutlet, html: doc.documentElement });
  } finally {
    if (root) await act(async () => { root.unmount(); });
    for (const d of disposers.reverse()) d();
    dom.window.close();
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.Node = prev.Node;
    globalThis.localStorage = prev.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  }
}

const inlinePanelIds = (container) => [...container.querySelectorAll('.t3i-foot-panel')].map((btn) => btn.getAttribute('data-panel-id'));
const moreButton = (container) => container.querySelector('.t3i-foot-panels-more');
const moreMenu = (container) => container.querySelector('.t3i-foot-panels-menu');

test('Plugin market (dsh-market) only opens from the More menu and leaves its footer seat empty', async () => {
  await withWideInbox(async ({ ctx, panelInfo, container }) => {
    const panel = (id, order, label) => ctx.slots.register({ name: 'sidebar.panellist', id, order, label }, () => null);
    let disposeMarket;
    await act(async () => {
      panel('plugins', 0, '插件');
      disposeMarket = panel('dsh-market', 1, '插件市场');
      panel('schedules', 10, '定时任务');
      panel('dsh-context', 20, '上下文洞察');
    });

    // The market's seat is not refilled: only Plugins stays inline, everything else is behind More.
    assert.deepEqual(inlinePanelIds(container), ['plugins']);
    assert.ok(moreButton(container), 'More button must exist');
    await act(async () => { moreButton(container).click(); });
    const items = [...moreMenu(container).querySelectorAll('[role="menuitem"]')];
    assert.deepEqual(items.map((el) => el.getAttribute('data-panel-id')), ['dsh-market', 'schedules', 'dsh-context']);
    assert.equal(items[0].textContent, '插件市场');

    await act(async () => { items[0].click(); });
    assert.equal(panelInfo.getSnapshot().activePanelId, 'dsh-market');
    assert.equal(moreMenu(container), null);
    assert.equal(moreButton(container).getAttribute('data-active'), 'true');

    // Without the market, the usual three-seat footer applies again.
    await act(async () => { disposeMarket(); });
    assert.deepEqual(inlinePanelIds(container), ['plugins', 'schedules', 'dsh-context']);
    assert.equal(moreButton(container), null);
  });
});

test('Host footer actions (Mobile Access) open from the More menu instead of a separate footer row', async () => {
  await withWideInbox(async ({ dom, doc, ctx, runtime, container, footArea, settingsArea, footerOutlet, html }) => {
    // What dsh-mobile's renderMobileFooterAction puts into the host outlet.
    const hostButton = doc.createElement('button');
    hostButton.type = 'button';
    hostButton.className = 'dsh-mobile-control__trigger';
    hostButton.setAttribute('aria-label', '移动访问');
    hostButton.title = '移动访问';
    hostButton.innerHTML = '<svg class="dsh-mobile-control__trigger-icon" width="18" height="18" viewBox="0 0 16 16"><rect x="2.5" y="1.5" width="11" height="13" rx="2.5"></rect><path d="M6.5 12.5h3"></path></svg><span class="dsh-mobile-control__trigger-label">移动访问</span>';
    let hostClicks = 0;
    hostButton.addEventListener('click', () => { hostClicks += 1; });

    // 1. Nothing registered: native footArea hidden and no More button.
    assert.equal(html.getAttribute('data-t3-inbox'), 'wide');
    assert.equal(dom.window.getComputedStyle(footArea).display, 'none');
    assert.equal(moreButton(container), null);

    // 2. dsh-mobile registers its footer action: still no native footer row, but a More button appears.
    let disposeMobile;
    await act(async () => {
      footerOutlet.append(hostButton);
      disposeMobile = ctx.slots.register({ name: 'sidebar.footer.action', id: 'dsh-mobile', order: 40 }, () => null);
    });
    assert.equal(dom.window.getComputedStyle(footArea).display, 'none', 'Mobile Access must not take its own footer row');
    assert.equal(dom.window.getComputedStyle(settingsArea).display, 'none');
    assert.ok(moreButton(container), 'More button must appear for footer actions');

    // 3. The More menu lists the host action with its own label and icon.
    await act(async () => { moreButton(container).click(); });
    const items = [...moreMenu(container).querySelectorAll('[role="menuitem"]')];
    assert.equal(items.length, 1);
    assert.equal(items[0].textContent, '移动访问');
    assert.equal(items[0].querySelectorAll('svg rect').length, 1);
    assert.equal(doc.activeElement, items[0]);

    // 4. Choosing it presses the host button, closes the menu, and leaves focus on More.
    await act(async () => { items[0].click(); });
    assert.equal(hostClicks, 1);
    assert.equal(moreMenu(container), null);
    assert.equal(doc.activeElement, moreButton(container));

    // 5. Unregistering the footer action removes the More button again.
    await act(async () => {
      hostButton.remove();
      disposeMobile();
    });
    assert.equal(moreButton(container), null);

    // 6. Collapsing the sidebar hands the shell back to DSH.
    await act(async () => { runtime.noteWide(false); });
    assert.equal(html.getAttribute('data-t3-inbox'), null);
  });
});
