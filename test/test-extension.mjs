// Self-check of the add-on's logic against a fake chrome: node test/test-extension.mjs
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { createBridge } from '../extension/bridge.js';
import { frames, joiner } from '../extension/chunk.js';
import { FILES, pack } from '../scripts/pack-extension.mjs';

// ---- store ZIP: every listed file, the manifest without the development key ----
{
  const zip = pack();
  const found = new Map();
  for (let at = 0; zip.readUInt32LE(at) === 0x04034b50;) {
    const size = zip.readUInt32LE(at + 18), length = zip.readUInt16LE(at + 26);
    const name = String(zip.subarray(at + 30, at + 30 + length));
    found.set(name, inflateRawSync(zip.subarray(at + 30 + length, at + 30 + length + size)));
    at += 30 + length + size;
  }
  assert.deepEqual([...found.keys()], FILES);
  const manifest = JSON.parse(found.get('manifest.json'));
  assert.ok(!('key' in manifest));
  for (const icon of Object.values({ ...manifest.icons, ...manifest.action.default_icon })) assert.ok(found.has(icon), icon);
  assert.deepEqual(pack(), zip);
}

// ---- chunking: measured in UTF-8 bytes as sent ----
for (const text of ['x'.repeat(3_000_000), '"\\'.repeat(900_000), '日本語'.repeat(400_000), '😀'.repeat(600_000), 'short']) {
  const parts = frames({ t: 'cdp', m: text }, 1_000_000);
  const join = joiner();
  let out;
  for (const part of parts) {
    assert.ok(Buffer.byteLength(JSON.stringify(part)) < 1_000_000);
    out = join(JSON.parse(JSON.stringify(part)));
  }
  assert.equal(out.m, text);
}

