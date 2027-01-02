import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { parseHTML } from "linkedom";

const source = readFileSync(resolve("extension/service-worker.js"), "utf8");
const machine = JSON.parse(readFileSync(resolve("extension/bridge-connection.machine.json"), "utf8"));
const debuggerMachine = JSON.parse(readFileSync(resolve("extension/bridge-debugger.machine.json"), "utf8"));

function createBridgeFixture({ tabs = [], windows = [{ id: 1, incognito: false }], last = { id: 1, incognito: false }, incognito = false, domHtml = "" } = {}) {
  const cdpCalls = [];
  const reloads = [];
  const tabMap = new Map(tabs.map(t => [t.id, { ...t }]));
  let nextTabId = 50;
  const listener = { addListener() {} };
  const events = {};
  const capture = name => ({ addListener: fn => { events[name] = fn; } });
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = FakeWebSocket.CONNECTING;
  }

  const chrome = {
    runtime: { onStartup: listener, onInstalled: listener, getURL: path => path },
    action: { onClicked: listener },
    alarms: { create() {}, onAlarm: listener },
    extension: { inIncognitoContext: incognito },
    windows: {
      async getAll() { return windows; },
      async getLastFocused() { return last; },
      async create(opts) { return { id: 9, ...opts }; },
      async update() {},
    },
    tabs: {
      async get(id) {
        const t = tabMap.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        return { ...t };
      },
      async query(q) {
        return [...tabMap.values()].filter(t => q?.windowId == null || t.windowId === q.windowId);
      },
      async create(opts) {
        const created = { id: nextTabId++, windowId: opts.windowId ?? 1, url: opts.url, title: opts.url, active: Boolean(opts.active), status: "complete", incognito: false };
        tabMap.set(created.id, created);
        return created;
      },
      async update(id, opts) {
        const t = tabMap.get(id);
        if (t) Object.assign(t, opts);
        return t;
      },
      async remove(id) { tabMap.delete(id); },
      async reload(id) { reloads.push(id); Object.assign(tabMap.get(id), { discarded: false, status: "complete" }); },
      onRemoved: capture("removed"),
      onUpdated: capture("updated"),
    },
    debugger: {
      onDetach: capture("detach"),
      onEvent: capture("event"),
      async attach() {},
      async detach() {},
      async sendCommand({ tabId }, method, params = {}) {
        cdpCalls.push({ tabId, method, params });
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main-frame" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 77 };
        if (method === "Page.navigate") {
          const t = tabMap.get(tabId);
          if (t) { t.url = params.url; t.status = "complete"; }
          return { frameId: "main-frame" };
        }
        if (method === "Page.captureScreenshot") return { data: "c2NyZWVuc2hvdA==" };
        if (method === "Network.getResponseBody") return { body: "b".repeat(Number(params.requestId)), base64Encoded: false };
        if (method === "Runtime.evaluate") {
          const { document, window } = parseHTML(domHtml || '<!doctype html><html><head><title>Fixture</title></head><body><button id="login-btn">Sign in</button><input name="pw" type="password" value="super-secret-pw" placeholder="Password"></body></html>');
          for (const el of document.querySelectorAll("*")) {
            el.getClientRects = () => [{ width: 80, height: 24 }];
            el.getBoundingClientRect = () => ({ x: 10, y: 20, left: 10, top: 20, width: 80, height: 24 });
          }
          const evalCtx = { document, location: { href: tabMap.get(tabId)?.url || "https://example.com/" }, Event: window.Event, CSS: { escape: s => s } };
          const value = vm.runInNewContext(params.expression, evalCtx);
          return { result: { value } };
        }
        return {};
      },
    },
  };

  const context = {
    URL,
    TextEncoder,
    chrome,
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
    fetch: async url => ({ json: async () => url.endsWith("bridge-debugger.machine.json") ? debuggerMachine : machine }),
    WebSocket: FakeWebSocket,
    clearTimeout() {},
    clearInterval() {},
    setTimeout(fn) { fn(); },
    setInterval() {},
    console,
  };
  vm.runInNewContext(source, context);
  return { dispatch: (m, p) => context.dispatch(m, p), cdpCalls, tabMap, events, reloads, chrome };
}

test("tabs.open opens background HTTP(S) tabs and refuses chrome:// or file:// URLs", async () => {
  const fx = createBridgeFixture();
  const opened = await fx.dispatch("tabs.open", { url: "https://example.com/app" });
  assert.equal(opened.url, "https://example.com/app");
  assert.equal(opened.active, false);

  await assert.rejects(fx.dispatch("tabs.open", { url: "chrome://extensions" }), /Unsupported URL protocol/);
  await assert.rejects(fx.dispatch("tabs.open", { url: "file:///etc/passwd" }), /Unsupported URL protocol/);
});

