// The per-tab session multiplexer: many CDP clients, one chrome.debugger attachment per tab.
// Contract and tables: docs/design.md, "Extension bridge". `chrome` is injected so tests can fake it.
import { INDICATOR } from './indicator.js';
import debuggerMachine from './debugger.machine.json' with { type: 'json' };
import tabMachine from './tab.machine.json' with { type: 'json' };

const nextDebugger = (current, event) => debuggerMachine.states[current]?.on?.[event]?.target ?? current;
const nextTab = (current, event) => tabMachine.states[current]?.on?.[event]?.target ?? current;
const GROUP = { title: 'KiteTab', color: 'blue' };
const EPHEMERAL = /^mcp-[0-9a-f]{16,32}$/;
const RESTRICTED = /^(chrome|chrome-extension|chrome-untrusted|devtools|edge):/i;
const REFCOUNTED = new Set(['Runtime', 'Page', 'Debugger', 'CSS', 'Log', 'Network', 'DOM', 'Emulation', 'Fetch']);
const CLOSES = /^(Browser\.close|Browser\.crash\w*|Target\.disposeBrowserContext)$/;
const SWALLOW = /^(Page\.bringToFront|Target\.activateTarget|Browser\.setDownloadBehavior)$/;
const REFUSE = /^(Browser\.setWindowBounds|Browser\.setContentsSize|Target\.createBrowserContext|Target\.sendMessageToTarget|Target\.exposeDevToolsProtocol|Target\.attachToBrowserTarget|Page\.crash)$/;
// These reach every site and name none.
const EVERY_SITE = new Set(['Network.enableDeviceBoundSessions', 'Storage.getTrustTokens']);
// Site data commands, and where each names its site (a URL, an origin or a storage key).
const SITE_OF = {
  'Network.deleteDeviceBoundSession': (p) => p.key?.site,
  'Storage.clearDataForOrigin': (p) => p.origin,
  'Storage.clearDataForStorageKey': (p) => p.storageKey,
  'Storage.getUsageAndQuota': (p) => p.origin,
  'Storage.trackCacheStorageForOrigin': (p) => p.origin,
  'Storage.trackCacheStorageForStorageKey': (p) => p.storageKey,
  'Storage.trackIndexedDBForOrigin': (p) => p.origin,
  'Storage.trackIndexedDBForStorageKey': (p) => p.storageKey,
  'Storage.setStorageBucketTracking': (p) => p.storageKey,
  'Storage.deleteStorageBucket': (p) => p.bucket?.storageKey,
  'Storage.clearTrustTokens': (p) => p.issuerOrigin,
};
const KEEPALIVE = { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 30 };
// AI tabs load nothing of other extensions: their frame in a page makes Chrome detach us (docs/design.md).
const BLOCK_URL = 'chrome-extension://*';
const BLOCK_PATTERN = { urlPattern: 'chrome-extension://*:*/*', block: true };
// A page whose script never yields answers no command sent to it: wait this long, then go on without the answer.
const PATIENCE = 2000;
const soon = (answer, ms = PATIENCE) => Promise.race([answer, new Promise((r) => setTimeout(r, ms))]);
const SILENT = 'This page is not responding, so the AI cannot see it.';
// While a navigation from about:blank has not committed, the address is in pendingUrl.
const urlOf = (tab) => (tab?.url && tab.url !== 'about:blank' ? tab.url : tab?.pendingUrl || tab?.url || '');

const IP = /^(\d+\.){3}\d+$|^\[/;
const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ''; } };
// Chrome's domain match: a leading dot means nothing, and only names have subdomains.
const onDomain = (host, domain) => {
  const d = String(domain).toLowerCase().replace(/^\./, '');
  return host === d || (!IP.test(host) && host.endsWith(`.${d}`));
};

class CdpError extends Error {
  constructor(message, code = -32000) { super(message); this.code = code; }
}
const notFound = (method) => new CdpError(`'${method}' wasn't found`, -32601);

// CDP's target filter: the first matching entry decides. Without one, pages only.
const allows = (filter, type) => {
  if (!filter) return type === 'page';
  const entry = filter.find((e) => !e.type || e.type === type);
  return Boolean(entry) && !entry.exclude;
};
// A page session's auto-attach without a filter takes every child.
const takesChild = (filter, type) => (filter ? allows(filter, type) : type !== 'browser' && type !== 'tab');

