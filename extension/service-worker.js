// Owns the Native Messaging connection and its state; tabs belong to bridge.js.
import { createBridge } from './bridge.js';
import { frames, joiner } from './chunk.js';

const HOST = 'dev.kitepon.kitetab';
export const PROTOCOL = 1;
const CONSENT_VERSION = 1;
const BACKOFF = [1, 2, 5, 15, 30];
const EXT_TO_HOST_LIMIT = 32 * 1024 * 1024;

// Nothing connects or shares until the person agrees (chrome.storage.local "consent").
let connectionMachine;
// unconsented | disconnected | connecting | ready | standby_other_profile | needs_update | needs_setup ("serving": ready with clients)
let state = 'unconsented';
const agreed = () => state !== 'unconsented';
const nextState = (current, event) => connectionMachine?.states[current]?.on?.[event]?.target ?? current;
const HOST_STATE_EVENT = { ready: 'HOST_READY', standby_other_profile: 'HOST_STANDBY', disconnected: 'DISCONNECT' };
let port = null, failures = 0, retry, error = '';

const send = (message) => {
  if (port) for (const frame of frames(message, EXT_TO_HOST_LIMIT)) port.postMessage(frame);
};
const bridge = createBridge({
  chrome, send, userAgent: navigator.userAgent,
  // A promise: service workers allow no top-level await.
  guard: fetch(chrome.runtime.getURL('popup-guard.js')).then((r) => r.text()),
  allowed: () => agreed(), blocked: () => askConsent(),
});

const badge = () => {
  chrome.action.setBadgeText({ text: agreed() ? '' : '!' });
  if (!agreed()) chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
};
// Where openPopup is missing or refused, the same screen opens in a tab.
function askConsent() {
  Promise.resolve()
    .then(() => chrome.action.openPopup())
    .catch(() => chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') }));
}
const loaded = (async () => {
  connectionMachine = await fetch(chrome.runtime.getURL('./connection.machine.json')).then((r) => r.json());
  state = connectionMachine.initial;
  const { consent } = await chrome.storage.local.get('consent');
  if (consent?.version === CONSENT_VERSION) state = nextState(state, 'AGREE');
  badge();
  // Without consent no group is adopted; an interrupted withdrawal is finished instead.
  if (agreed()) await bridge.load();
  else await bridge.withdraw();
})();

// One consent change at a time. Written here so a closing popup cannot drop it.
let changing = loaded;
const change = (fn) => (changing = changing.catch(() => {}).then(fn));
const agree = () => change(async () => {
  if (agreed()) return;
  await chrome.storage.local.set({ consent: { version: CONSENT_VERSION, consentedAt: new Date().toISOString() } });
  await bridge.load();
  state = nextState(state, 'AGREE');
  badge();
  connect();
});
const withdraw = () => change(async () => {
  state = nextState(state, 'WITHDRAW');
  await chrome.storage.local.remove('consent');
  clearTimeout(retry);
  const old = port;
  port = null;
  old?.disconnect(); // Chrome reports no onDisconnect to the side that disconnects
  failures = 0;
  error = '';
  badge();
  await bridge.reset();
  await bridge.withdraw();
});

function connect() {
  clearTimeout(retry);
  if (!agreed() || port) return;
  state = nextState(state, 'CONNECT');
  const mine = chrome.runtime.connectNative(HOST);
  port = mine;
  const join = joiner();
  mine.onMessage.addListener((frame) => {
    const message = join(frame);
    if (message) loaded.then(() => port === mine && onHost(message));
  });
  mine.onDisconnect.addListener(() => {
    error = chrome.runtime.lastError?.message ?? '';
    if (port !== mine) return;
    port = null;
    state = nextState(state, /not found|forbidden/i.test(error) ? 'HOST_MISSING' : 'DISCONNECT');
    bridge.reset();
    retry = setTimeout(connect, BACKOFF[Math.min(failures++, BACKOFF.length - 1)] * 1000);
  });
}

function onHost(message) {
  switch (message.t) {
    case 'hello':
      if (message.protocolVersion !== PROTOCOL) {
        state = nextState(state, 'PROTOCOL_MISMATCH');
        const old = port;
        port = null;
        old?.disconnect();
      } else failures = 0;
      return;
    case 'state':
      state = nextState(state, HOST_STATE_EVENT[message.state]);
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
      if (message.t === 'agree') await agree();
      if (message.t === 'withdraw') await withdraw();
      if (message.t === 'toggle') await toggle(message.tabId);
      if (message.t === 'claim') send({ t: 'claim' });
      if (message.t === 'status') connect();
    } catch (e) { failed = e.message; }
    respond({
      state: state === 'ready' && bridge.clientCount ? 'serving' : state,
      origin: bridge.originOf(message.tabId), error: failed || bridge.reasonOf(message.tabId) || error,
    });
  });
  return true;
});
loaded.then(connect);