test("page.navigate, page.snapshot, page.interact, page.screenshot, and tabs.close enforce HTTP(S) boundaries and redact password values", async () => {
  const fx = createBridgeFixture({
    tabs: [
      { id: 10, windowId: 1, url: "about:blank", title: "Blank", status: "complete", incognito: false },
      { id: 11, windowId: 1, url: "chrome://settings/passwords", title: "Passwords", status: "complete", incognito: false },
    ],
  });

  // Refuses operating on internal chrome:// tabs
  await assert.rejects(fx.dispatch("page.snapshot", { tabId: 11 }), /refused on chrome: tabs/);
  await assert.rejects(fx.dispatch("page.screenshot", { tabId: 11 }), /refused on chrome: tabs/);
  await assert.rejects(fx.dispatch("tabs.close", { tabId: 11 }), /refused on chrome: tabs/);

  // Navigates about:blank -> https://example.com/login
  const nav = await fx.dispatch("page.navigate", { tabId: 10, url: "https://example.com/login" });
  assert.equal(nav.url, "https://example.com/login");

  // Snapshot runs in isolated world and redacts password input values
  const snap = await fx.dispatch("page.snapshot", { tabId: 10 });
  assert.equal(snap.title, "Fixture");
  assert.ok(!JSON.stringify(snap).includes("super-secret-pw"), "password value must never leave page.snapshot");
  const pwInput = snap.interactive.find(item => item.type === "password");
  assert.equal(pwInput.value, "[REDACTED]");

  // Interact dispatches trusted CDP mouse + insertText + key events
  await fx.dispatch("page.interact", { tabId: 10, action: "click", selector: "#login-btn" });
  await fx.dispatch("page.interact", { tabId: 10, action: "type", selector: 'input[name="pw"]', text: "hunter2", clear: true });
  await fx.dispatch("page.interact", { tabId: 10, action: "press", key: "Enter" });
  assert.ok(fx.cdpCalls.some(c => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed" && c.params.x === 50 && c.params.y === 32));
  assert.ok(fx.cdpCalls.some(c => c.method === "Input.insertText" && c.params.text === "hunter2"));
  assert.ok(fx.cdpCalls.some(c => c.method === "Input.dispatchKeyEvent" && c.params.windowsVirtualKeyCode === 13));

  // Screenshot returns base64 JPEG
  const shot = await fx.dispatch("page.screenshot", { tabId: 10, format: "jpeg", quality: 70 });
  assert.equal(shot.mime, "image/jpeg");
  assert.equal(shot.base64, "c2NyZWVuc2hvdA==");

  // Close cleans up and removes the tab
  const closed = await fx.dispatch("tabs.close", { tabId: 10 });
  assert.equal(closed.closed, true);
  assert.equal(fx.tabMap.has(10), false);
});

const plain = v => JSON.parse(JSON.stringify(v));
async function recording() {
  const fx = createBridgeFixture({ tabs: [{ id: 10, windowId: 1, url: "https://example.com/", status: "complete", incognito: false }] });
  await fx.dispatch("devtools.attach", { tabId: 10 });
  const emit = (method, params) => fx.events.event({ tabId: 10 }, method, params);
  const read = (method, p = {}) => fx.dispatch(method, { tabId: 10, ...p }).then(plain);
  const sent = (requestId, url) => emit("Network.requestWillBeSent", { requestId, request: { url, method: "GET", headers: { Cookie: "dummy" } } });
  return { ...fx, emit, read, sent };
}

test("records survive devtools.detach and go with their tab, however it is closed", async () => {
  const fx = await recording();
  fx.sent("1", "https://example.com/a");
  fx.emit("Log.entryAdded", { entry: { text: "x" } });
  await fx.read("devtools.detach");
  assert.equal((await fx.read("network.requests")).length, 1);
  assert.equal((await fx.read("devtools.consoleRead")).length, 1);
  fx.events.removed(10);
  for (const method of ["network.requests", "devtools.consoleRead", "devtools.networkRead"]) assert.deepEqual(await fx.read(method), []);
});

test("data: URLs are shortened in the request list, on the request and on the response; others stay whole", async () => {
  const fx = await recording();
  const data = "DATA:image/png;base64," + "A".repeat(5000), long = "https://example.com/?q=" + "b".repeat(5000);
  fx.sent("1", data);
  fx.emit("Network.responseReceived", { requestId: "1", response: { url: data, status: 200 } });
  fx.sent("2", long);
  fx.sent("3", "data:" + "c".repeat(5000));
  const urls = (await fx.read("network.requests")).map(r => r.url);
  assert.deepEqual(urls, [`DATA:image/png;base64,... (${data.length} chars)`, long, `data:${"c".repeat(123)}... (5005 chars)`]);
});

test("paged reads walk oldest first, repeat a request when it settles, redact, and report gaps", async () => {
  const fx = await recording();
  fx.sent("slow", "https://example.com/slow");
  fx.sent("fast", "https://example.com/fast");
  const first = await fx.read("network.requests", { limit: 1 });
  assert.deepEqual([first.entries.map(r => r.requestId), first.gap], [["slow"], false]);
  const second = await fx.read("network.requests", { after: first.next });
  assert.deepEqual(second.entries.map(r => r.requestId), ["fast"]);
  fx.emit("Network.loadingFailed", { requestId: "slow", errorText: "net::ERR_FAILED" });
  const failures = await fx.read("network.requests", { after: second.next, failuresOnly: true });
  assert.deepEqual(failures.entries.map(r => [r.requestId, r.failed]), [["slow", true]]);
  assert.deepEqual(await fx.read("network.requests", { after: failures.next }), { entries: [], next: failures.next, gap: false });

  const stale = await fx.read("network.requests", { after: "earlier:999999" });
  assert.deepEqual([stale.gap, stale.entries.length], [true, 2]);
  await assert.rejects(fx.read("network.requests", { after: "12" }), /Invalid after cursor/);

  const all = await fx.read("devtools.networkRead");
  assert.equal(all[0].params.request.headers.Cookie, "[REDACTED]");
  fx.emit("Network.webSocketCreated", { requestId: "w", headers: { Cookie: "dummy" } });
  const ws = await fx.read("network.webSocket", { limit: 5 });
  assert.equal(ws.entries[0].params.headers.Cookie, "[REDACTED]");
  // Other network events leaving the 2,000 ring are not a gap for the WebSocket stream.
  for (let i = 0; i < 1999; i++) fx.emit("Network.dataReceived", { requestId: "x" });
  assert.equal((await fx.read("network.webSocket", { after: ws.next })).gap, false);
  assert.equal((await fx.read("network.webSocket", { limit: 5 })).gap, false);
  fx.emit("Network.dataReceived", { requestId: "x" }); // now the WebSocket entry itself is dropped
  assert.equal((await fx.read("network.webSocket", { limit: 5 })).gap, true);
  assert.equal((await fx.read("network.webSocket", { after: ws.next })).gap, false, "it had already been read");
  assert.equal((await fx.read("network.eventSource", { limit: 5 })).gap, false);
});

test("console_read keeps its array form, refuses clear with paging, and reports what clear discarded", async () => {
  const fx = await recording();
  fx.emit("Log.entryAdded", { entry: { text: "one" } });
  const page = await fx.read("devtools.consoleRead", { limit: 10, clear: false });
  assert.equal(page.entries.length, 1);
  assert.deepEqual(Object.keys((await fx.read("devtools.consoleRead"))[0]), ["ts", "method", "params"]);
  await assert.rejects(fx.read("devtools.consoleRead", { clear: true, limit: 1 }), /clear cannot be combined/);
  fx.emit("Log.entryAdded", { entry: { text: "two" } });
  assert.equal((await fx.read("devtools.consoleRead", { clear: true })).length, 2);
  const after = await fx.read("devtools.consoleRead", { after: page.next });
  assert.deepEqual([after.entries, after.gap], [[], true]);
  assert.equal((await fx.read("devtools.consoleRead", { after: after.next })).gap, false);
});

test("console_read gap: records returned by clear are not lost, ring eviction is", async () => {
  const fx = await recording();
  const log = (n, size = 1) => { for (let i = 0; i < n; i++) fx.emit("Log.entryAdded", { entry: { text: "x".repeat(size) } }); };
  const read = p => fx.read("devtools.consoleRead", p);
  // Drains by clearing until the rest fits one array; returns each page's gap flag and the total count.
  async function drain() {
    const gaps = [];
    let total = 0, reply = await read({ clear: true });
    for (; !Array.isArray(reply); reply = await read({ clear: true })) { gaps.push(reply.gap); total += reply.entries.length; }
    assert.ok(gaps.length > 1, "the drain was split");
    return { gaps, total: total + reply.length };
  }

  log(1000, 10000);
  const whole = await drain();
  assert.equal(whole.total, 1000);
  assert.deepEqual(whole.gaps, whole.gaps.map(() => false));

  log(3); await read({ clear: true }); log(2);
  const page = await read({ limit: 10 });
  assert.deepEqual([page.entries.length, page.gap], [2, false]);
  await read({ clear: true });
  const empty = await read({ limit: 10 });
  assert.deepEqual([empty.entries, empty.gap], [[], false]);
  assert.equal((await read({ after: empty.next })).gap, false);
  assert.equal((await read({ after: page.next })).gap, false, "the cursor had read everything that was cleared");

  log(2500, 10000);
  assert.equal((await read({ limit: 1 })).gap, true);
  const evicted = await drain();
  assert.equal(evicted.total, 2000);
  assert.deepEqual(evicted.gaps, evicted.gaps.map((_, i) => i === 0));
  assert.equal((await read({ limit: 10 })).gap, false);
  assert.equal((await read({ after: page.next })).gap, true);
});

test("network_read clear:true keeps returned WebSocket/EventSource records out of gap and reports discarded ones", async () => {
  const fx = await recording();
  const emit = () => {
    fx.emit("Network.webSocketFrameReceived", { requestId: "w" });
    fx.emit("Network.eventSourceMessageReceived", { requestId: "e" });
  };
  for (const method of ["network.webSocket", "network.eventSource"]) {
    await fx.read("devtools.networkRead", { clear: true });
    emit();
    const old = await fx.read(method, { limit: 1 });
    emit();
    const seen = await fx.read(method, { limit: 2 });
    await fx.read("devtools.networkRead", { clear: true });
    assert.deepEqual(await fx.read(method), []);
    assert.equal((await fx.read(method, { after: old.next })).gap, true, "the cursor missed a cleared record");
    assert.equal((await fx.read(method, { after: seen.next })).gap, false);

    emit();
    await fx.read("devtools.networkRead", { limit: 1, clear: true });
    const lost = await fx.read(method);
    // limit:1 returns the EventSource record, so only the WebSocket one is discarded unreturned.
    assert.equal(Array.isArray(lost), method === "network.eventSource", method);
    if (!Array.isArray(lost)) assert.deepEqual([lost.entries, lost.gap], [[], true]);
    assert.equal((await fx.read(method, { after: seen.next })).gap, true);
  }
});

test("an unpaged read after ring eviction is a page with gap:true, shared buffer included", async () => {
  const fx = await recording();
  for (let i = 0; i < 2001; i++) fx.emit("Log.entryAdded", { entry: { text: "x" } });
  const log = await fx.read("devtools.consoleRead", { clear: true });
  assert.deepEqual([log.entries.length, log.gap], [2000, true]);
  assert.deepEqual(await fx.read("devtools.consoleRead", { clear: true }), []);

  for (const [method, event] of [["network.webSocket", "Network.webSocketFrameReceived"], ["network.eventSource", "Network.eventSourceMessageReceived"]]) {
    await fx.read("devtools.networkRead", { clear: true });
    fx.emit(event, { requestId: "s" });
    for (let i = 0; i < 2000; i++) fx.emit("Network.dataReceived", { requestId: "x" }); // HTTP evicts it
    const evicted = await fx.read(method);
    assert.deepEqual([evicted.entries, evicted.gap], [[], true], method);
    await fx.read("devtools.networkRead", { clear: true });
    assert.deepEqual(await fx.read(method), [], "a full clear ends the report without a cursor");
    assert.equal((await fx.read(method, { after: evicted.next })).gap, false, "HTTP records are not a gap");
  }
});

test("a limited network_read clear never ends an unreported WebSocket/EventSource eviction", async () => {
  for (const [method, event] of [["network.webSocket", "Network.webSocketFrameReceived"], ["network.eventSource", "Network.eventSourceMessageReceived"]]) {
    const fx = await recording();
    const stream = () => fx.emit(event, { requestId: "s" });
    const http = n => { for (let i = 0; i < n; i++) fx.emit("Network.dataReceived", { requestId: "x" }); };
    const clear = limit => fx.read("devtools.networkRead", { clear: true, ...(limit && { limit }) });
    const gapped = async () => {
      const reply = await fx.read(method);
      assert.deepEqual([reply.entries, reply.gap], [[], true], method);
    };

    stream();
    http(2000); // the ring evicts the whole stream
    await clear(10);
    await gapped();
    http(1); // fewer records than the limit
    await clear(10);
    await clear(10);
    await gapped();

    stream();
    stream();
    const mid = await fx.read(method, { limit: 1 });
    await clear(10); // the newer records are inside the returned tail
    await gapped();
    assert.equal((await fx.read(method, { after: mid.next })).gap, true, method);

    await clear();
    assert.deepEqual(await fx.read(method), [], "a full clear ends the report");

    http(2);
    stream();
    await clear(1); // every record of the stream is returned, only HTTP is discarded
    assert.deepEqual(await fx.read(method), [], method);
  }
});

const LIMIT = 4 * 1024 * 1024;
const wire = v => Buffer.byteLength(JSON.stringify(JSON.stringify(v)));
// Follows next until a page is empty; every page must stay inside the budget.
async function drain(fx, method, params, first) {
  const entries = [];
  for (let reply = first; reply.entries.length; reply = await fx.read(method, { ...params, after: reply.next })) {
    assert.ok(wire(reply.entries) <= LIMIT + 1024, `${wire(reply.entries)} bytes`);
    entries.push(...reply.entries);
  }
  return entries;
}

test("an unpaged read over the reply budget is split without losing a record", async () => {
  const fx = await recording();
  const frame = i => ({ requestId: `w${i}`, response: { payloadData: '"'.repeat(20000) } });
  for (let i = 0; i < 500; i++) fx.emit("Network.webSocketFrameReceived", frame(i));
  const first = await fx.read("network.webSocket");
  assert.equal(Array.isArray(first), false);
  assert.ok(first.entries.length < 500);
  const all = await drain(fx, "network.webSocket", {}, first);
  assert.deepEqual(all.map(e => e.params.requestId), Array.from({ length: 500 }, (_, i) => `w${i}`));
});

test("a record over the budget alone is cut on a copy and marked, never returned in a bare array", async () => {
  const fx = await recording();
  fx.emit("Log.entryAdded", { entry: { text: "x".repeat(5 * 1024 * 1024) } });
  const reply = await fx.read("devtools.consoleRead");
  assert.equal(reply.entries[0].truncated, true);
  assert.match(reply.entries[0].params.entry.text, /\.\.\. \(5242880 chars\)$/);
  assert.ok(wire(reply) <= LIMIT);
  assert.equal((await fx.read("devtools.consoleRead")).entries[0].params.entry.text.length, reply.entries[0].params.entry.text.length);
  fx.emit("Network.webSocketFrameReceived", { requestId: "big", parts: Array.from({ length: 100 }, () => "y".repeat(65536)) });
  const [small] = (await fx.read("network.webSocket")).entries;
  assert.deepEqual([small.truncated, small.requestId, small.method, small.params], [true, "big", "Network.webSocketFrameReceived", undefined]);
});

test("a split console clear removes only what it returned", async () => {
  const fx = await recording();
  for (let i = 0; i < 5; i++) fx.emit("Log.entryAdded", { entry: { text: `${i}` + "z".repeat(1500000) } });
  const seen = [];
  for (let calls = 0; calls < 5 && seen.length < 5; calls++) {
    const reply = await fx.read("devtools.consoleRead", { clear: true });
    seen.push(...(Array.isArray(reply) ? reply : reply.entries).map(e => e.params.entry.text[0]));
  }
  assert.equal(seen.join(""), "01234");
  assert.deepEqual(await fx.read("devtools.consoleRead"), []);
});

test("network_read and response bodies over the budget fail clearly and clear nothing", async () => {
  const fx = await recording();
  for (let i = 0; i < 3; i++) fx.emit("Network.webSocketFrameReceived", { requestId: `w${i}`, data: "d".repeat(1600000) });
  await assert.rejects(fx.read("devtools.networkRead", { clear: true }), /over the 4194304-byte reply limit/);
  assert.equal((await fx.read("devtools.networkRead", { limit: 1 })).length, 1);
  assert.equal((await drain(fx, "network.webSocket", {}, await fx.read("network.webSocket"))).length, 3);
  assert.equal((await fx.read("network.responseBody", { requestId: "10" })).body.length, 10);
  await assert.rejects(fx.read("network.responseBody", { requestId: String(5 * 1024 * 1024) }), /Response body of request .* over the/);
});

const tab = extra => ({ id: 10, windowId: 1, url: "https://example.com/", status: "complete", incognito: false, ...extra });

test("a discarded tab is loaded before the attach, once for concurrent calls", async () => {
  for (const unloaded of [{ discarded: true }, { status: "unloaded" }]) {
    const fx = createBridgeFixture({ tabs: [tab(unloaded)] });
    let attaches = 0;
    fx.chrome.debugger.attach = async () => { assert.equal(fx.reloads.length, 1, "attached before the reload"); attaches++; };
    await Promise.all([fx.dispatch("devtools.attach", { tabId: 10 }), fx.dispatch("devtools.attach", { tabId: 10 })]);
    assert.deepEqual([fx.reloads.length, attaches], [1, 1]);
  }
});

test("a capture that loses the debugger is taken once more; input is never re-sent", async () => {
  const fx = createBridgeFixture({ tabs: [tab()] });
  const send = fx.chrome.debugger.sendCommand;
  let attaches = 0, drops = 0;
  const lose = method => {
    fx.chrome.debugger.sendCommand = async (target, name, params) => {
      if (name !== method || drops-- <= 0) return send(target, name, params);
      fx.cdpCalls.push({ method: name });
      throw new Error("Detached while handling command.");
    };
  };
  fx.chrome.debugger.attach = async () => { attaches++; };
  const count = method => fx.cdpCalls.filter(c => c.method === method).length;

  lose("Page.captureScreenshot"); drops = 1;
  assert.equal((await fx.dispatch("page.screenshot", { tabId: 10 })).base64, "c2NyZWVuc2hvdA==");
  assert.equal(attaches, 2);

  drops = 2;
  await assert.rejects(fx.dispatch("page.screenshot", { tabId: 10 }), /Detached while handling command/);

  lose("Input.dispatchKeyEvent"); drops = 1;
  const before = count("Input.dispatchKeyEvent");
  await assert.rejects(fx.dispatch("page.interact", { tabId: 10, action: "press", key: "a" }), /Detached while handling command/);
  assert.equal(count("Input.dispatchKeyEvent"), before + 1);
});

test("a tab without a view fails screenshot and input at once and leaves the page untouched", async () => {
  const fx = createBridgeFixture({ tabs: [tab({ width: 0 })] });
  await assert.rejects(fx.dispatch("page.screenshot", { tabId: 10 }), /call tab_activate/);
  await assert.rejects(fx.dispatch("page.interact", { tabId: 10, action: "type", selector: "input", text: "x", clear: true }), /call tab_activate/);
  assert.deepEqual(fx.cdpCalls.filter(c => /captureScreenshot|^Runtime\.evaluate|^Input\./.test(c.method)), []);
});

test("a discard drops the attach and keeps the records; the next call loads the tab", async () => {
  const fx = createBridgeFixture({ tabs: [tab()] });
  let detaches = 0, attaches = 0;
  fx.chrome.debugger.attach = async () => { attaches++; };
  let release;
  fx.chrome.debugger.detach = () => { detaches++; return new Promise((_, reject) => { release = () => reject(new Error("Debugger is not attached")); }); };
  await fx.dispatch("devtools.attach", { tabId: 10 });
  fx.events.event({ tabId: 10 }, "Runtime.consoleAPICalled", { type: "log", args: [] });
  fx.events.updated(10, { status: "loading" });
  fx.events.updated(10, { discarded: false });
  assert.equal(detaches, 0);
  Object.assign(fx.tabMap.get(10), { discarded: true });
  fx.events.updated(10, { discarded: true });
  assert.equal(detaches, 1);
  assert.equal((await fx.dispatch("devtools.consoleRead", { tabId: 10 })).length, 1);
  const next = fx.dispatch("devtools.attach", { tabId: 10 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([fx.reloads.length, attaches], [0, 1], "did not wait for the detach");
  release();
  await next;
  assert.deepEqual([fx.reloads.length, attaches], [1, 2]);
});

test("a stale onDetach while attaching does not revert the debugger state", async () => {
  const fx = createBridgeFixture({ tabs: [tab()] });
  let attaches = 0;
  let releaseAttach;
  fx.chrome.debugger.attach = () => {
    attaches++;
    return new Promise(resolve => { releaseAttach = resolve; });
  };
  const first = fx.dispatch("devtools.attach", { tabId: 10 });
  while (!releaseAttach) await new Promise(resolve => setImmediate(resolve));
  fx.events.detach({ tabId: 10 }, "target_closed");
  releaseAttach();
  await first;
  await fx.dispatch("devtools.attach", { tabId: 10 });
  await fx.dispatch("devtools.evaluate", { tabId: 10, expression: "1" });
  assert.equal(attaches, 1);
});
