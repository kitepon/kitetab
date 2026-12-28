// Owns the Native Messaging connection and its state; tabs belong to bridge.js.
import { createBridge } from './bridge.js';
import { frames, joiner } from './chunk.js';

const HOST = 'dev.kitepon.kitetab';
export const PROTOCOL = 1;
const BACKOFF = [1, 2, 5, 15, 30];
const EXT_TO_HOST_LIMIT = 32 * 1024 * 1024;

// disconnected | connecting | ready | standby_other_profile | needs_update | needs_setup ("serving": ready with clients)
let state = 'disconnected';
let port = null, failures = 0, retry, error = '';

const send = (message) => {
  if (port) for (const frame of frames(message, EXT_TO_HOST_LIMIT)) port.postMessage(frame);
};
const bridge = createBridge({
  chrome, send, userAgent: navigator.userAgent,
  // A promise: service workers allow no top-level await.
  guard: fetch(chrome.runtime.getURL('popup-guard.js')).then((r) => r.text()),
});
const loaded = bridge.load();

function connect() {
  clearTimeout(retry);
  if (port) return;
  state = state === 'needs_setup' ? state : 'connecting';
  const mine = chrome.runtime.connectNative(HOST);
  port = mine;
  const join = joiner();
  mine.onMessage.addListener((frame) => {
    const message = join(frame);
    if (message) loaded.then(() => onHost(message));
  });
  mine.onDisconnect.addListener(() => {
    error = chrome.runtime.lastError?.message ?? '';
    if (port !== mine) return;
    port = null;
    state = /not found|forbidden/i.test(error) ? 'needs_setup' : 'disconnected';
    bridge.reset();
    retry = setTimeout(connect, BACKOFF[Math.min(failures++, BACKOFF.length - 1)] * 1000);
  });
}

function onHost(message) {
  switch (message.t) {
    case 'hello':
      if (message.protocolVersion !== PROTOCOL) {
        state = 'needs_update';
        const old = port;
        port = null;
        old?.disconnect();
      } else failures = 0;
      return;
    case 'state':
      state = message.state;
      error = message.error ?? '';
      if (state !== 'ready') bridge.reset();
      return;
    case 'open': return bridge.open(message.c, message.scope);
    case 'cdp': return bridge.command(message.c, message.m);
    case 'gone': return bridge.gone(message.c);
    case 'closeScope': return bridge.closeScope(message.scope).finally(() => send({ t: 'done', r: message.r }));
  }
}

// Registered synchronously so Chrome wakes this worker for them.
const after = (fn) => (...args) => { loaded.then(() => fn(...args)).catch((e) => console.error(e)); };
chrome.debugger.onEvent.addListener((source, method, params) => bridge.onDebuggerEvent(source, method, params));
chrome.debugger.onDetach.addListener(after(bridge.onDetach));
chrome.tabs.onCreated.addListener(after(bridge.onTabCreated));
chrome.tabs.onActivated.addListener(after(bridge.onActivated));
chrome.tabs.onUpdated.addListener(after((tabId, change) => bridge.onUpdated(tabId, change)));
chrome.tabs.onRemoved.addListener(after((tabId) => bridge.onRemoved(tabId)));
chrome.tabs.onReplaced.addListener(after(bridge.onReplaced));
chrome.tabGroups.onRemoved.addListener(after(bridge.onGroupRemoved));

async function toggle(tabId) {
  if (bridge.originOf(tabId)) await bridge.unshare(tabId);
  else await bridge.share(tabId);
}
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => chrome.contextMenus.create({ id: 'share', title: 'Share or unshare this tab with KiteTab', contexts: ['action', 'page'] }));
  connect();
});
chrome.contextMenus.onClicked.addListener(after((_info, tab) => toggle(tab.id)));
chrome.runtime.onStartup.addListener(connect);
chrome.alarms.onAlarm.addListener(connect);
chrome.alarms.create('reconnect', { periodInMinutes: 1 });

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return false;
  loaded.then(async () => {
    let failed = '';
    try {
      if (message.t === 'toggle') await toggle(message.tabId);
      if (message.t === 'claim') send({ t: 'claim' });
      if (message.t === 'status') connect();
    } catch (e) { failed = e.message; }
    respond({
      state: state === 'ready' && bridge.clientCount ? 'serving' : state,
      origin: bridge.originOf(message.tabId), error: failed || error,
    });
  });
  return true;
});
connect();