export function createBridge({ chrome, send, guard, userAgent = '', regroupDelay = 400, allowed = () => true, blocked = () => {} }) {
  const clients = new Map();   // id -> { id, scope, disc, discFilter, auto, sessions, known, autoKnown }
  const meta = new Map();      // tabId -> { origin, scope, using:Set, released:Set, grouped }
  const tabs = new Map();      // tabId -> debugger state
  const ids = new Map();       // tabId -> targetId
  const reasons = new Map();   // tabId -> why it was left out of a listing; cleared when it answers
  const lastSite = new Map();  // tabId -> last http(s) URL seen; memory only (no browsing history is stored)
  const aiGroups = new Set();
  const generation = new Map();
  const timers = new Map();
  const active = new Map();    // windowId -> [previous, current]
  let nextSession = 0;
  let grouping = Promise.resolve();

  // ---- persisted ownership ----
  const save = () => chrome.storage.session.set({
    meta: [...meta].map(([id, m]) => [id, { ...m, using: [...m.using], released: [...m.released] }]),
    groups: [...aiGroups],
  });
  const tabState = (tabId) => meta.get(tabId)?.origin ?? tabMachine.initial;
  const newMeta = (origin, scope) => ({ origin, scope, using: new Set(), released: new Set(), grouped: false });

  async function load() {
    // A worker that restarted still holds its old attachments, and Chrome refuses a second one.
    for (const t of await chrome.debugger.getTargets()) {
      if (t.attached && t.tabId !== undefined) await chrome.debugger.detach({ tabId: t.tabId }).catch(() => {}); // not ours: leave it
    }
    const stored = await chrome.storage.session.get(['meta', 'groups']);
    for (const [id, m] of stored.meta ?? []) meta.set(id, { ...m, using: new Set(m.using), released: new Set(m.released) });
    for (const id of stored.groups ?? []) aiGroups.add(id);
    for (const id of [...meta.keys()]) if (!(await getTab(id))) meta.delete(id);
    for (const tab of await chrome.tabs.query({})) {
      if (tab.active) active.set(tab.windowId, [undefined, tab.id]);
      if (meta.has(tab.id)) continue;
      // In our group without a record: dragged in while the worker slept.
      if (await isAiGroup(tab.groupId)) meta.set(tab.id, { ...newMeta(nextTab(tabState(tab.id), 'SHARE')), grouped: true });
      else await dissolve(tab.groupId);
    }
    await save();
  }
  const getTab = (tabId) => chrome.tabs.get(tabId).catch(() => null);

  // ---- tab groups ----
  const titled = async (groupId) => groupId !== undefined && groupId !== -1
    && (await chrome.tabGroups.get(groupId).catch(() => null))?.title === GROUP.title;
  const members = async (groupId) => (await chrome.tabs.query({})).filter((t) => t.groupId === groupId).map((t) => t.id);
  // Ours: a saved id, or a "KiteTab" group holding a recorded tab (a moved group can lose its saved id).
  // The title alone never makes it ours: after a restart it would hand a leftover page to every scope.
  async function isAiGroup(groupId) {
    if (groupId === undefined || groupId === -1) return false;
    if (aiGroups.has(groupId)) return true;
    if (!(await titled(groupId)) || !(await members(groupId)).some((id) => meta.has(id))) return false;
    aiGroups.add(groupId);
    return true;
  }
  // A "KiteTab" group that is not ours: its tabs stay open and are the person's alone.
  async function dissolve(groupId) {
    if (!(await titled(groupId)) || (await isAiGroup(groupId))) return;
    const ids = await members(groupId);
    if (ids.length) await chrome.tabs.ungroup(ids).catch(() => {}); // without a record it is invisible anyway
  }
  // One group per window; the tab never changes window.
  function addToGroup(tabId) {
    return (grouping = grouping.then(async () => {
      const tab = await getTab(tabId);
      const m = meta.get(tabId);
      if (!tab || !m) return;
      try {
        let mine;
        for (const g of await chrome.tabGroups.query({ windowId: tab.windowId })) {
          if (await isAiGroup(g.id)) { mine = g; break; }
        }
        if (!mine || tab.groupId !== mine.id) {
          const groupId = await chrome.tabs.group(mine ? { tabIds: [tabId], groupId: mine.id } : { tabIds: [tabId], createProperties: { windowId: tab.windowId } });
          aiGroups.add(groupId);
          if (!mine) await chrome.tabGroups.update(groupId, GROUP);
        } else aiGroups.add(mine.id);
        m.grouped = true;
      } catch { /* popup and app windows take no tab groups */ }
      await save();
    }).catch((e) => console.error(e)));
  }

  // ---- targets ----
  async function targetId(tabId) {
    if (!ids.has(tabId)) {
      for (const t of await chrome.debugger.getTargets()) if (t.type === 'page' && t.tabId !== undefined) ids.set(t.tabId, t.id);
    }
    return ids.get(tabId);
  }
  async function tabOf(target) {
    const raw = String(target ?? '');
    for (const [tabId, id] of ids) if (raw === id || raw === `T${id}`) return tabId;
    for (const tabId of meta.keys()) { const id = await targetId(tabId); if (raw === id || raw === `T${id}`) return tabId; }
    return undefined;
  }
  const visible = (c, tabId) => {
    const m = meta.get(tabId);
    if (!m) return false;
    return m.origin === 'ai' ? m.scope === c.scope : !m.released.has(c.scope);
  };
  async function info(tabId, type = 'page') {
    const id = await targetId(tabId);
    const tab = await getTab(tabId);
    if (!id || !tab) return null;
    return {
      targetId: type === 'tab' ? `T${id}` : id, type, title: tab.title ?? '', url: urlOf(tab) || 'about:blank',
      attached: true, canAccessOpener: false, browserContextId: 'CTX',
    };
  }

  const emit = (c, method, params, sessionId) => {
    if (clients.has(c.id)) send({ t: 'cdp', c: c.id, m: { method, params, ...(sessionId ? { sessionId } : {}) } });
  };

  // ---- the one debugger attachment per tab ----
  const state = (tabId) => {
    if (!tabs.has(tabId)) {
      tabs.set(tabId, { state: debuggerMachine.initial, attaching: null, detaching: null, asking: null, contexts: new Map(), children: [], runtime: new Set(), caster: null, hidden: 0, world: null });
    }
    return tabs.get(tabId);
  };
  const command = async (tabId, method, params, child) => {
    try {
      return await chrome.debugger.sendCommand(child ? { tabId, sessionId: child } : { tabId }, method, params) ?? {};
    } catch (e) {
      let parsed;
      try { parsed = JSON.parse(e.message); } catch { /* plain text */ }
      throw new CdpError(parsed?.message ?? e.message, parsed?.code);
    }
  };
  const quiet = (tabId, method, params, child) => command(tabId, method, params, child).catch(() => {});

  const isAi = (tabId) => tabState(tabId) === 'ai';
  // Sent back to back, so that no request of the page runs between them.
  const block = (tabId, child) => Promise.all([
    // Zero buffers: nobody reads bodies until a client enables Network itself.
    quiet(tabId, 'Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, child),
    quiet(tabId, 'Network.setBlockedURLs', { urls: [BLOCK_URL] }, child),
  ]);
  // Children start paused so that the block is in place before their first request.
  const holdChildren = (tabId, child) => quiet(tabId, 'Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: true }, child);

  function attach(tabId) {
    if (!meta.has(tabId)) return Promise.reject(new CdpError('tab is gone'));
    const t = state(tabId);
    if (t.detaching) return t.detaching.then(() => attach(tabId));
    if (t.state === 'attached') return Promise.resolve(t);
    if (t.state === 'attaching' && t.attaching) return t.attaching;
    t.state = nextDebugger(t.state, 'ATTACH');
    const fail = (e) => {
      t.state = nextDebugger(t.state, 'ATTACH_FAILED');
      if (tabs.get(tabId) === t && !t.detaching) tabs.delete(tabId);
      throw e;
    };
    return (t.attaching = (async () => {
      const tab = await getTab(tabId);
      if (!tab || !meta.has(tabId)) fail(new CdpError('tab is gone'));
      const url = urlOf(tab);
      if (RESTRICTED.test(url)) fail(new CdpError(`Chrome does not let an extension drive ${url.split(':')[0]}: pages`));
      try {
        await chrome.debugger.attach({ tabId }, '1.3');
      } catch (e) {
        const frame = /chrome-extension:/.test(e.message) ? ' (another extension put a frame in the page: open the address in a new tab)' : '';
        fail(new CdpError(`cannot attach to the tab: ${e.message}${frame}`));
      }
      t.state = nextDebugger(t.state, 'ATTACH_OK');
      // Never on a tab the person shared: the block and the guard change how their page works.
      const source = isAi(tabId) ? await guard : null;
      // Sent back to back: they land in this order whenever the page gets to them.
      const setup = [ask(tabId, t), quiet(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true })];
      if (source !== null) {
        setup.push(block(tabId), holdChildren(tabId),
          quiet(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true }),
          quiet(tabId, 'Runtime.evaluate', { expression: source }));
      }
      // A screencast consumer keeps a background tab producing frames (rAF stalls without one).
      setup.push(quiet(tabId, 'Page.startScreencast', KEEPALIVE));
      await soon(Promise.all(setup));
      indicate(tabId);
      return t;
    })().finally(() => { t.attaching = null; }));
  }

  // ---- does the tab answer? ----
  // At most one question outstanding per tab: a stuck page must not collect one per listing.
  function ask(tabId, t) {
    return (t.asking ??= command(tabId, 'Page.enable').then(() => {
      t.asking = null;
      // It was left out and answers now: tell whoever has not heard of it.
      if (reasons.delete(tabId) && tabs.get(tabId) === t) announce(tabId).catch((e) => console.error(e));
      return true;
    }, () => { t.asking = null; return false; }));
  }
  async function reach(tabId) {
    const fresh = tabs.get(tabId)?.state !== 'attached';
    let answer;
    try {
      const t = await attach(tabId);
      // A fresh attach has just asked, with its setup's Page.enable.
      if (fresh ? !t.asking : await soon(ask(tabId, t))) {
        reasons.delete(tabId);
        return { ok: true };
      }
      answer = { why: SILENT };
    } catch (e) { answer = { why: e.message, refused: true }; }
    if (meta.has(tabId)) reasons.set(tabId, answer.why);
    return answer;
  }
  // A tab that is only slow stays with a client that was told about it; a refused one never does.
  const shows = (c, tabId, answer) => Boolean(answer.ok || (!answer.refused && c.told.has(tabId)));
  async function listed(c) {
    const asked = [...meta.keys()].filter((tabId) => visible(c, tabId));
    // Asking counts as using it, so that a scope close releases a left-out tab too.
    for (const tabId of asked) meta.get(tabId).using.add(c.scope);
    save();
    const answers = await Promise.all(asked.map(reach));
    return asked.filter((tabId, at) => shows(c, tabId, answers[at]) && visible(c, tabId));
  }

  // Forget the tab's sessions, telling their clients.
  function dropSessions(tabId) {
    for (const c of clients.values()) {
      const gone = [...c.sessions].filter(([, s]) => s.tabId === tabId).reverse();
      for (const [sid, s] of gone) {
        c.sessions.delete(sid);
        emit(c, 'Target.detachedFromTarget', { sessionId: sid, targetId: s.type === 'tab' ? `T${ids.get(tabId)}` : ids.get(tabId) }, s.parent);
      }
    }
  }
  function detach(tabId) {
    const t = tabs.get(tabId);
    if (!t) return Promise.resolve();
    return (t.detaching ??= (async () => {
      await t.attaching?.catch(() => {}); // an attach in flight would otherwise outlive this
      clearInterval(t.beat);
      if (t.state === 'attached') {
        t.state = nextDebugger(t.state, 'DETACH');
        if (t.world) await soon(world(tabId, 'globalThis.kt?.remove()'), 1000);
        await chrome.debugger.detach({ tabId }).catch(() => {});
        t.state = nextDebugger(t.state, 'DETACH_DONE');
      }
      if (tabs.get(tabId) === t) tabs.delete(tabId);
    })());
  }

  // ---- indicator ----
  async function indicate(tabId) {
    const t = tabs.get(tabId);
    if (t?.state !== 'attached') return;
    try {
      const { frameTree } = await command(tabId, 'Page.getFrameTree');
      const { executionContextId } = await command(tabId, 'Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'kitetab' });
      t.world = executionContextId;
      await command(tabId, 'Runtime.evaluate', { expression: INDICATOR, contextId: t.world });
      clearInterval(t.beat);
      if (tabs.get(tabId) === t && !t.detaching) t.beat = setInterval(() => world(tabId, 'globalThis.kt?.beat()'), 2000);
    } catch { /* a page that takes no script simply shows none */ }
  }
  const world = (tabId, expression) => {
    const contextId = tabs.get(tabId)?.world;
    return contextId ? quiet(tabId, 'Runtime.evaluate', { expression, contextId }) : Promise.resolve();
  };
  // Never lets a failed or stuck hide block the capture.
  async function capture(tabId, params, child) {
    const t = state(tabId);
    if (t.hidden++ === 0) t.hiding = Promise.race([world(tabId, 'kt.show(false)'), new Promise((r) => setTimeout(r, 1000))]);
    try {
      await t.hiding;
      return await command(tabId, 'Page.captureScreenshot', params, child);
    } finally {
      if (--t.hidden === 0) world(tabId, 'kt.show(true)');
    }
  }

  // ---- announcing tabs to clients ----
  function newSession(c, s) {
    const sid = `S${++nextSession}`;
    c.sessions.set(sid, { enabled: new Set(), auto: false, seen: new Set(), ...s });
    return sid;
  }
  async function attachPage(c, tabId, parent) {
    await attach(tabId);
    const m = meta.get(tabId);
    if (!m || !clients.has(c.id)) throw new CdpError('tab is gone');
    m.using.add(c.scope);
    save();
    const sid = newSession(c, { type: 'page', tabId, child: '', parent });
    c.told.add(tabId);
    emit(c, 'Target.attachedToTarget', { sessionId: sid, targetInfo: await info(tabId), waitingForDebugger: false }, parent);
    return sid;
  }
  async function discover(c, tabId) {
    if (!c.disc || c.known.has(tabId) || !visible(c, tabId)) return;
    c.known.add(tabId);
    c.told.add(tabId);
    for (const type of ['tab', 'page']) {
      if (!allows(c.discFilter, type)) continue;
      const targetInfo = await info(tabId, type);
      if (targetInfo) emit(c, 'Target.targetCreated', { targetInfo });
    }
  }
  async function autoAttach(c, tabId) {
    if (!c.auto || c.autoKnown.has(tabId) || !visible(c, tabId)) return;
    c.autoKnown.add(tabId);
    try {
      // Puppeteer asks for "tab" targets and attaches the page from inside the tab session.
      if (c.auto.filter && allows(c.auto.filter, 'tab')) {
        const targetInfo = await info(tabId, 'tab');
        if (!targetInfo) return;
        const sid = newSession(c, { type: 'tab', tabId });
        c.told.add(tabId);
        emit(c, 'Target.attachedToTarget', { sessionId: sid, targetInfo, waitingForDebugger: false });
      } else if (allows(c.auto.filter, 'page')) await attachPage(c, tabId);
    } catch { c.autoKnown.delete(tabId); }
  }
  // A tab shared, opened or back again: told to each client that asked, once it answers.
  async function announce(tabId) {
    const asking = () => [...clients.values()].filter((c) => (c.disc || c.auto) && visible(c, tabId));
    if (!asking().length) return;
    for (const c of asking()) meta.get(tabId).using.add(c.scope);
    save();
    const answer = await reach(tabId);
    for (const c of asking()) {
      if (!shows(c, tabId, answer)) continue;
      await discover(c, tabId);
      await autoAttach(c, tabId);
    }
  }
  function retractFrom(c, tabId) {
    for (const [sid, s] of [...c.sessions].reverse()) {
      if (s.tabId !== tabId) continue;
      c.sessions.delete(sid);
      emit(c, 'Target.detachedFromTarget', { sessionId: sid, targetId: s.type === 'tab' ? `T${ids.get(tabId)}` : ids.get(tabId) }, s.parent);
    }
    c.autoKnown.delete(tabId);
    c.told.delete(tabId);
    if (!c.known.delete(tabId) || !ids.has(tabId)) return;
    for (const type of ['page', 'tab']) {
      if (allows(c.discFilter, type)) emit(c, 'Target.targetDestroyed', { targetId: type === 'tab' ? `T${ids.get(tabId)}` : ids.get(tabId) });
    }
  }
  async function forget(tabId, event = 'UNSHARE') {
    for (const c of clients.values()) retractFrom(c, tabId);
    // The record is dropped, never edited: onReplaced keeps a reference to it.
    if (nextTab(tabState(tabId), event) === tabMachine.initial) meta.delete(tabId);
    reasons.delete(tabId);
    lastSite.delete(tabId);
    await detach(tabId);
    await save();
  }

  // ---- ownership changes ----
  async function share(tabId) {
    const tab = await getTab(tabId);
    if (!allowed()) {
      blocked();
      throw new CdpError('open the KiteTab popup and agree first');
    }
    if (!tab) throw new CdpError('tab is gone');
    if (RESTRICTED.test(tab.url || tab.pendingUrl || '')) throw new CdpError('Chrome does not let an extension drive this page');
    const m = meta.get(tabId);
    if (m) { m.origin = nextTab(m.origin, 'SHARE'); m.released.clear(); }
    else meta.set(tabId, newMeta(nextTab(tabState(tabId), 'SHARE')));
    await addToGroup(tabId);
    await announce(tabId);
  }
  async function unshare(tabId, event = 'UNSHARE') {
    if (!meta.has(tabId)) return;
    const { grouped } = meta.get(tabId);
    await forget(tabId, event);
    const tab = await getTab(tabId);
    if (grouped && tab && (aiGroups.has(tab.groupId) || (await titled(tab.groupId)))) await chrome.tabs.ungroup([tabId]).catch(() => {});
  }
  // A scope is done with a tab it did not create: the tab stays open.
  async function release(tabId, scope) {
    const m = meta.get(tabId);
    if (!m || !m.using.delete(scope)) return;
    m.released.add(scope);
    for (const c of clients.values()) if (c.scope === scope) retractFrom(c, tabId);
    if (!m.using.size) await unshare(tabId, 'RELEASE_LAST');
    else await save();
  }
  async function closeOwned(tabId) {
    await forget(tabId, 'CLOSE_OWNED');
    await chrome.tabs.remove(tabId).catch(() => {});
  }
  // Only tabs the AI made are closed; shared ones are only released.
  async function closeScope(scope) {
    generation.set(scope, (generation.get(scope) ?? 0) + 1);
    for (const [tabId, m] of [...meta]) {
      if (m.origin !== 'ai') await release(tabId, scope);
      else if (m.scope === scope) await closeOwned(tabId);
    }
  }

  // ---- browser-level commands ----
  async function createTarget(c, params) {
    const url = params.url || 'about:blank';
    if (RESTRICTED.test(url)) throw new CdpError('Chrome does not let an extension drive this page');
    const born = generation.get(c.scope);
    // With an address: the tab opens blank, gets the block, and only then goes there.
    // Except data:, where Chrome lets only chrome.tabs.create take a tab.
    const direct = /^data:/i.test(url);
    const tab = await chrome.tabs.create({ url: direct ? url : 'about:blank', active: false });
    if (generation.get(c.scope) !== born) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      throw new CdpError('the scope was closed');
    }
    // A client that left meanwhile (or a withdrawn consent) gets no tab: it stays open, unowned.
    const still = async () => {
      if (clients.get(c.id) === c) return;
      await unshare(tab.id);
      throw new CdpError('disconnected');
    };
    await still();
    meta.set(tab.id, newMeta(nextTab(tabState(tab.id), 'CREATE_AI'), c.scope));
    if (url !== 'about:blank') {
      try {
        await attach(tab.id);
        // Not awaited: it answers only when the server does.
        if (!direct) command(tab.id, 'Page.navigate', { url }).catch(() => {});
      } catch {
        if (!direct) await chrome.tabs.update(tab.id, { url }).catch(() => {});
      }
    }
    await addToGroup(tab.id);
    await still();
    const id = await targetId(tab.id);
    await still();
    await announce(tab.id);
    await still();
    c.told.add(tab.id);
    return { targetId: id };
  }
  async function windowFor(tabId) {
    const tab = await getTab(tabId);
    if (!tab) throw new CdpError('No target with given id found');
    return chrome.windows.get(tab.windowId);
  }
  const boundsOf = ({ left, top, width, height, state: windowState }) => ({ left, top, width, height, windowState });
  async function owned(c, target) {
    const tabId = await tabOf(target);
    if (tabId === undefined || !visible(c, tabId)) throw new CdpError('not an AI-owned tab (KiteTab)');
    return tabId;
  }

  async function root(c, sid, s, method, params) {
    switch (method) {
      case 'Browser.getVersion':
        return { protocolVersion: '1.3', product: userAgent.match(/Chrome\/[\d.]+/)?.[0] ?? 'Chrome', revision: '', userAgent, jsVersion: '' };
      case 'Browser.getWindowForTarget': {
        const win = await windowFor(params.targetId ? await owned(c, params.targetId) : s?.tabId);
        return { windowId: win.id, bounds: boundsOf(win) };
      }
      case 'Browser.getWindowBounds':
        return { bounds: boundsOf(await chrome.windows.get(params.windowId)) };
      case 'Target.getBrowserContexts':
        return { browserContextIds: [], defaultBrowserContextId: 'CTX' };
      case 'Target.setDiscoverTargets':
        c.disc = Boolean(params.discover);
        c.discFilter = params.filter;
        if (!c.disc) c.known.clear();
        else for (const tabId of await listed(c)) await discover(c, tabId);
        return {};
      case 'Target.setAutoAttach': {
        if (s?.type === 'tab') {
          if (!params.autoAttach || s.auto) return {};
          s.auto = true;
          await attachPage(c, s.tabId, sid);
          return {};
        }
        c.auto = params.autoAttach ? params : null;
        if (!c.auto) c.autoKnown.clear();
        else for (const tabId of await listed(c)) await autoAttach(c, tabId);
        return {};
      }
      case 'Target.getTargets': {
        const targetInfos = [];
        for (const tabId of await listed(c)) {
          c.told.add(tabId);
          targetInfos.push(await info(tabId));
        }
        return { targetInfos: targetInfos.filter(Boolean) };
      }
      case 'Target.getTargetInfo': {
        if (!params.targetId && !s) return { targetInfo: { targetId: 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false } };
        const tabId = params.targetId ? await owned(c, params.targetId) : s.tabId;
        return { targetInfo: await info(tabId, String(params.targetId ?? '').startsWith('T') || (!params.targetId && s.type === 'tab') ? 'tab' : 'page') };
      }
      case 'Target.createTarget':
        return createTarget(c, params);
      case 'Target.attachToTarget': {
        const tabId = await owned(c, params.targetId);
        if (String(params.targetId).startsWith('T')) {
          c.told.add(tabId);
          return { sessionId: newSession(c, { type: 'tab', tabId }) };
        }
        return { sessionId: await attachPage(c, tabId, sid) };
      }
      case 'Target.detachFromTarget': {
        const gone = c.sessions.get(params.sessionId);
        if (!gone) throw new CdpError('unknown session (KiteTab)');
        dropSession(c, params.sessionId);
        emit(c, 'Target.detachedFromTarget', { sessionId: params.sessionId, targetId: ids.get(gone.tabId) }, gone.parent);
        return {};
      }
      case 'Target.closeTarget': {
        const tabId = await owned(c, params.targetId);
        if (meta.get(tabId).origin === 'ai') await closeOwned(tabId);
        else { meta.get(tabId).using.add(c.scope); await release(tabId, c.scope); }
        return { success: true };
      }
      default:
        throw notFound(method);
    }
  }

  // ---- cookies and site data: only the sites of the tabs this client sees ----
  // `parked`: also count a tab on about:blank with the site it just showed (never for cookies).
  async function scopeOf(c, parked = false) {
    const urls = [];
    for (const tabId of meta.keys()) {
      if (!visible(c, tabId)) continue;
      const tab = await getTab(tabId);
      let url = urlOf(tab);
      // Lighthouse parks the tab on about:blank while it measures and clears that site's storage.
      if (parked && url === 'about:blank') url = lastSite.get(tabId) ?? url;
      if (/^https?:/i.test(url)) {
        urls.push(url);
        lastSite.set(tabId, url);
      }
    }
    return { urls, hosts: new Set(urls.map(hostOf)) };
  }
  const outside = (host) => new CdpError(`cookies of ${host || 'that site'} are not available: open or share a tab on that site first (KiteTab)`);
  const scopedCookies = async (tabId, urls) => (urls.length ? (await command(tabId, 'Network.getCookies', { urls })).cookies ?? [] : []);
  function writable(hosts, { url, domain }) {
    if (url === undefined && domain === undefined) throw outside('a cookie with neither url nor domain');
    if (url !== undefined && !hosts.has(hostOf(url))) throw outside(hostOf(url) || url);
    if (domain !== undefined && ![...hosts].some((host) => onDomain(host, domain))) throw outside(domain);
  }
  // The result to answer with, or { params } to forward; undefined: not a cookie command.
  async function cookies(c, tabId, method, params) {
    if (EVERY_SITE.has(method)) throw new CdpError(`${method} reaches every site and is blocked (KiteTab)`);
    if (/^(Network\.getAllCookies|Storage\.getCookies)$/.test(method)) {
      return { result: { cookies: await scopedCookies(tabId, (await scopeOf(c)).urls) } };
    }
    if (/^(Network\.clearBrowserCookies|Storage\.clearCookies)$/.test(method)) {
      for (const { name, domain, path, partitionKey } of await scopedCookies(tabId, (await scopeOf(c)).urls)) {
        await command(tabId, 'Network.deleteCookies', { name, domain, path, ...(partitionKey ? { partitionKey } : {}) });
      }
      return { result: {} };
    }
    if (method === 'Network.getCookies' && params.urls !== undefined) {
      const { hosts } = await scopeOf(c);
      for (const url of params.urls) if (!hosts.has(hostOf(url))) throw outside(hostOf(url) || url);
    } else if (Object.hasOwn(SITE_OF, method)) {
      const origin = String(SITE_OF[method](params) ?? '').split('^')[0];
      // Lighthouse also asks a site's storage size (byte counts only) while the tab is parked.
      const { hosts } = await scopeOf(c, /^Storage\.(clearDataFor|getUsageAndQuota$)/.test(method));
      if (!hosts.has(hostOf(origin))) throw outside(hostOf(origin) || origin);
    } else if (/^(Network\.setCookies?|Network\.deleteCookies|Storage\.setCookies)$/.test(method)) {
      const { hosts } = await scopeOf(c);
      for (const cookie of method.endsWith('setCookies') ? params.cookies ?? [] : [params]) writable(hosts, cookie);
    } else if (method === 'Network.loadNetworkResource') {
      if (!(await scopeOf(c)).hosts.has(hostOf(params.url))) return { params: { ...params, options: { ...params.options, includeCredentials: false } } };
    }
    return undefined;
  }

  // ---- page sessions ----
  const sameTarget = (tabId, child) => [...clients.values()].flatMap((c) => [...c.sessions.values()]).filter((s) => s.type !== 'tab' && s.tabId === tabId && s.child === child);

  function childAttached(c, sid, s, params) {
    if (!s.auto || s.seen.has(params.sessionId) || !takesChild(s.filter, params.targetInfo?.type)) return;
    s.seen.add(params.sessionId);
    const child = newSession(c, { type: 'child', tabId: s.tabId, child: params.sessionId, parent: sid });
    emit(c, 'Target.attachedToTarget', { ...params, sessionId: child, waitingForDebugger: false }, sid);
  }

  async function page(c, sid, s, method, params) {
    const { tabId, child } = s;
    const t = tabs.get(tabId);
    if (t?.state !== 'attached') throw new CdpError('the tab is not attached (KiteTab)');
    const [domain, verb] = method.split('.');
    const forward = () => command(tabId, method, params, child);

    if (domain === 'Network' || domain === 'Storage') {
      const scoped = await cookies(c, tabId, method, params);
      if (scoped?.result) return scoped.result;
      if (scoped) params = scoped.params;
    }
    if (method === 'Target.setAutoAttach') {
      s.auto = Boolean(params.autoAttach);
      s.filter = params.filter;
      // On AI tabs our own auto-attach stays as it is; a client only chooses what it is told about.
      if (isAi(tabId)) {
        if (!s.auto) endChildren(c, sid, s);
      } else if (s.auto || !sameTarget(tabId, child).some((o) => o.auto)) await command(tabId, method, { ...params, waitForDebuggerOnStart: false }, child);
      for (const k of t.children) if (k.parent === child) childAttached(c, sid, s, k.params);
      return {};
    }
    if (method === 'Page.close') {
      if (meta.get(tabId)?.origin === 'ai') setTimeout(() => closeOwned(tabId), 0);
      else { meta.get(tabId)?.using.add(c.scope); setTimeout(() => release(tabId, c.scope), 0); }
      return {};
    }
    if (method === 'Page.startScreencast' && !child) {
      await quiet(tabId, 'Page.stopScreencast');
      t.caster = sid;
      return forward();
    }
    if (method === 'Page.stopScreencast' && !child) {
      if (t.caster !== sid) return {};
      await resume(tabId);
      return {};
    }
    if (method === 'Page.screencastFrameAck' && t.caster !== sid) return {};
    // A screen recording (screencast_start) is refused while any screencast runs, ours included.
    if (method === 'Page.startScreenRecording' && !child) {
      await quiet(tabId, 'Page.stopScreencast');
      t.caster = sid;
      return forward().catch(async (e) => { await resume(tabId); throw e; });
    }
    if (method === 'Page.stopScreenRecording' && !child && t.caster === sid) {
      try { return await forward(); } finally { await resume(tabId); }
    }
    if (method === 'Page.captureScreenshot' && !child) return capture(tabId, params, child);
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') world(tabId, `kt.pulse(${Number(params.x) || 0}, ${Number(params.y) || 0})`);

    if (REFCOUNTED.has(domain) && verb === 'enable') {
      s.enabled.add(domain);
      // Chrome reports existing contexts only to the first enable: replay them to later sessions.
      if (domain === 'Runtime' && t.runtime.has(child)) {
        for (const context of t.contexts.get(child)?.values() ?? []) emit(c, 'Runtime.executionContextCreated', context, sid);
        return {};
      }
      if (domain === 'Runtime') t.runtime.add(child);
      return forward();
    }
    if (REFCOUNTED.has(domain) && verb === 'disable') {
      s.enabled.delete(domain);
      // Page stays on: the indicator and dialogs need it.
      if (domain === 'Page' || sameTarget(tabId, child).some((o) => o.enabled.has(domain))) return {};
      if (domain === 'Runtime') { t.runtime.delete(child); t.contexts.delete(child); }
      if (domain === 'Network' && isAi(tabId)) {
        // The client's offline mode and headers go with the disable; the block comes straight back.
        await Promise.all([forward(), block(tabId, child)]);
        return {};
      }
      return forward();
    }
    if (method === 'Network.setBlockedURLs' && isAi(tabId)) {
      // Ours first among patterns, so that a client's allow entry cannot win over it.
      params = params.urlPatterns
        ? { ...params, urlPatterns: [BLOCK_PATTERN, ...params.urlPatterns] }
        : { ...params, urls: [...(params.urls ?? []), BLOCK_URL] };
    }
    return forward();
  }

  async function resume(tabId) {
    const t = tabs.get(tabId);
    if (!t) return;
    t.caster = null;
    await quiet(tabId, 'Page.stopScreencast');
    await quiet(tabId, 'Page.startScreencast', KEEPALIVE);
  }

  function endChildren(c, sid, s) {
    for (const [child, o] of [...c.sessions]) {
      if (o.parent !== sid || o.type !== 'child') continue;
      dropSession(c, child);
      emit(c, 'Target.detachedFromTarget', { sessionId: child }, sid);
    }
    s.seen.clear();
  }

  // Removing a session (and its children) gives back what it alone held.
  function dropSession(c, sid) {
    const s = c.sessions.get(sid);
    if (!s) return;
    c.sessions.delete(sid);
    for (const [other, o] of [...c.sessions]) if (o.parent === sid) dropSession(c, other);
    const t = tabs.get(s.tabId);
    if (t?.state !== 'attached' || s.type === 'tab') return;
    if (t.caster === sid) resume(s.tabId);
    const rest = sameTarget(s.tabId, s.child);
    for (const domain of s.enabled) {
      if (domain === 'Page' || rest.some((o) => o.enabled.has(domain))) continue;
      if (domain === 'Runtime') { t.runtime.delete(s.child); t.contexts.delete(s.child); }
      quiet(s.tabId, `${domain}.disable`, {}, s.child);
      if (domain === 'Network' && isAi(s.tabId)) block(s.tabId, s.child);
    }
  }

  async function onClient(c, { id, method, params = {}, sessionId }) {
    const reply = (body) => {
      if (clients.has(c.id)) send({ t: 'cdp', c: c.id, m: { id, ...(sessionId ? { sessionId } : {}), ...body } });
    };
    try {
      const s = sessionId ? c.sessions.get(sessionId) : undefined;
      if (sessionId && !s) throw new CdpError('unknown session (KiteTab)');
      // Browser.close means "my browser": this scope's tabs.
      if (CLOSES.test(method)) {
        if (method === 'Browser.close') await closeScope(c.scope);
        reply({ result: {} });
        return send({ t: 'close', c: c.id, code: 1000, reason: 'browser stays open' });
      }
      if (SWALLOW.test(method)) return reply({ result: {} });
      if (REFUSE.test(method)) throw new CdpError(`${method} is blocked (KiteTab)`);
      const pageAutoAttach = method === 'Target.setAutoAttach' && s && s.type !== 'tab';
      if (/^(Target|Browser)\./.test(method) && !pageAutoAttach) return reply({ result: await root(c, sessionId, s, method, params) });
      if (!s) throw notFound(method);
      if (s.type === 'tab') {
        if (method === 'Runtime.runIfWaitingForDebugger') return reply({ result: {} });
        throw notFound(method);
      }
      reply({ result: await page(c, sessionId, s, method, params) });
    } catch (e) {
      reply({ error: { code: e.code ?? -32000, message: e.message } });
    }
  }

  // ---- host messages ----
  function open(id, scope) {
    clients.set(id, { id, scope, disc: false, auto: null, sessions: new Map(), known: new Set(), autoKnown: new Set(), told: new Set() });
  }
  async function gone(id) {
    const c = clients.get(id);
    if (!c) return;
    clients.delete(id);
    for (const sid of [...c.sessions.keys()]) dropSession(c, sid);
    if (EPHEMERAL.test(c.scope) && ![...clients.values()].some((o) => o.scope === c.scope)) await closeScope(c.scope);
    if (!clients.size) await Promise.all([...tabs.keys()].map(detach));
  }
  async function reset() {
    clients.clear();
    await Promise.all([...tabs.keys()].map(detach));
  }

  // Consent withdrawn (or found withdrawn at start): let go of every tab and close none.
  async function withdraw() {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    const stored = await chrome.storage.session.get(['meta', 'groups']);
    const held = new Set([...meta.keys(), ...(stored.meta ?? []).map(([id]) => id)]);
    const groups = new Set([...aiGroups, ...(stored.groups ?? [])]);
    meta.clear();
    reasons.clear();
    lastSite.clear();
    clients.clear();
    await Promise.all([...tabs.keys()].map(detach));
    for (const t of await chrome.debugger.getTargets()) {
      if (t.attached && t.tabId !== undefined) await chrome.debugger.detach({ tabId: t.tabId }).catch(() => {}); // not ours: leave it
    }
    await grouping; // a grouping in flight must land before it can be undone
    for (const id of aiGroups) groups.add(id);
    for (const tab of await chrome.tabs.query({})) {
      if (tab.groupId === -1 || tab.groupId === undefined) continue;
      const ours = groups.has(tab.groupId) || (held.has(tab.id) && (await titled(tab.groupId)));
      if (ours) await chrome.tabs.ungroup([tab.id]).catch(() => {});
    }
    aiGroups.clear();
    await save();
  }

  // ---- Chrome events ----
  function onDebuggerEvent({ tabId, sessionId: child = '' }, method, params) {
    const t = tabs.get(tabId);
    if (!t) return;
    if (method === 'Page.screencastFrame' && !child) {
      if (!t.caster) return void quiet(tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId });
      for (const c of clients.values()) if (c.sessions.has(t.caster)) emit(c, method, params, t.caster);
      return;
    }
    const contexts = t.contexts.get(child) ?? t.contexts.set(child, new Map()).get(child);
    if (method === 'Runtime.executionContextCreated') contexts.set(params.context.id, params);
    if (method === 'Runtime.executionContextDestroyed') contexts.delete(params.executionContextId);
    if (method === 'Runtime.executionContextsCleared') contexts.clear();
    if (method === 'Page.loadEventFired' && !child) indicate(tabId);
    if (method === 'Target.attachedToTarget') {
      t.children.push({ parent: child, params });
      // With or without a client: a paused child is always resumed, without waiting for the answers before it.
      if (isAi(tabId)) {
        if (params.targetInfo?.type === 'iframe') { block(tabId, params.sessionId); holdChildren(tabId, params.sessionId); }
        quiet(tabId, 'Runtime.runIfWaitingForDebugger', {}, params.sessionId);
      }
    }
    if (method === 'Target.detachedFromTarget') {
      t.children = t.children.filter((k) => k.params.sessionId !== params.sessionId);
      for (const c of clients.values()) {
        for (const [sid, s] of [...c.sessions]) {
          if (s.tabId !== tabId || s.type !== 'child' || s.child !== params.sessionId) continue;
          dropSession(c, sid);
          c.sessions.get(s.parent)?.seen.delete(params.sessionId);
          emit(c, method, { ...params, sessionId: sid }, s.parent);
        }
      }
      return;
    }
    const domain = method.split('.')[0];
    for (const c of clients.values()) {
      for (const [sid, s] of [...c.sessions]) {
        if (s.type === 'tab' || s.tabId !== tabId || s.child !== child) continue;
        if (method === 'Target.attachedToTarget') childAttached(c, sid, s, params);
        else if (!REFCOUNTED.has(domain) || s.enabled.has(domain)) emit(c, method, params, sid);
      }
    }
  }

  async function onDetach({ tabId }, reason) {
    const t = tabs.get(tabId);
    if (!t) return;
    t.state = nextDebugger(t.state, 'DETACHED');
    clearInterval(t.beat);
    tabs.delete(tabId);
    dropSessions(tabId);
    for (const c of clients.values()) c.autoKnown.delete(tabId);
    // The person pressed Cancel: give their tabs back and do not attach again on our own.
    if (reason === 'canceled_by_user' && tabState(tabId) === 'human-shared') await unshare(tabId);
  }

  async function onTabCreated(tab) {
    // A restored tab may arrive already grouped and report no group change.
    if (tab.groupId !== undefined && tab.groupId !== -1) settle(tab.id);
    const opener = meta.get(tab.openerTabId);
    if (opener?.origin !== 'ai' || /^chrome:/.test(tab.pendingUrl || tab.url || '')) return;
    meta.set(tab.id, newMeta(nextTab(tabState(tab.id), 'CREATE_AI'), opener.scope));
    // Put the person back where they were: a page must not take their tab.
    if (tab.active) {
      const [previous, current] = active.get(tab.windowId) ?? [];
      const back = current === tab.id ? previous : current;
      if (back !== undefined) chrome.tabs.update(back, { active: true }).catch(() => {});
    }
    await addToGroup(tab.id);
    await announce(tab.id);
  }

  function onActivated({ tabId, windowId }) {
    active.set(windowId, [active.get(windowId)?.[1], tabId]);
  }

  // A moved tab or group reads -1 for a moment: decide once it has settled.
  async function regroup(tabId) {
    await grouping;
    const tab = await getTab(tabId);
    if (!tab) return;
    const inside = await isAiGroup(tab.groupId);
    const m = meta.get(tabId);
    if (inside && !m) await share(tabId).catch(() => {});
    else if (inside && m) m.grouped = true;
    else if (m?.grouped) await forget(tabId);
    else if (!m && (await titled(tab.groupId))) {
      if (allowed()) await dissolve(tab.groupId);
      else blocked();
    }
  }
  function settle(tabId) {
    clearTimeout(timers.get(tabId));
    timers.set(tabId, setTimeout(() => { timers.delete(tabId); regroup(tabId).catch((e) => console.error(e)); }, regroupDelay));
  }

  async function onUpdated(tabId, change) {
    if (change.groupId !== undefined) settle(tabId);
    if (/^https?:/i.test(change.url ?? '') && meta.has(tabId)) lastSite.set(tabId, change.url);
    // Another address may be one Chrome lets us attach to.
    if ((change.url !== undefined || change.status === 'complete') && reasons.has(tabId)) announce(tabId).catch((e) => console.error(e));
    if ((change.url === undefined && change.title === undefined) || !meta.has(tabId)) return;
    for (const c of clients.values()) {
      if (!c.known.has(tabId)) continue;
      for (const type of ['tab', 'page']) {
        const targetInfo = allows(c.discFilter, type) && (await info(tabId, type));
        if (targetInfo) emit(c, 'Target.targetInfoChanged', { targetInfo });
      }
    }
  }

  async function onRemoved(tabId) {
    if (meta.has(tabId) || tabs.has(tabId)) await forget(tabId);
    ids.delete(tabId);
  }

  async function onReplaced(added, removed) {
    const m = meta.get(removed);
    await forget(removed);
    ids.delete(removed);
    if (!m) return;
    meta.set(added, m);
    await save();
    await announce(added);
  }

  return {
    load, open, gone, reset, withdraw, share, unshare, closeScope,
    command: (id, message) => clients.has(id) && onClient(clients.get(id), message),
    onDebuggerEvent, onDetach, onTabCreated, onActivated, onUpdated, onRemoved, onReplaced,
    onGroupRemoved: (group) => (aiGroups.delete(group.id) ? save() : undefined),
    get clientCount() { return clients.size; },
    originOf: (tabId) => meta.get(tabId)?.origin,
    reasonOf: (tabId) => reasons.get(tabId),
  };
}