// ---- fake chrome ----
const tabs = new Map(), groups = new Map(), calls = [], removed = [], stored = {};
let nextTab = 0, nextGroup = 100;
const addTab = (props) => {
  const tab = { id: ++nextTab, windowId: 1, groupId: -1, url: 'https://example.com/', title: 't', active: false, ...props };
  tabs.set(tab.id, tab);
  return tab;
};
const chrome = {
  storage: { session: { get: async () => stored, set: async (v) => Object.assign(stored, v) } },
  tabs: {
    get: async (id) => { if (!tabs.has(id)) throw new Error('no tab'); return { ...tabs.get(id) }; },
    query: async () => [...tabs.values()],
    create: async (p) => addTab(p),
    remove: async (id) => { removed.push(id); tabs.delete(id); },
    update: async () => {},
    group: async ({ tabIds, groupId = ++nextGroup, createProperties }) => {
      if (!groups.has(groupId)) groups.set(groupId, { id: groupId, windowId: createProperties.windowId });
      for (const id of tabIds) tabs.get(id).groupId = groupId;
      return groupId;
    },
    ungroup: async (ids) => { for (const id of ids) tabs.get(id).groupId = -1; },
  },
  tabGroups: {
    query: async (q) => [...groups.values()].filter((g) => (q.title === undefined || g.title === q.title) && (q.windowId === undefined || g.windowId === q.windowId)),
    get: async (id) => groups.get(id),
    update: async (id, p) => Object.assign(groups.get(id), p),
  },
  windows: { get: async (id) => ({ id, left: 0, top: 0, width: 800, height: 600, state: 'normal' }) },
  debugger: {
    attach: async ({ tabId }) => calls.push({ tabId, method: 'attach' }),
    detach: async ({ tabId }) => calls.push({ tabId, method: 'detach' }),
    getTargets: async () => [...tabs.keys()].map((id) => ({ type: 'page', tabId: id, id: `PAGE${id}` })),
    sendCommand: async ({ tabId, sessionId }, method, params) => {
      calls.push({ tabId, sessionId, method, params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 99 };
      if (method === 'Runtime.enable') bridge.onDebuggerEvent({ tabId, sessionId }, 'Runtime.executionContextCreated', { context: { id: 1 } });
      return {};
    },
  },
};
const sent = [];
const bridge = createBridge({ chrome, send: (m) => sent.push(m), guard: 'GUARD', regroupDelay: 0 });
await bridge.load();

let id = 0;
const run = async (c, method, params, sessionId) => {
  const n = ++id;
  await bridge.command(c, { id: n, method, params, sessionId });
  return sent.find((m) => m.c === c && m.m?.id === n).m;
};
const events = (c, method) => sent.filter((m) => m.c === c && m.m?.method === method).map((m) => m.m);

bridge.open(1, 'ab-a');
bridge.open(2, 'ab-a');
bridge.open(3, 'ab-b');
const { targetId } = (await run(1, 'Target.createTarget', { url: 'https://example.com/' })).result;
const ai = Number(targetId.slice(4));
assert.equal(groups.get(tabs.get(ai).groupId).title, 'KiteTab');

// Scopes: an AI tab is one scope's; a shared tab is everyone's.
assert.equal((await run(3, 'Target.getTargets')).result.targetInfos.length, 0);
assert.match((await run(3, 'Target.attachToTarget', { targetId })).error.message, /not an AI-owned/);
const human = addTab({ url: 'https://example.com/mine' });
await bridge.share(human.id);
assert.equal((await run(3, 'Target.getTargets')).result.targetInfos.length, 1);

// One attachment per tab; a second session gets the contexts replayed; disable waits for the last one.
const one = (await run(1, 'Target.attachToTarget', { targetId })).result.sessionId;
const two = (await run(2, 'Target.attachToTarget', { targetId })).result.sessionId;
assert.equal(calls.filter((c) => c.method === 'attach' && c.tabId === ai).length, 1);
await run(1, 'Runtime.enable', {}, one);
await run(2, 'Runtime.enable', {}, two);
assert.equal(events(2, 'Runtime.executionContextCreated').filter((e) => e.sessionId === two).length, 1);
assert.equal(calls.filter((c) => c.method === 'Runtime.enable').length, 1);
await run(1, 'Runtime.disable', {}, one);
assert.equal(calls.filter((c) => c.method === 'Runtime.disable').length, 0);
await run(2, 'Runtime.disable', {}, two);
assert.equal(calls.filter((c) => c.method === 'Runtime.disable').length, 1);
assert.match((await run(1, 'Browser.getVersion', {}, one)).result.protocolVersion, /1\.3/);
assert.equal((await run(1, 'Target.getDevToolsTarget', {}, one)).error.code, -32601);

// The popup guard goes into AI pages only.
const guarded = (tabId) => calls.some((c) => c.tabId === tabId && c.method === 'Page.addScriptToEvaluateOnNewDocument');
assert.ok(guarded(ai));
const shared = (await run(1, 'Target.attachToTarget', { targetId: `PAGE${human.id}` })).result.sessionId;
assert.ok(!guarded(human.id));

// A shared tab is never closed: not by closeTarget, Page.close, Browser.close or a scope close.
await run(3, 'Target.attachToTarget', { targetId: `PAGE${human.id}` });
await run(1, 'Page.close', {}, shared);
await new Promise((r) => setTimeout(r, 5));
assert.ok(tabs.has(human.id));
assert.equal(bridge.originOf(human.id), 'human-shared'); // ab-b still uses it
await run(3, 'Browser.close');
assert.ok(tabs.has(human.id));
assert.equal(tabs.get(human.id).groupId, -1); // last scope gone: given back
assert.equal(bridge.originOf(human.id), undefined);

// An mcp scope takes its AI tabs with it.
bridge.open(4, 'mcp-0123456789abcdef');
const mine = Number((await run(4, 'Target.createTarget', {})).result.targetId.slice(4));
await bridge.gone(4);
assert.ok(removed.includes(mine));

// Cancel on Chrome's bar: shared tabs go back, AI tabs stay, nothing re-attaches by itself.
await bridge.share(human.id);
await run(1, 'Target.attachToTarget', { targetId: `PAGE${human.id}` });
const attaches = calls.filter((c) => c.method === 'attach').length;
await bridge.onDetach({ tabId: human.id }, 'canceled_by_user');
await bridge.onDetach({ tabId: ai }, 'canceled_by_user');
assert.equal(bridge.originOf(human.id), undefined);
assert.equal(bridge.originOf(ai), 'ai');
assert.equal(calls.filter((c) => c.method === 'attach').length, attaches);
assert.ok(tabs.has(ai) && tabs.has(human.id));

// Dragging out of the group unshares.
await bridge.share(human.id);
tabs.get(human.id).groupId = -1;
await bridge.onUpdated(human.id, { groupId: -1 });
await new Promise((r) => setTimeout(r, 20));
assert.equal(bridge.originOf(human.id), undefined);

// Restart, first consent, late restore: a "KiteTab" group that is not ours is dissolved, never shared.
{
  const grouped = async (windowId) => {
    const tab = addTab({ windowId });
    await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId } });
    groups.get(tab.groupId).title = 'KiteTab';
    return tab;
  };
  const start = async (session = {}, allowed = () => true) => {
    let prompts = 0;
    const out = [];
    const b = createBridge({ chrome: { ...chrome, storage: { session: { get: async () => session, set: async (v) => Object.assign(session, v) } } },
      send: (m) => out.push(m), guard: '', regroupDelay: 0, allowed, blocked: () => prompts++ });
    await b.load();
    return { b, out, session, prompts: () => prompts };
  };
  const settled = () => new Promise((r) => setTimeout(r, 20));
  const listedBy = async ({ b, out }, scope, c) => {
    b.open(c, scope);
    await b.command(c, { id: c, method: 'Target.getTargets' });
    return out.find((m) => m.m?.id === c).m.result.targetInfos.map((t) => t.targetId);
  };

  // The session record is empty (restart) or holds empty lists (first consent after a withdrawal).
  for (const session of [{}, { meta: [], groups: [] }]) {
    const old = await grouped(7);
    const now = await start(session);
    assert.equal(now.b.originOf(old.id), undefined);
    assert.equal(tabs.get(old.id).groupId, -1);
    for (const [c, scope] of [[1, 'ab-a'], [2, 'ab-b']]) assert.ok(!(await listedBy(now, scope, c)).includes(`PAGE${old.id}`));
    assert.ok(tabs.has(old.id) && !removed.includes(old.id));

    // Restored after the start: the same, by a group change or by being created already grouped.
    for (const arrive of [(t) => now.b.onUpdated(t.id, { groupId: t.groupId }), (t) => now.b.onTabCreated({ ...t })]) {
      const late = await grouped(7);
      await arrive(late);
      await settled();
      assert.equal(now.b.originOf(late.id), undefined);
      assert.equal(tabs.get(late.id).groupId, -1);
    }
  }

  // Without consent nothing is ungrouped: a drag asks for consent.
  const before = await start({}, () => false);
  const dragged = await grouped(8);
  await before.b.onUpdated(dragged.id, { groupId: dragged.groupId });
  await settled();
  assert.equal(before.prompts(), 1);
  assert.notEqual(tabs.get(dragged.id).groupId, -1);
  await chrome.tabs.ungroup([dragged.id]);

  // Our group: a tab dragged in while the worker slept is shared; a moved group keeps its record.
  const first = await start();
  const mineTab = addTab({ windowId: 9 });
  await first.b.share(mineTab.id);
  const asleep = addTab({ windowId: 9, groupId: mineTab.groupId });
  const woke = await start({ ...first.session });
  assert.equal(woke.b.originOf(asleep.id), 'human-shared');
  await woke.b.onGroupRemoved({ id: mineTab.groupId });
  assert.ok(!woke.session.groups.includes(mineTab.groupId));
  await woke.b.onUpdated(mineTab.id, { groupId: mineTab.groupId });
  await settled();
  assert.equal(woke.b.originOf(mineTab.id), 'human-shared');
  assert.equal(tabs.get(mineTab.id).groupId, mineTab.groupId);

  // A tab of ours never makes a leftover group in the same window ours.
  const leftover = await grouped(10);
  const made = addTab({ windowId: 10 });
  await woke.b.share(made.id);
  assert.notEqual(tabs.get(made.id).groupId, leftover.groupId);
  assert.equal(woke.b.originOf(leftover.id), undefined);
}

