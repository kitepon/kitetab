const ENDPOINT = "ws://127.0.0.1:32245";
let ws;
let retry;
let heartbeat;
const consoleEntries = new Map();
const networkEntries = new Map();
const requestIndex = new Map();
const debuggerStates = new Map(); // tabId -> machine state (omitted when "detached")
const attachedTokens = new Map(); // tabId -> token of the current attach
let debuggerMachine;
let debuggerMachineLoading;
function debuggerState(tabId) {
  return debuggerStates.get(tabId) ?? debuggerMachine?.initial ?? "detached";
}
function transitionDebugger(tabId, event) {
  const current = debuggerState(tabId);
  const next = debuggerMachine?.states[current]?.on?.[event]?.target ?? current;
  if (next === "detached") debuggerStates.delete(tabId);
  else debuggerStates.set(tabId, next);
  if (next !== "attached") attachedTokens.delete(tabId);
  return next;
}
function loadDebuggerMachine() {
  if (debuggerMachine) return Promise.resolve(debuggerMachine);
  if (!debuggerMachineLoading) {
    debuggerMachineLoading = fetch(chrome.runtime.getURL("./bridge-debugger.machine.json"))
      .then(response => response.json())
      .then(machine => {
        debuggerMachine = machine;
        return machine;
      })
      .catch(error => {
        debuggerMachineLoading = undefined;
        throw error;
      });
  }
  return debuggerMachineLoading;
}
// Paged reads use "<epoch>:<seq>" cursors: the epoch tells a cursor from an earlier worker apart.
const workerEpoch = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
let lastSeq = 0;
const seqOf = new WeakMap(); // record -> seq, kept outside the records so replies do not change
const lost = new Map(); // tabId -> highest seq of each stream that can no longer be read
const WEBSOCKET = e => e.method.startsWith("Network.webSocket");
const EVENTSOURCE = e => e.method === "Network.eventSourceMessageReceived";
function markLost(tabId, stream, records, match = () => true) {
  const last = records.findLast(match);
  if (last) lost.set(tabId, { ...lost.get(tabId), [stream]: seqOf.get(last) });
}
const NETWORK_STREAMS = [["websocket", WEBSOCKET], ["eventsource", EVENTSOURCE]];
function markLostRecords(map, id, records) {
  if (map === consoleEntries) markLost(id, "console", records);
  else for (const [stream, match] of NETWORK_STREAMS) markLost(id, stream, records, match);
}
function push(map, id, value, max = 2000) {
  const a = map.get(id) || [], record = { ts: Date.now(), ...value };
  seqOf.set(record, ++lastSeq); a.push(record);
  if (a.length > max) markLostRecords(map, id, a.splice(0, a.length - max));
  map.set(id, a);
}
// A clear that drops records of a stream it did not return loses them; otherwise everything up to the clear was delivered.
// A limited clear also keeps an eviction nobody has been told of: its bare-array reply cannot report it.
function clearNetwork(id, returned, limited) {
  const all = networkEntries.get(id) || [], unreturned = all.slice(0, all.length - returned);
  for (const [stream, match] of NETWORK_STREAMS) {
    const marks = lost.get(id) || {}, key = `${stream}Cleared`;
    const priorLoss = (marks[stream] ?? 0) > (marks[key] ?? 0);
    // "lost" covers records the ring evicted earlier, which may leave none of the stream to name here.
    const mark = unreturned.some(match) || (limited && priorLoss) ? stream : key;
    const seq = Math.max(marks[mark] ?? 0, mark === key ? marks[stream] ?? 0 : 0, seqOf.get(all.findLast(match)) ?? 0);
    if (seq) lost.set(id, { ...marks, [mark]: seq });
  }
  networkEntries.set(id, []);
}
// An updated request moves to the end, so a paged read returns it again with its outcome.
function indexRequest(tabId, requestId, record) {
  const m = requestIndex.get(tabId) || new Map();
  seqOf.set(record, ++lastSeq); m.delete(requestId); m.set(requestId, record); requestIndex.set(tabId, m);
}
function shortUrl(url) {
  if (!/^data:/i.test(url)) return url;
  const comma = url.indexOf(",");
  return `${url.slice(0, comma < 0 || comma > 127 ? 128 : comma + 1)}... (${url.length} chars)`;
}
// The MCP SDK drops the connection when one message passes 10 MiB, so replies stay well below it.
const REPLY_LIMIT = 4 * 1024 * 1024;
const utf8 = new TextEncoder();
// Bytes a value takes inside the MCP message: its JSON, escaped once more as a string.
const wireBytes = v => utf8.encode(JSON.stringify(JSON.stringify(v))).length;
// Copies with long strings shortened; the stored record is never changed.
function cut(value) {
  if (typeof value === "string") {
    if (value.length <= 65536) return value;
    return `${value.slice(0, 65536).replace(/[\uD800-\uDBFF]$/, "")}... (${value.length} chars)`;
  }
  if (Array.isArray(value)) return value.map(cut);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cut(v)]));
  return value;
}
function fit(entry) {
  const bytes = wireBytes(entry);
  if (bytes <= REPLY_LIMIT) return { entry, bytes, shortened: false };
  let small = { ...cut(entry), truncated: true };
  if (wireBytes(small) > REPLY_LIMIT) {
    const { ts, startedAt, method, type, status, failed, canceled } = entry;
    small = { ts, startedAt, method, requestId: entry.requestId ?? entry.params?.requestId, type, status, failed, canceled, truncated: true };
  }
  return { entry: small, bytes: wireBytes(small), shortened: true };
}
// A bare array only when every record is in it, whole; otherwise an oldest-first page and a cursor.
// consumed is the stored records the reply covers. deliveredSeq is what a clearing read already returned.
function read(records, p, droppedSeq = 0, redact = v => v, deliveredSeq = 0) {
  const paged = p.after !== undefined || p.limit !== undefined;
  let after = 0, stale = false;
  if (p.after !== undefined) {
    const match = /^([0-9a-z]+):(\d+)$/.exec(p.after);
    if (!match) throw new Error('Invalid after cursor: pass the "next" value of an earlier reply');
    stale = match[1] !== workerEpoch;
    if (!stale) after = Number(match[2]);
  }
  const wanted = records.filter(r => seqOf.get(r) > after).slice(0, p.limit);
  const entries = [];
  let bytes = 0, shortened = false;
  for (const record of wanted) {
    const item = fit(redact(record));
    if (entries.length && bytes + item.bytes > REPLY_LIMIT) break;
    bytes += item.bytes + 1; shortened ||= item.shortened; entries.push(item.entry);
  }
  const consumed = wanted.slice(0, entries.length);
  const gap = stale || droppedSeq > Math.max(after, deliveredSeq);
  if (!paged && !shortened && !gap && entries.length === records.length) return { reply: entries, consumed };
  const next = consumed.length ? seqOf.get(consumed[consumed.length - 1]) : Math.max(after, droppedSeq);
  return { reply: { entries, next: `${workerEpoch}:${next}`, gap }, consumed };
}
// Cleared records were delivered, not lost: only a cursor from before the clear can have missed them.
function readStream(records, p, tabId, stream, redact) {
  const marks = lost.get(tabId) || {}, cleared = marks[`${stream}Cleared`] ?? 0;
  return read(records, p, Math.max(marks[stream] ?? 0, cleared), redact, p.after === undefined ? cleared : 0);
}
function assertFits(reply, what) {
  const bytes = wireBytes(reply);
  if (bytes > REPLY_LIMIT) throw new Error(`${what} is ${bytes} bytes, over the ${REPLY_LIMIT}-byte reply limit`);
  return reply;
}
function sanitize(value, key = "") {
  // CDP repeats authentication headers in raw header strings as well as in header objects.
  const sensitive = /^(cookie|set-cookie|authorization|proxy-authorization|value|headersText|requestHeadersText|cookieLine)$/i;
  if (sensitive.test(key)) return "[REDACTED]";
  if (Array.isArray(value)) return value.map(v => sanitize(v));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, sanitize(v,k)]));
  return value;
}
// Both ends prove they hold the Host key before a request is read (docs/design.md 4.1, src/auth.ts).
const encode = text => new TextEncoder().encode(text);
const toHex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
const fromHex = text => Uint8Array.from(text.match(/../g), h => parseInt(h, 16));
async function hostKey() {
  const { key } = await (await fetch(chrome.runtime.getURL("private/host-key.json"), { cache: "no-store" })).json();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Host key is broken");
  return crypto.subtle.importKey("raw", fromHex(key), { name:"HMAC", hash:"SHA-256" }, false, ["sign", "verify"]);
}
// The answer to the Host's challenge, or null when the listener is not the owner's Host.
async function answerChallenge(msg, nonce) {
  if (msg?.type !== "challenge" || !/^[0-9a-f]{32}$/.test(msg.nonce) || !/^[0-9a-f]{64}$/.test(msg.proof)) return null;
  const key = await hostKey();
  const text = side => encode([side, "chrome-extension", nonce, msg.nonce].join("\n"));
  if (!await crypto.subtle.verify("HMAC", key, fromHex(msg.proof), text("host"))) return null;
  return toHex(await crypto.subtle.sign("HMAC", key, text("peer")));
}
let connectionMachine;
let connectionMachineLoading;
let connectionState = "idle";
function nextConnectionState(state, event) {
  return connectionMachine?.states[state]?.on?.[event]?.target ?? state;
}
function loadConnectionMachine() {
  if (connectionMachine) return Promise.resolve(connectionMachine);
  if (!connectionMachineLoading) {
    connectionMachineLoading = fetch(chrome.runtime.getURL("./bridge-connection.machine.json"))
      .then(response => response.json())
      .then(machine => {
        connectionMachine = machine;
        connectionState = machine.initial;
        return machine;
      })
      .catch(error => {
        connectionMachineLoading = undefined;
        throw error;
      });
  }
  return connectionMachineLoading;
}
async function connect() {
  clearTimeout(retry);
  if (connectionState !== "idle") return;
  const machine = await loadConnectionMachine().catch(() => null);
  if (!machine) {
    retry = setTimeout(connect, 1500);
    return;
  }
  if (connectionState !== "idle") return;
  connectionState = nextConnectionState(connectionState, "CONNECT");
  const socket = new WebSocket(ENDPOINT);
  ws = socket;
  let nonce;
  socket.onopen = () => {
    connectionState = nextConnectionState(connectionState, "OPENED");
    nonce = toHex(crypto.getRandomValues(new Uint8Array(16)));
    socket.send(JSON.stringify({ type:"hello", role:"chrome-extension", protocol:2, nonce }));
  };
  async function verify(msg) {
    // One challenge per socket; anything else before the proof ends it.
    if (connectionState !== "verifying") return socket.close();
    connectionState = nextConnectionState(connectionState, "CHALLENGE_RECEIVED");
    const proof = await answerChallenge(msg, nonce).catch(() => null);
    if (!proof || socket.readyState !== WebSocket.OPEN || ws !== socket) return socket.close();
    connectionState = nextConnectionState(connectionState, "VERIFIED");
    socket.send(JSON.stringify({ type:"auth", proof }));
    clearInterval(heartbeat);
    heartbeat = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type:"event", event:"heartbeat", data:{ ts:Date.now() } }));
    }, 20000);
  }
  socket.onmessage = async e => {
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if (connectionState !== "open") return verify(msg);
    if (msg.type !== "request") return;
    try { respond(socket, msg.id, true, await dispatch(msg.method, msg.params || {})); }
    catch (e) { respond(socket, msg.id, false, undefined, e?.message || String(e)); }
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    clearInterval(heartbeat);
    connectionState = nextConnectionState(connectionState, "CLOSED");
    retry = setTimeout(connect, 1500);
  };
  socket.onerror = () => socket.close();
}
function respond(socket, id, ok, result, error) { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id, type:"response", ok, result, error })); }

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.action.onClicked.addListener(connect);
// While the Host is down the worker goes idle and its retry timer dies with it; an alarm wakes it to reconnect.
chrome.alarms.create("reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === "reconnect") connect(); });
connect();

chrome.debugger.onDetach.addListener(source => { if (source.tabId != null) transitionDebugger(source.tabId, "DETACHED"); });
// Some Chromium builds keep the debugger attached to a discarded tab, where nothing answers: let go of it.
const detaching = new Map();
chrome.tabs.onUpdated.addListener((tabId, change) => {
  // Forgotten before the detach, so the next call loads the tab instead of using the dead attach.
  if (change.discarded !== true || debuggerState(tabId) !== "attached") return;
  transitionDebugger(tabId, "DISCARD_DETACH");
  detaching.set(tabId, chrome.debugger.detach({ tabId }).catch(() => {}).finally(() => {
    detaching.delete(tabId);
    if (debuggerState(tabId) === "detaching") transitionDebugger(tabId, "DETACH_DONE");
  }));
});
// Records live as long as their tab: detaching keeps them, closing it (by anyone) drops them.
chrome.tabs.onRemoved.addListener(tabId => {
  transitionDebugger(tabId, "DETACHED");
  for (const store of [consoleEntries, networkEntries, requestIndex, lost]) store.delete(tabId);
});
chrome.debugger.onEvent.addListener((source, method, params) => {
  const id = source.tabId; if (id == null) return;
  if (debuggerState(id) !== "attached") return;
  if (method === "Runtime.consoleAPICalled" || method === "Runtime.exceptionThrown" || method === "Log.entryAdded") push(consoleEntries, id, { method, params });
  if (method.startsWith("Network.")) push(networkEntries, id, { method, params });
  if (method === "Network.requestWillBeSent") {
    indexRequest(id, params.requestId, { requestId:params.requestId, url:shortUrl(params.request.url), method:params.request.method, type:params.type, startedAt:params.timestamp });
  }
  if (method === "Network.responseReceived") {
    const r = requestIndex.get(id)?.get(params.requestId) || { requestId:params.requestId };
    Object.assign(r,{url:shortUrl(params.response.url),status:params.response.status,statusText:params.response.statusText,mimeType:params.response.mimeType,type:params.type,remoteIPAddress:params.response.remoteIPAddress}); indexRequest(id, params.requestId, r);
  }
  if (method === "Network.loadingFailed") {
    const r = requestIndex.get(id)?.get(params.requestId) || { requestId:params.requestId };
    Object.assign(r,{failed:true,errorText:params.errorText,canceled:params.canceled}); indexRequest(id, params.requestId, r);
  }
});

// Up to 50 waits of 100 ms (5 s), with a last read after the final wait.
async function loaded(tabId) {
  for (let i = 0; ; i++) {
    const tab = await chrome.tabs.get(tabId);
    const complete = !tab.discarded && tab.status === "complete" && !tab.pendingUrl;
    if (complete || i === 50) return { tab, complete };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
const attaching = new Map();
// Calls arriving together on one tab share the attach; a second chrome.debugger.attach would be refused.
function ensureAttached(tabId) {
  if (!attaching.has(tabId)) {
    if (debuggerState(tabId) === "attached") return Promise.resolve();
    attaching.set(tabId, (async () => {
      await loadDebuggerMachine();
      // An attach racing that detach would be refused or dropped.
      await detaching.get(tabId);
      transitionDebugger(tabId, "ATTACH_START");
      // A discarded tab has no renderer to answer a domain enable, so load it first; it is not activated.
      const tab = await chrome.tabs.get(tabId);
      if (tab.discarded || tab.status === "unloaded") { await chrome.tabs.reload(tabId); await loaded(tabId); }
      await chrome.debugger.attach({ tabId }, "1.3");
      attachedTokens.set(tabId, {});
      transitionDebugger(tabId, "ATTACH_OK");
      await Promise.all(["Runtime.enable","Log.enable","Network.enable"].map(m => chrome.debugger.sendCommand({ tabId }, m)));
    })().catch(error => {
      if (debuggerState(tabId) === "attaching") transitionDebugger(tabId, "ATTACH_FAILED");
      throw error;
    }).finally(() => attaching.delete(tabId)));
  }
  return attaching.get(tabId);
}
function assertExternalPageUrl(rawUrl, { allowBlank = false } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) throw new Error("A non-empty URL is required");
  const trimmed = rawUrl.trim();
  if (allowBlank && trimmed === "about:blank") return "about:blank";
  let parsed;
  try { parsed = new URL(trimmed); } catch { throw new Error("Invalid URL"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol for page operations: ${parsed.protocol}`);
  }
  return parsed.href;
}
async function assertOperableTab(tabId, { allowBlank = false } = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab || tab.incognito) throw new Error("Page operations are not allowed on incognito tabs");
  const current = tab.url || tab.pendingUrl || "";
  if (allowBlank && (current === "" || current === "about:blank")) return tab;
  let parsed;
  try { parsed = new URL(current); } catch { throw new Error("Target tab does not have an operable HTTP(S) URL"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Page operations are refused on ${parsed.protocol} tabs`);
  }
  return tab;
}
async function selectNormalWindow() {
  if (chrome.extension.inIncognitoContext) throw new Error("KiteTab MCP Bridge is running in an incognito profile");
  const windows = (await chrome.windows.getAll({ windowTypes:["normal"] })).filter(w => !w.incognito);
  const last = windows.length ? await chrome.windows.getLastFocused({ windowTypes:["normal"] }) : null;
  const target = last && !last.incognito && windows.some(w => w.id === last.id)
    ? last : windows.length === 1 ? windows[0] : null;
  if (windows.length && !target) throw new Error("The Bridge profile has multiple Chrome windows and no unique last-focused normal window");
  return target;
}
async function isolatedPageEvaluate(tabId, expression, accepts = () => true) {
  await ensureAttached(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Page.enable");
  const { frameTree } = await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree");
  if (typeof frameTree?.frame?.id !== "string" || !frameTree.frame.id) throw new Error("No top frame available");
  if (!accepts(frameTree)) return false;
  const { executionContextId } = await chrome.debugger.sendCommand({ tabId }, "Page.createIsolatedWorld", {
    frameId:frameTree.frame.id, worldName:"kitetab-mcp-page",
  });
  if (!Number.isInteger(executionContextId) || executionContextId <= 0) throw new Error("Failed to create isolated page context");
  const evaluated = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
    expression, contextId:executionContextId, returnByValue:true, awaitPromise:true,
  });
  if (evaluated?.exceptionDetails) {
    throw new Error(evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text || "Page operation failed");
  }
  return evaluated?.result?.value;
}
// Whether a frame of another process exists: re-enabling auto-attach announces each one, closed shadow roots included.
async function hasRemoteFrame(tabId) {
  let found = false;
  const listen = (source, method, params) => {
    if (source.tabId === tabId && method === "Target.attachedToTarget" && params.targetInfo.type === "iframe") found = true;
  };
  const autoAttach = on => chrome.debugger.sendCommand({ tabId }, "Target.setAutoAttach", { autoAttach:on, waitForDebuggerOnStart:false, flatten:true });
  // Listening starts before this call's own "off", so an "on" sent by a concurrent call is heard too.
  chrome.debugger.onEvent.addListener(listen);
  try {
    await autoAttach(false);
    await autoAttach(true);
    return found;
  } finally {
    chrome.debugger.onEvent.removeListener(listen);
    await autoAttach(false).catch(() => {});
  }
}
// A plugin frame (PDF) is not announced as a target but is in the frame tree with its own type.
const htmlFramesOnly = tree => tree.frame.mimeType === "text/html" && (tree.childFrames || []).every(htmlFramesOnly);
// Whether input arrives without a frame first (docs/design.md 4.2). Asked at every call; anything unsure is "no".
async function paintedForInput(tabId, pointer) {
  try {
    if (pointer && await hasRemoteFrame(tabId)) return false;
    return await isolatedPageEvaluate(tabId, 'performance.getEntriesByType("paint").some(e => e.name === "first-paint")', htmlFramesOnly) === true;
  } catch { return false; }
}
// In Google Chrome a tab loaded again after a discard has no view until it is shown: it never draws or takes input.
async function assertDrawable(tabId) {
  if ((await chrome.tabs.get(tabId)).width === 0) throw new Error("Chrome discarded this tab and it has not been shown since, so it cannot draw or take input: call tab_activate on it first");
}
// Drawing a frame can make Chrome load a PDF viewer into the tab, and Chrome then drops the debugger (docs/design.md 4.2).
// A capture changes nothing in the page, so it is taken once more on a new attach.
async function captureFrame(tabId, params) {
  const take = () => chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", params);
  const session = attachedTokens.get(tabId);
  try { return await take(); }
  catch (error) {
    if (!/Detached while handling command|Debugger is not attached/i.test(error?.message)) throw error;
    // A sibling capture may have attached again already; only the dropped attach is forgotten.
    if (attachedTokens.get(tabId) === session) transitionDebugger(tabId, "DETACHED");
    await ensureAttached(tabId);
    await assertDrawable(tabId);
    return take();
  }
}
// A background tab draws no frames on its own: wheel input waits for one, and a tab never painted drops clicks and keys.
async function inputWithFrames(tabId, send, { painted = false, frameAfter = false } = {}) {
  const frame = () => chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", { format:"jpeg", quality:1 });
  if (!painted) await captureFrame(tabId, { format:"jpeg", quality:1 });
  let done = false;
  const sent = send().finally(() => { done = true; });
  // Frames are raced against the input: one that never comes (an open dialog) must not hold the call.
  for (let i = 0; i < 5 && !done; i++) {
    await Promise.race([sent, new Promise(resolve => setTimeout(resolve, 50))]);
    if (!done) await Promise.race([sent, frame().catch(() => {})]);
  }
  await sent;
  // A wheel is answered before the page has scrolled, so one more frame applies it. The limit covers a dialog opened meanwhile.
  if (frameAfter) await Promise.race([frame().catch(() => {}), new Promise(resolve => setTimeout(resolve, 1000))]);
}
function snapshotDomProjection(maxTextLength, maxInteractive) {
  const visible = node => !!node && !node.closest('[hidden], [aria-hidden="true"]') &&
    (typeof node.getClientRects !== "function" || node.getClientRects().length > 0);
  const cssEscape = value => typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value) : String(value).replace(/[^A-Za-z0-9_-]/g, "\\$&");
  // Every returned selector must be valid CSS that resolves to exactly this element.
  const quoted = value => `"${String(value).replace(/["\\]/g, "\\$&").replace(/[\n\r\f]/g, c => `\\${c.charCodeAt(0).toString(16)} `)}"`;
  const unique = selector => document.querySelectorAll(selector).length === 1;
  const buildSelector = el => {
    const testId = el.getAttribute("data-testid");
    const name = el.getAttribute("name");
    const short = [el.id && `#${cssEscape(el.id)}`, testId && `[data-testid=${quoted(testId)}]`,
      name && `${cssEscape(el.localName)}[name=${quoted(name)}]`].find(selector => selector && unique(selector));
    if (short) return short;
    const path = [];
    for (let node = el; node; node = node.parentElement) {
      if (node !== el && node.id && unique(`#${cssEscape(node.id)}`)) { path.unshift(`#${cssEscape(node.id)}`); break; }
      let nth = 1;
      for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) if (prev.localName === node.localName) nth++;
      const tag = cssEscape(node.localName);
      path.unshift(node.parentElement ? `${tag}:nth-of-type(${nth})` : tag);
    }
    return path.join(" > ");
  };
  const nodes = [...document.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="menuitem"]')];
  const interactive = [];
  for (const el of nodes) {
    if (!visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const inputType = (el.getAttribute("type") || "").toLowerCase();
    const isPassword = tag === "input" && inputType === "password";
    const rawLabel = isPassword
      ? (el.getAttribute("aria-label") || el.getAttribute("placeholder") || "[REDACTED]")
      : (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "");
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { x:0, y:0, width:0, height:0 };
    interactive.push({
      index:interactive.length,
      tag,
      type:inputType,
      role:el.getAttribute("role") || "",
      text:String(rawLabel).trim().slice(0, 120),
      value:isPassword ? "[REDACTED]" : undefined,
      selector:buildSelector(el),
      id:el.id || "",
      name:el.getAttribute("name") || "",
      href:tag === "a" ? (el.getAttribute("href") || "") : "",
      disabled:Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
      rect:{ x:Math.round(rect.x), y:Math.round(rect.y), width:Math.round(rect.width), height:Math.round(rect.height) },
    });
    if (interactive.length >= maxInteractive) break;
  }
  const bodyText = typeof document.body?.innerText === "string" ? document.body.innerText : (document.body?.textContent || "");
  return {
    url:location.href,
    title:document.title || "",
    text:bodyText.slice(0, maxTextLength),
    interactive,
  };
}
// Named keys page.interact can press: virtual key code, plus the text Chrome needs to act on the key. No modifiers.
const NAMED_KEYS = {
  Backspace:{ vk:8 }, Tab:{ vk:9 }, Enter:{ vk:13, text:"\r" }, Escape:{ vk:27 }, " ":{ vk:32, text:" ", code:"Space" },
  PageUp:{ vk:33 }, PageDown:{ vk:34 }, End:{ vk:35 }, Home:{ vk:36 },
  ArrowLeft:{ vk:37 }, ArrowUp:{ vk:38 }, ArrowRight:{ vk:39 }, ArrowDown:{ vk:40 }, Insert:{ vk:45 }, Delete:{ vk:46 },
  ...Object.fromEntries(Array.from({ length:12 }, (_, i) => [`F${i + 1}`, { vk:112 + i }])),
};
function keyStroke(name) {
  const key = name === "Space" ? " " : name;
  if (Object.hasOwn(NAMED_KEYS, key)) {
    const { vk, text, code = key } = NAMED_KEYS[key];
    return { key, code, windowsVirtualKeyCode:vk, text };
  }
  // One printable character: a single code point that is not a control code or a lone surrogate.
  if ([...key].length !== 1 || /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(key)) {
    throw new Error(`Unknown key: ${name}. Use a single printable character or one of: Space, ${Object.keys(NAMED_KEYS).filter(k => k !== " ").join(", ")}`);
  }
  return { key, windowsVirtualKeyCode:/^[A-Za-z0-9]$/.test(key) ? key.toUpperCase().charCodeAt(0) : 0, text:key };
}
async function dispatch(method, p) {
  switch (method) {
    case "tabs.list": return (await chrome.tabs.query({})).map(t => ({ id:t.id, title:t.title, url:t.url, active:t.active, windowId:t.windowId, incognito:Boolean(t.incognito) }));
    case "tabs.activate": await chrome.tabs.update(p.tabId, { active:true }); return { ok:true };
    case "tabs.open": {
      const url = assertExternalPageUrl(p.url ?? "about:blank", { allowBlank:true });
      const active = Boolean(p.active);
      const target = await selectNormalWindow();
      let tab;
      if (target) {
        tab = await chrome.tabs.create({ windowId:target.id, url, active });
      } else {
        const created = await chrome.windows.create({ url, focused:active, incognito:false });
        const matches = await chrome.tabs.query({ windowId:created.id });
        tab = matches[0];
      }
      if (!tab || !Number.isInteger(tab.id)) throw new Error("Chrome did not return a tab ID for tabs.open");
      return { tabId:tab.id, windowId:tab.windowId, url:tab.url || url, title:tab.title || "", active:Boolean(tab.active) };
    }
    case "tabs.close": {
      await assertOperableTab(p.tabId, { allowBlank:true });
      if (debuggerState(p.tabId) === "attached") {
        try { await chrome.debugger.detach({ tabId:p.tabId }); } catch {}
        transitionDebugger(p.tabId, "DETACHED");
      }
      consoleEntries.delete(p.tabId);
      networkEntries.delete(p.tabId);
      requestIndex.delete(p.tabId);
      lost.delete(p.tabId);
      await chrome.tabs.remove(p.tabId);
      return { closed:true, tabId:p.tabId };
    }
    case "page.navigate": {
      const url = assertExternalPageUrl(p.url, { allowBlank:false });
      await assertOperableTab(p.tabId, { allowBlank:true });
      await ensureAttached(p.tabId);
      await chrome.debugger.sendCommand({ tabId:p.tabId }, "Page.enable");
      const nav = await chrome.debugger.sendCommand({ tabId:p.tabId }, "Page.navigate", { url });
      if (nav?.errorText) throw new Error(`Navigation failed: ${nav.errorText}`);
      let current = await chrome.tabs.get(p.tabId);
      let loadState = "not-waited";
      if (p.waitUntilComplete !== false) {
        const { tab, complete } = await loaded(p.tabId);
        current = tab; loadState = complete ? "complete" : "timeout";
      }
      return { tabId:p.tabId, url:current.url || url, title:current.title || "", frameId:nav?.frameId ?? null, loadState };
    }
    case "page.snapshot": {
      await assertOperableTab(p.tabId, { allowBlank:true });
      const maxText = Number.isInteger(p.maxTextLength) ? Math.min(50000, Math.max(200, p.maxTextLength)) : 12000;
      const maxItems = Number.isInteger(p.maxInteractive) ? Math.min(200, Math.max(1, p.maxInteractive)) : 80;
      const snap = await isolatedPageEvaluate(p.tabId, `(${snapshotDomProjection.toString()})(${maxText}, ${maxItems})`);
      return { tabId:p.tabId, ...(snap || { url:"", title:"", text:"", interactive:[] }) };
    }
    case "page.interact": {
      await assertOperableTab(p.tabId, { allowBlank:false });
      await ensureAttached(p.tabId);
      // Before the selector: a refused call leaves the page untouched.
      await assertDrawable(p.tabId);
      let point = typeof p.x === "number" && typeof p.y === "number" ? { x:p.x, y:p.y } : null;
      if (typeof p.selector === "string" && p.selector.trim()) {
        const resolved = await isolatedPageEvaluate(p.tabId, `(() => {
          const el = document.querySelector(${JSON.stringify(p.selector)});
          if (!el) throw new Error("Selector not found: " + ${JSON.stringify(p.selector)});
          if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block:"center", inline:"center" });
          if (typeof el.focus === "function") el.focus();
          if (${Boolean(p.clear)} && ("value" in el)) {
            el.value = "";
            el.dispatchEvent(new Event("input", { bubbles:true }));
          }
          const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { left:0, top:0, width:0, height:0 };
          return { x:Math.round(r.left + r.width / 2), y:Math.round(r.top + r.height / 2) };
        })()`);
        if (resolved && typeof resolved.x === "number" && typeof resolved.y === "number") point = resolved;
      }
      const cdp = (method, params) => chrome.debugger.sendCommand({ tabId:p.tabId }, method, params);
      // An unknown key fails before anything is sent to the page.
      const stroke = p.action === "press" ? keyStroke(typeof p.key === "string" && p.key ? p.key : "Enter") : null;
      const painted = await paintedForInput(p.tabId, p.action === "click" || p.action === "scroll");
      await inputWithFrames(p.tabId, async () => {
        if (p.action === "click") {
          if (!point) throw new Error("page_interact click requires either selector or (x, y) coordinates");
          await cdp("Input.dispatchMouseEvent", { type:"mousePressed", x:point.x, y:point.y, button:"left", clickCount:1 });
          await cdp("Input.dispatchMouseEvent", { type:"mouseReleased", x:point.x, y:point.y, button:"left", clickCount:1 });
        } else if (p.action === "type") {
          if (typeof p.text !== "string") throw new Error("page_interact type requires text");
          await cdp("Input.insertText", { text:p.text });
        } else if (p.action === "press") {
          const { text, ...key } = stroke;
          // Text goes on keyDown only; on keyUp it would insert the character twice.
          await cdp("Input.dispatchKeyEvent", { ...key, ...(text ? { type:"keyDown", text, unmodifiedText:text } : { type:"rawKeyDown" }) });
          await cdp("Input.dispatchKeyEvent", { ...key, type:"keyUp" });
        } else if (p.action === "scroll") {
          const x = point?.x ?? 400, y = point?.y ?? 300;
          await cdp("Input.dispatchMouseEvent", {
            type:"mouseWheel", x, y, deltaX:typeof p.deltaX === "number" ? p.deltaX : 0, deltaY:typeof p.deltaY === "number" ? p.deltaY : 300,
          });
        } else {
          throw new Error(`Unsupported page_interact action: ${p.action}`);
        }
      }, { painted, frameAfter:p.action === "scroll" });
      return { ok:true, tabId:p.tabId, action:p.action };
    }
    case "page.screenshot": {
      await assertOperableTab(p.tabId, { allowBlank:false });
      await ensureAttached(p.tabId);
      await assertDrawable(p.tabId);
      const format = ["jpeg", "png", "webp"].includes(p.format) ? p.format : "jpeg";
      const quality = format === "png" ? undefined : (Number.isInteger(p.quality) ? Math.min(100, Math.max(1, p.quality)) : 75);
      const shot = await captureFrame(p.tabId, {
        format,
        ...(quality !== undefined ? { quality } : {}),
        ...(p.fullPage === true ? { captureBeyondViewport:true } : {}),
      });
      return { tabId:p.tabId, mime:`image/${format}`, base64:shot?.data ?? "" };
    }
    case "devtools.attach": await ensureAttached(p.tabId); return { attached:true, tabId:p.tabId };
    case "devtools.detach": if (debuggerState(p.tabId) === "attached") await chrome.debugger.detach({tabId:p.tabId}); transitionDebugger(p.tabId, "DETACHED"); return { attached:false };
    case "devtools.consoleRead": {
      if (p.clear === true && (p.after !== undefined || p.limit !== undefined)) throw new Error("clear cannot be combined with after or limit: unread entries would be discarded");
      const stored = consoleEntries.get(p.tabId)||[];
      const { reply, consumed } = readStream(stored, p, p.tabId, "console");
      // Only what this reply returns is removed; a split read is continued by clearing again.
      if (p.clear) markLost(p.tabId, "consoleCleared", stored.splice(0, consumed.length));
      return reply;
    }
    case "devtools.networkRead": { const v = networkEntries.get(p.tabId)||[]; const limited = p.limit !== undefined; const out = sanitize(limited ? v.slice(-p.limit) : v);
      assertFits(out, "network_read reply (nothing was cleared; pass a smaller limit, or use websocket_messages, eventsource_messages or network_requests, which return pages)");
      if(p.clear) clearNetwork(p.tabId, out.length, limited); return out; }
    case "network.requests": { const all=[...(requestIndex.get(p.tabId)?.values()||[])]; return read(all.filter(r => !p.failuresOnly || r.failed || (r.status>=400)), p, 0, sanitize).reply; }
    case "network.responseBody": { await ensureAttached(p.tabId); const body=await chrome.debugger.sendCommand({tabId:p.tabId},"Network.getResponseBody",{requestId:p.requestId}); return assertFits({requestId:p.requestId,base64Encoded:body.base64Encoded,body:body.body}, `Response body of request ${p.requestId} (not returned; read a slice in the page with runtime_evaluate)`); }
    case "network.webSocket": return readStream((networkEntries.get(p.tabId)||[]).filter(WEBSOCKET), p, p.tabId, "websocket", sanitize).reply;
    case "network.eventSource": return readStream((networkEntries.get(p.tabId)||[]).filter(EVENTSOURCE), p, p.tabId, "eventsource", sanitize).reply;
    case "devtools.evaluate": await ensureAttached(p.tabId); return chrome.debugger.sendCommand({tabId:p.tabId}, "Runtime.evaluate", { expression:p.expression, awaitPromise:p.awaitPromise??true, returnByValue:p.returnByValue??true });
    case "devtools.reload": await ensureAttached(p.tabId); await chrome.debugger.sendCommand({tabId:p.tabId}, "Page.reload", {ignoreCache:p.ignoreCache??false}); return {reloading:true};
    case "extensions.list": return chrome.management.getAll();
    case "extensions.get": return chrome.management.get(p.id);
    case "extensions.capabilities": {
      const hash = async path => {
        const bytes = await (await fetch(chrome.runtime.getURL(path))).arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
      };
      // getURL reads the files on disk, which change before the running worker is reloaded; the in-memory manifest does not.
      return { preparePage:true, reloadSelf:true, sourceHash:await hash("service-worker.js"), manifestHash:await hash("manifest.json"), runningVersion:chrome.runtime.getManifest().version };
    }
    case "extensions.reloadSelf": {
      // Answer first; the reload ends this worker and its Host connection.
      setTimeout(() => chrome.runtime.reload(), 200);
      return { reloading:true };
    }
    case "extensions.preparePage": {
      const target = await selectNormalWindow();
      const token = crypto.randomUUID();
      const url = `chrome://extensions/?kitetab=${token}`;
      let windowId, tab;
      if (target) {
        windowId = target.id;
        tab = await chrome.tabs.create({ windowId, url, active:true });
      } else {
        const created = await chrome.windows.create({ url, focused:true, incognito:false });
        windowId = created.id;
        const matches = await chrome.tabs.query({ windowId, active:true });
        if (matches.length !== 1) throw new Error("Chrome did not return one extension management tab");
        tab = matches[0];
      }
      if (windowId == null) throw new Error("Chrome did not return a normal window for extension management");
      if (tab.id == null) throw new Error("Chrome did not return the extension management tab ID");
      try { await chrome.windows.update(windowId, { focused:true }); }
      catch (error) { await chrome.tabs.remove(tab.id); throw error; }
      return { token, tabId:tab.id };
    }
    case "extensions.setEnabled": await chrome.management.setEnabled(p.id,p.enabled); return chrome.management.get(p.id);
    case "extensions.uninstall": await chrome.management.uninstall(p.id,{showConfirmDialog:true}); return {requested:true};
    case "settings.contentGet": { const api=chrome.contentSettings[p.kind]; if(!api) throw new Error(`Unsupported setting: ${p.kind}`); return api.get({primaryUrl:p.primaryUrl}); }
    case "settings.contentSet": { const api=chrome.contentSettings[p.kind]; if(!api) throw new Error(`Unsupported setting: ${p.kind}`); await api.set({primaryPattern:p.primaryPattern,setting:p.setting}); return {ok:true}; }
    default: throw new Error(`Unknown method: ${method}`);
  }
}
