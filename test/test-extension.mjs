// Self-check of the add-on's logic against a fake chrome: node test/test-extension.mjs
import assert from 'node:assert/strict';
import { createBridge } from '../extension/bridge.js';
import { frames, joiner } from '../extension/chunk.js';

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

// After a restart a grouped tab is "unknown": usable, never closed.
const old = addTab({});
await chrome.tabs.group({ tabIds: [old.id], createProperties: { windowId: 1 } });
groups.get(old.groupId).title = 'KiteTab';
const again = createBridge({ chrome: { ...chrome, storage: { session: { get: async () => ({}), set: async () => {} } } }, send: () => {}, guard: '' });
await again.load();
assert.equal(again.originOf(old.id), 'unknown');
await again.closeScope('ab-a');
assert.ok(tabs.has(old.id));

// The last client leaving detaches everything.
for (const c of [1, 2, 3]) await bridge.gone(c);
assert.equal(calls.filter((c) => c.method === 'attach').length, calls.filter((c) => c.method === 'detach').length + 2); // two were cancelled by the person
console.log('ALL PASS');