// The last client leaving detaches everything.
for (const c of [1, 2, 3]) await bridge.gone(c);
assert.equal(calls.filter((c) => c.method === 'attach').length, calls.filter((c) => c.method === 'detach').length + 2); // two were cancelled by the person
// ---- cookie scope: the sites of the tabs a client sees, on every session ----
{
  const site = (url) => addTab({ url });
  const log = [];
  const jar = [{ name: 'sid', domain: 'a.test', path: '/', partitionKey: { topLevelSite: 'http://a.test', hasCrossSiteAncestor: false }, value: 'x' }];
  const fake = { ...chrome, storage: { session: { get: async () => ({}), set: async () => {} } }, debugger: { ...chrome.debugger,
    sendCommand: async (target, method, params) => {
      log.push({ method, params, child: target.sessionId });
      return method === 'Network.getCookies' ? { cookies: jar } : {};
    } } };
  const out = [];
  const b = createBridge({ chrome: fake, send: (m) => out.push(m), guard: '' });
  await b.load();
  b.open(1, 'ab-c');
  const tab = site('http://app.a.test/page');
  await b.share(tab.id);
  let n = 0;
  const ask = async (method, params = {}, sessionId) => {
    const id = ++n;
    await b.command(1, { id, method, params, sessionId });
    return out.find((m) => m.m?.id === id).m;
  };
  const sessionId = (await ask('Target.attachToTarget', { targetId: `PAGE${tab.id}` })).result.sessionId;
  const sentSince = (at, method) => log.slice(at).filter((l) => l.method === method);
  const call = async (method, params) => {
    const at = log.length;
    const reply = await ask(method, params, sessionId);
    return { reply, sent: sentSince(at, method) };
  };
  // Other visible tabs of this test run add their own URLs; other.test is never among them.
  let at = log.length;
  assert.deepEqual((await ask('Storage.getCookies', {}, sessionId)).result, { cookies: jar });
  assert.ok(sentSince(at, 'Network.getCookies')[0].params.urls.includes('http://app.a.test/page'));
  assert.equal(sentSince(at, 'Storage.getCookies').length, 0);
  at = log.length;
  await ask('Network.clearBrowserCookies', {}, sessionId);
  assert.equal(sentSince(at, 'Network.clearBrowserCookies').length, 0);
  assert.deepEqual(sentSince(at, 'Network.deleteCookies')[0].params, { name: 'sid', domain: 'a.test', path: '/', partitionKey: jar[0].partitionKey });
  for (const [method, params] of [
    ['Network.getCookies', { urls: ['http://app.a.test/', 'http://other.test/'] }],
    ['Storage.clearDataForOrigin', { origin: 'http://other.test', storageTypes: 'all' }],
    ['Storage.clearDataForStorageKey', { storageKey: 'http://other.test/^0http://app.a.test', storageTypes: 'all' }],
    ['Network.setCookie', { name: 'n', value: 'v', domain: 'other.test' }],
    ['Network.setCookie', { name: 'n', value: 'v', domain: 'x.app.a.test.evil' }],
    ['Network.setCookie', { name: 'n', value: 'v', url: 'http://a.test/', domain: 'a.test' }],
    ['Network.setCookie', { name: 'n', value: 'v' }],
    ['Network.deleteCookies', { name: 'n', domain: 'other.test' }],
    ['Storage.setCookies', { cookies: [{ name: 'ok', domain: '.a.test' }, { name: 'no', domain: 'other.test' }] }],
  ]) {
    const { reply, sent } = await call(method, params);
    assert.match(reply.error.message, /open or share a tab on that site first \(KiteTab\)/, method);
    assert.equal(sent.length, 0, method);
  }
  for (const [method, params] of [
    ['Network.getCookies', { urls: ['http://app.a.test/other'] }],
    ['Storage.clearDataForOrigin', { origin: 'http://app.a.test', storageTypes: 'all' }],
    ['Network.setCookie', { name: 'n', value: 'v', domain: '.a.test' }],
    ['Network.setCookies', { cookies: [{ name: 'n', value: 'v', url: 'http://app.a.test/x' }] }],
  ]) {
    const { reply, sent } = await call(method, params);
    assert.ok(!reply.error, method);
    assert.equal(sent.length, 1, method);
  }
  // Every site-data command that names a site: refused outside, sent inside; the two that name none: refused.
  const named = (origin) => [
    ['Network.deleteDeviceBoundSession', { key: { site: origin, id: 's' } }],
    ['Storage.getUsageAndQuota', { origin }],
    ['Storage.trackCacheStorageForOrigin', { origin }],
    ['Storage.trackCacheStorageForStorageKey', { storageKey: `${origin}/` }],
    ['Storage.trackIndexedDBForOrigin', { origin }],
    ['Storage.trackIndexedDBForStorageKey', { storageKey: `${origin}/` }],
    ['Storage.setStorageBucketTracking', { storageKey: `${origin}/`, enable: true }],
    ['Storage.deleteStorageBucket', { bucket: { storageKey: `${origin}/`, name: 'b' } }],
    ['Storage.clearTrustTokens', { issuerOrigin: origin }],
    ['Storage.clearDataForStorageKey', { storageKey: `${origin}/` }],
  ];
  for (const [method, params] of [...named('http://other.test'), ['Storage.deleteStorageBucket', {}], ['Network.enableDeviceBoundSessions', { enable: true }], ['Storage.getTrustTokens', {}]]) {
    const { reply, sent } = await call(method, params);
    assert.match(reply.error.message, /\(KiteTab\)/, method);
    assert.equal(sent.length, 0, method);
  }
  for (const [method, params] of named('http://app.a.test')) {
    const { reply, sent } = await call(method, params);
    assert.ok(!reply.error, method);
    assert.equal(sent.length, 1, method);
  }
  // Parked on about:blank (Lighthouse): the last site counts for clearing its data, never for cookies.
  tabs.get(tab.id).url = 'about:blank';
  assert.ok(!(await call('Storage.clearDataForOrigin', { origin: 'http://app.a.test' })).reply.error);
  assert.ok(!(await call('Storage.getUsageAndQuota', { origin: 'http://app.a.test' })).reply.error);
  for (const [method, params] of [
    ['Network.getCookies', { urls: ['http://app.a.test/'] }],
    ['Network.setCookie', { name: 'n', value: 'v', domain: 'a.test' }],
    ['Storage.trackIndexedDBForOrigin', { origin: 'http://app.a.test' }],
  ]) assert.match((await call(method, params)).reply.error.message, /open or share a tab/, method);
  at = log.length;
  await ask('Network.clearBrowserCookies', {}, sessionId);
  assert.ok(!sentSince(at, 'Network.getCookies').some((l) => l.params.urls.includes('http://app.a.test/page')));
  tabs.get(tab.id).url = 'http://app.a.test/page';

  const loaded = async (url) => (await call('Network.loadNetworkResource', { url, options: { includeCredentials: true } })).sent[0].params.options.includeCredentials;
  assert.equal(await loaded('http://app.a.test/robots.txt'), true);
  assert.equal(await loaded('http://other.test/robots.txt'), false);
}

// ---- AI tabs load no files of other extensions (their frame would make Chrome detach us) ----
{
  const log = [];
  const fake = { ...chrome, storage: { session: { get: async () => ({}), set: async () => {} } },
    tabs: { ...chrome.tabs, create: async (p) => addTab(p) },
    debugger: { ...chrome.debugger,
      sendCommand: async ({ tabId, sessionId: child }, method, params) => {
        log.push({ tabId, child, method, params });
        // A slow server: the navigation is not answered, and the address is pending.
        if (method === 'Page.navigate') {
          tabs.get(tabId).pendingUrl = params.url;
          return new Promise(() => {});
        }
        return method === 'Network.getCookies' ? { cookies: [] } : {};
      },
    } };
  const out = [];
  const b = createBridge({ chrome: fake, send: (m) => out.push(m), guard: '' });
  await b.load();
  b.open(1, 'ab-x');
  let n = 0;
  const ask = async (method, params = {}, sessionId) => {
    const at = ++n;
    await b.command(1, { id: at, method, params, sessionId });
    return out.find((m) => m.m?.id === at).m;
  };
  const sent = (method, from = 0) => log.slice(from).filter((l) => l.method === method);

  // createTarget with an address: blank, block, then navigate; a cookie command right after is in scope.
  const { targetId: made } = (await ask('Target.createTarget', { url: 'http://slow.test/' })).result;
  const tabId = Number(made.slice(4));
  const order = log.filter((l) => l.tabId === tabId).map((l) => l.method);
  assert.ok(order.indexOf('Network.setBlockedURLs') < order.indexOf('Page.navigate'));
  assert.equal(tabs.get(tabId).url, 'about:blank');
  const sessionId = (await ask('Target.attachToTarget', { targetId: made })).result.sessionId;
  assert.ok(!(await ask('Network.getCookies', { urls: ['http://slow.test/'] }, sessionId)).error);
  assert.deepEqual(sent('Target.setAutoAttach')[0].params, { autoAttach: true, flatten: true, waitForDebuggerOnStart: true });

  // A cross-origin frame is blocked and resumed with no client listening; a worker is only resumed.
  const child = (id, type) => b.onDebuggerEvent({ tabId }, 'Target.attachedToTarget', { sessionId: id, targetInfo: { targetId: id, type }, waitingForDebugger: true });
  let at = log.length;
  child('F1', 'iframe');
  assert.deepEqual(log.slice(at).map((l) => [l.method, l.child]), [
    ['Network.enable', 'F1'], ['Network.setBlockedURLs', 'F1'], ['Target.setAutoAttach', 'F1'], ['Runtime.runIfWaitingForDebugger', 'F1']]);
  at = log.length;
  child('W1', 'worker');
  assert.deepEqual(log.slice(at).map((l) => l.method), ['Runtime.runIfWaitingForDebugger']);

  // A client's filter and autoAttach:false choose what it hears of; our auto-attach is left alone.
  const announced = () => out.filter((m) => m.m?.method === 'Target.attachedToTarget' && m.m.sessionId === sessionId);
  at = log.length;
  await ask('Target.setAutoAttach', { autoAttach: true, flatten: true, filter: [{ type: 'iframe', exclude: true }, {}] }, sessionId);
  assert.deepEqual(announced().map((m) => m.m.params.targetInfo.type), ['worker']);
  assert.equal(announced()[0].m.params.waitingForDebugger, false);
  await ask('Target.setAutoAttach', { autoAttach: false, flatten: true }, sessionId);
  assert.equal(out.filter((m) => m.m?.method === 'Target.detachedFromTarget' && m.m.sessionId === sessionId).length, 1);
  await ask('Target.setAutoAttach', { autoAttach: true, flatten: true }, sessionId);
  assert.equal(announced().length, 3);
  assert.equal(sent('Target.setAutoAttach', at).length, 0);

  // A client's block list never replaces ours.
  at = log.length;
  await ask('Network.setBlockedURLs', { urls: ['*.png'] }, sessionId);
  await ask('Network.setBlockedURLs', { urlPatterns: [{ urlPattern: '*://*:*/*', block: false }] }, sessionId);
  assert.deepEqual(sent('Network.setBlockedURLs', at)[0].params.urls, ['*.png', 'chrome-extension://*']);
  assert.deepEqual(sent('Network.setBlockedURLs', at)[1].params.urlPatterns[0], { urlPattern: 'chrome-extension://*:*/*', block: true });

  // Disable (or leaving) clears the client's offline mode and headers, and the block comes straight back.
  const back = ['Network.disable', 'Network.enable', 'Network.setBlockedURLs'];
  await ask('Network.enable', {}, sessionId);
  at = log.length;
  await ask('Network.disable', {}, sessionId);
  assert.deepEqual(log.slice(at).map((l) => l.method), back);
  await ask('Network.enable', {}, sessionId);
  at = log.length;
  await ask('Target.detachFromTarget', { sessionId });
  assert.deepEqual(log.slice(at).map((l) => l.method), back);

  // A shared tab is left as the person sees it.
  const own = addTab({ url: 'http://own.test/' });
  await b.share(own.id);
  const shared = (await ask('Target.attachToTarget', { targetId: `PAGE${own.id}` })).result.sessionId;
  await ask('Target.setAutoAttach', { autoAttach: true, flatten: true }, shared);
  await ask('Network.setBlockedURLs', { urls: ['*.png'] }, shared);
  const mine = log.filter((l) => l.tabId === own.id);
  assert.ok(!mine.some((l) => l.method === 'Network.enable'));
  assert.deepEqual(mine.find((l) => l.method === 'Target.setAutoAttach').params.waitForDebuggerOnStart, false);
  assert.deepEqual(mine.find((l) => l.method === 'Network.setBlockedURLs').params.urls, ['*.png']);
}

// ---- a tab that does not answer, or refuses the attach, must not stop the others ----
{
  const silent = new Map(); // tabId -> the answers it owes
  const refused = new Set();
  const log = [];
  const fake = { ...chrome, storage: { session: { get: async () => ({}), set: async () => {} } },
    debugger: { ...chrome.debugger,
      attach: async ({ tabId }) => { if (refused.has(tabId)) throw new Error('Cannot access a chrome-extension:// URL of different extension'); },
      sendCommand: async ({ tabId }, method, params) => {
        log.push({ tabId, method, params });
        if (silent.has(tabId)) return new Promise((resolve) => silent.get(tabId).push(() => resolve({})));
        return {};
      },
    } };
  const answer = async (tab) => { const owed = silent.get(tab.id); silent.delete(tab.id); owed.forEach((r) => r()); await new Promise((r) => setTimeout(r, 20)); };
  const out = [];
  for (const tab of tabs.values()) tab.groupId = -1; // earlier sections' tabs are not this one's
  const b = createBridge({ chrome: fake, send: (m) => out.push(m), guard: '' });
  await b.load();
  let n = 0;
  const ask = async (c, method, params = {}, sessionId) => {
    const at = ++n;
    await b.command(c, { id: at, method, params, sessionId });
    return out.find((m) => m.m?.id === at).m;
  };
  const listed = async (c) => (await ask(c, 'Target.getTargets')).result.targetInfos.map((i) => Number(i.targetId.slice(4)));
  const told = (c, method, tab) => out.filter((m) => m.c === c && m.m?.method === method && m.m.params.targetInfo.targetId === `PAGE${tab.id}`).length;
  const share = async (url) => { const tab = addTab({ url }); await b.share(tab.id); return tab; };

  const good = await share('http://good.test/');
  const stuck = addTab({ url: 'http://stuck.test/' });
  const framed = addTab({ url: 'http://framed.test/' });
  silent.set(stuck.id, []);
  refused.add(framed.id);
  await b.share(stuck.id);
  await b.share(framed.id);

  // Open, read and close of other tabs pass; a scope close gives the left-out tabs back.
  b.open(1, 'ab-s');
  assert.deepEqual(await listed(1), [good.id]);
  assert.match(b.reasonOf(stuck.id), /not responding/);
  assert.match(b.reasonOf(framed.id), /another extension put a frame/);
  await listed(1);
  assert.equal(log.filter((l) => l.tabId === stuck.id && l.method === 'Page.enable').length, 1); // one question outstanding
  const { targetId } = (await ask(1, 'Target.createTarget', { url: 'http://new.test/' })).result;
  const { sessionId } = (await ask(1, 'Target.attachToTarget', { targetId })).result;
  assert.ok(!(await ask(1, 'Runtime.evaluate', { expression: '1' }, sessionId)).error);
  assert.ok((await ask(1, 'Target.closeTarget', { targetId })).result.success);
  await ask(1, 'Browser.close');
  for (const tab of [good, stuck, framed]) assert.equal(tab.groupId, -1);

  // The popup releases a stuck tab too.
  await b.share(stuck.id);
  await b.unshare(stuck.id);
  assert.equal(stuck.groupId, -1);
  silent.delete(stuck.id);
  await b.gone(1);

  // A slow page reaches an auto-attach client once it answers; so does one shared while connected.
  const slow = addTab({ url: 'http://slow.test/' });
  silent.set(slow.id, []);
  await b.share(slow.id);
  b.open(2, 'ab-t');
  await ask(2, 'Target.setDiscoverTargets', { discover: true });
  await ask(2, 'Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: false });
  assert.equal(told(2, 'Target.attachedToTarget', slow), 0);
  await answer(slow);
  assert.equal(told(2, 'Target.targetCreated', slow), 1);
  assert.equal(told(2, 'Target.attachedToTarget', slow), 1);
  assert.equal(b.reasonOf(slow.id), undefined);
  const late = addTab({ url: 'http://late.test/' });
  silent.set(late.id, []);
  await b.share(late.id);
  assert.equal(told(2, 'Target.targetCreated', late), 0);
  await answer(late);
  assert.equal(told(2, 'Target.attachedToTarget', late), 1);

  // A refused tab comes back when its address changes.
  const back = addTab({ url: 'http://back.test/' });
  refused.add(back.id);
  await b.share(back.id);
  assert.equal(told(2, 'Target.targetCreated', back), 0);
  refused.delete(back.id);
  await b.onUpdated(back.id, { url: 'http://back.test/next' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(told(2, 'Target.attachedToTarget', back), 1);

  // A told tab that only stops answering stays listed; one that is then refused does not.
  silent.set(late.id, []);
  assert.ok((await listed(2)).includes(late.id));
  silent.delete(late.id);
  refused.add(slow.id);
  await b.onDetach({ tabId: slow.id }, 'target_closed');
  assert.ok(!(await listed(2)).includes(slow.id));

  // data: goes straight to chrome.tabs.create.
  const made = (await ask(2, 'Target.createTarget', { url: 'data:text/html,hi' })).result.targetId;
  const tabId = Number(made.slice(4));
  assert.equal(tabs.get(tabId).url, 'data:text/html,hi');
  assert.ok(!log.some((l) => l.tabId === tabId && l.method === 'Page.navigate'));
}

// ---- consent: nothing is shared without it; withdrawing lets go of every tab and closes none ----
{
  const attached = new Set();
  let delay = 0;
  const later = () => new Promise((r) => setTimeout(r, delay));
  const session = {};
  const fake = { ...chrome, storage: { session: { get: async () => session, set: async (v) => Object.assign(session, v) } },
    tabs: { ...chrome.tabs, group: async (o) => { await later(); return chrome.tabs.group(o); } },
    debugger: { ...chrome.debugger,
      attach: async ({ tabId }) => { await later(); attached.add(tabId); },
      detach: async ({ tabId }) => { if (!attached.delete(tabId)) throw new Error('not attached'); },
      getTargets: async () => [...tabs.keys()].map((id) => ({ type: 'page', tabId: id, id: `PAGE${id}`, attached: attached.has(id) })),
    } };
  let agreed = false, asked = 0;
  const b = createBridge({ chrome: fake, send: () => {}, guard: '', allowed: () => agreed, blocked: () => asked++ });
  const human = addTab({});
  await assert.rejects(b.share(human.id), /agree/);
  assert.equal(asked, 1);
  assert.equal(b.originOf(human.id), undefined);
  agreed = true;
  await b.load();
  const before = removed.length;

  // Withdrawn while an attach is in flight.
  await b.share(human.id);
  b.open(1, 'ab-w');
  delay = 30;
  const attaching = b.command(1, { id: 1, method: 'Target.attachToTarget', params: { targetId: `PAGE${human.id}` } });
  await new Promise((r) => setTimeout(r, 5));
  agreed = false;
  await b.reset();
  await b.withdraw();
  await attaching;
  assert.equal(attached.size, 0);
  assert.equal(human.groupId, -1);

  // Withdrawn while createTarget is grouping its tab.
  agreed = true;
  b.open(2, 'ab-w');
  const count = tabs.size;
  const creating = b.command(2, { id: 2, method: 'Target.createTarget', params: {} });
  await new Promise((r) => setTimeout(r, 5));
  await b.reset();
  await b.withdraw();
  await creating;
  assert.equal(tabs.size, count + 1);
  const made = [...tabs.values()].at(-1);
  assert.equal(made.groupId, -1);
  assert.equal(b.originOf(made.id), undefined);
  assert.equal(removed.length, before);
  assert.equal(attached.size, 0);
}

console.log('ALL PASS');
