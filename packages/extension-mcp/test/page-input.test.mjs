// Linux only: a real Chrome, the real Bridge and Host. Checks that input on a background tab reaches the page.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const { chromeBinary } = await import("../dist/os/linux-paths.js");
const { handshake } = await import("./fixtures/peer.mjs");
const skip = process.platform !== "linux" ? "Linux only" : chromeBinary() ? false : "Chrome is not installed";

const page = `<!doctype html><title>input</title><body style="height:4000px;margin:0">
<button id="b" style="width:200px;height:40px">b</button><input id="i">
<a id="link" href="/next">link</a><form action="/next"><input id="f" name="f"></form>
<div><button onclick="window.first=1">first</button><button onclick="window.second=1">second</button><input name="dup"><input name="dup"></div><o:p><a href="#a">word</a><button onclick="window.word=1">w</button></o:p><button id="dialog" onclick="alert(1)">dialog</button>
<script>window.seen={wheel:0,click:0,keydown:0};for(const type in seen)addEventListener(type,()=>seen[type]++,{passive:true})</script>`;
const child = '<!doctype html><body style="margin:0"><button style="width:300px;height:200px" onclick="parent.postMessage(1,\'*\')">c</button>';
const pdf = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj
trailer<</Root 1 0 R>>
%%EOF`;

const freePort = () => new Promise(resolve => {
  const server = net.createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
const groupAlive = pid => {
  try { return pid !== undefined && process.kill(-pid, 0); }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
async function waitFor(read, message) {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (value) return value;
    await sleep(100);
  }
  assert.fail(message);
}

test("page.interact on a background tab reaches the page", { skip, timeout: 180000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "kitetab-mcp-input-"));
  const children = [];
  const start = (command, args, options) => {
    const child = spawn(command, args, { ...options, detached: true });
    const closed = new Promise(resolve => child.once("close", resolve));
    child.on("error", () => {});
    children.push({ child, closed });
    return child;
  };
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", req.url === "/x.pdf" ? "application/pdf" : "text/html");
    if (req.url === "/x.pdf") return res.end(pdf);
    if (req.url === "/child") return res.end(child);
    if (req.url === "/nested") return res.end('<body style="margin:0"><embed src="/x.pdf" type="application/pdf" width="300" height="200">');
    if (req.url === "/hang") return res.write("<title>hang</title>still loading");
    res.end(req.url.startsWith("/next") ? "<title>next</title>next" : page);
  });
  let client;
  t.after(async () => {
    client?.close();
    server.close();
    server.closeAllConnections();
    for (const { child, closed } of children.reverse()) {
      child.kill("SIGTERM");
      await closed;
      // Each child leads its own process group. Chrome's other processes can outlive the one the supervisor
      // waits for and still write into the profile, so wait for the whole group.
      await waitFor(() => !groupAlive(child.pid), "a child process group did not exit");
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const [chromePort, clientPort] = [await freePort(), await freePort()];
  const env = { ...process.env, KITETAB_MCP_CHROME_PORT: String(chromePort), KITETAB_MCP_HOST_PORT: String(clientPort),
    KITETAB_MCP_CHROME_PROFILE: join(dir, "profile"), KITETAB_MCP_CHROME_SOCKET: join(dir, "run/chrome.sock"),
    KITETAB_MCP_CHROME_ARGS: "--headless=new --no-sandbox", KITETAB_MCP_LOAD_BRIDGE: "0" };
  // Dropped clicks only show in a Chrome with a window, so use a private X server when there is one.
  if (!spawnSync("Xvfb", ["-help"]).error) {
    const x = start("Xvfb", ["-displayfd", "1", "-nolisten", "tcp"], { stdio: ["ignore", "pipe", "ignore"] });
    const display = await new Promise(resolve => x.stdout.once("data", data => resolve(String(data).trim())));
    Object.assign(env, { DISPLAY: `:${display}`, KITETAB_MCP_CHROME_ARGS: "--ozone-platform=x11 --no-sandbox" });
    delete env.WAYLAND_DISPLAY;
  }
  t.diagnostic(env.KITETAB_MCP_CHROME_ARGS);

  start(process.execPath, ["dist/host.js"], { env, stdio: "ignore" });
  const host = children.at(-1);
  start(process.execPath, ["dist/os/linux-chrome.js"], { env, stdio: "ignore" });
  await waitFor(() => existsSync(env.KITETAB_MCP_CHROME_SOCKET), "the development Chrome did not start");
  const bridge = join(dir, "bridge");
  cpSync("extension", bridge, { recursive: true });
  const worker = join(bridge, "service-worker.js");
  writeFileSync(worker, readFileSync(worker, "utf8").replace("ws://127.0.0.1:32245", `ws://127.0.0.1:${chromePort}`)
    // A discard has no Bridge method, so the copy under test gets one.
    .replace('case "page.screenshot": {', 'case "test.discard": return { tabId:(await chrome.tabs.discard(p.tabId)).id };\n    case "page.screenshot": {'));
  const loaded = spawnSync(process.execPath, ["dist/os/linux-helper.js", "load", bridge], { env, encoding: "utf8" });
  assert.equal(loaded.status, 0, loaded.stdout);

  const pending = new Map();
  let next = 0;
  const request = (method, params = {}) => new Promise(resolve => {
    const id = String(++next);
    pending.set(id, resolve);
    client.send(JSON.stringify({ id, type: "request", method, params }));
  });
  const call = async (method, params) => {
    const reply = await request(method, params);
    assert.ok(reply.ok, `${method} ${JSON.stringify(params)}: ${reply.error}`);
    return reply.result;
  };
  async function connect() {
    // A Host that was just started is not listening yet.
    client = await waitFor(() => new Promise(resolve => {
      const socket = new WebSocket(`ws://127.0.0.1:${clientPort}`);
      socket.once("open", () => resolve(socket));
      socket.once("error", () => resolve());
    }), "the Host did not listen");
    await handshake(client, "mcp-client");
    client.on("message", raw => { const reply = JSON.parse(raw); pending.get(reply.id)?.(reply); });
    await waitFor(async () => (await call("host.status")).connected, "the Bridge did not connect");
  }
  await connect();

  const evaluate = async (tabId, expression) => (await call("devtools.evaluate", { tabId, expression })).result.value;
  const open = async () => {
    const { tabId } = await call("tabs.open", { url });
    await waitFor(async () => (await call("tabs.list")).some(tab => tab.id === tabId && tab.title === "input"), "the page did not load");
    return tabId;
  };
  const interact = (tabId, action, params) => call("page.interact", { tabId, action, ...params });
  const sees = async (tabId, expression, expected) => {
    let value;
    for (let i = 0; i < 30 && value !== expected; i++) { value = await evaluate(tabId, expression); if (value !== expected) await sleep(100); }
    assert.equal(value, expected, expression);
  };
  // A screenshot paints the tab, so the next input needs no frame of its own.
  const paint = tabId => call("page.screenshot", { tabId });
  const clickArrives = async (tabId, message) => {
    await interact(tabId, "click", { selector: "#b" });
    await sees(tabId, "seen.click", 1).catch(error => assert.fail(`${message}: ${error.message}`));
  };
  const loadedAt = (tabId, path) => waitFor(async () => await evaluate(tabId, "location.pathname + document.readyState") === path + "complete", `${path} did not load`);
  // Puts content in a painted page, then a button over it: the click must reach the button.
  const coveredBy = async (tabId, content) => {
    await paint(tabId);
    // Not awaited in the page: Chrome detaches the debugger while the PDF viewer loads, and the next call attaches again.
    await evaluate(tabId, `document.body.innerHTML = ''; const box = document.createElement('div'); document.body.append(box); (${content})(box); 1`);
    await sleep(1500);
    await paint(tabId);
    await evaluate(tabId, `document.body.insertAdjacentHTML('beforeend', '<button style="position:absolute;left:0;top:0;width:300px;height:200px" onclick="window.cover=1">cover</button>')`);
    await interact(tabId, "click", { x: 50, y: 50 });
    await sees(tabId, "window.cover", 1);
  };
  const framed = (tag, attribute, source) => `const f = document.createElement('${tag}'); f.${attribute} = '${source}'; f.style.cssText = 'width:300px;height:200px;border:0;display:block'`;
  const front = (await call("tabs.list")).find(tab => tab.active).id;
  // Each case's first input goes to a tab nothing has painted yet.
  const cases = {
    async click(tab) { await interact(tab, "click", { selector: "#b" }); await sees(tab, "seen.click", 1); },
    async press(tab) { await interact(tab, "press", { key: "a" }); await sees(tab, "seen.keydown", 1); },
    async "press edits and submits, and refuses an unknown key"(tab) {
      const value = expected => sees(tab, "document.querySelector('#i').value", expected);
      const press = async (...keys) => { for (const key of keys) await interact(tab, "press", { key }); };
      await interact(tab, "type", { selector: "#i", text: "abc" });
      await press("Home", "Delete");
      await value("bc");
      await press("x", "Space");
      await value("x bc");
      await press("End", "Backspace", "!");
      await value("x b!");
      const unknown = await request("page.interact", { tabId: tab, action: "press", key: "NoSuchKey" });
      assert.match(unknown.error, /Unknown key: NoSuchKey/);
      await value("x b!");
      await interact(tab, "type", { selector: "#f", text: "sent" });
      await press("Enter");
      await sees(tab, "location.pathname + location.search", "/next?f=sent");
    },
    async "snapshot selectors resolve to one element and work in interact"(tab) {
      const { interactive } = await call("page.snapshot", { tabId: tab });
      for (const item of interactive) await sees(tab, `document.querySelectorAll(${JSON.stringify(item.selector)}).length`, 1);
      await interact(tab, "click", { selector: interactive.find(item => item.text === "second").selector });
      await sees(tab, "window.second", 1);
      await sees(tab, "window.first === undefined", true);
      // Word and Outlook HTML carry tag names with a colon.
      await interact(tab, "click", { selector: interactive.find(item => item.text === "w").selector });
      await sees(tab, "window.word", 1);
    },
    async "navigate reports whether the load completed"(tab) {
      const navigate = async (path, params) => (await call("page.navigate", { tabId: tab, url: url + path, ...params })).loadState;
      assert.equal(await navigate("next"), "complete");
      assert.equal(await navigate("hang"), "timeout");
      assert.equal(await navigate("hang", { waitUntilComplete: false }), "not-waited");
    },
    async type(tab) { await interact(tab, "type", { selector: "#i", text: "abc" }); await sees(tab, "document.querySelector('#i').value", "abc"); },
    async "scroll, then screenshot"(tab) {
      // Each scroll has been applied when the call returns; no later call is needed to draw it.
      for (let i = 1; i <= 5; i++) {
        await interact(tab, "scroll", {});
        assert.equal(await evaluate(tab, "scrollY"), 300 * i);
      }
      await sees(tab, "seen.wheel", 5);
      assert.ok((await call("page.screenshot", { tabId: tab })).base64);
      await sees(tab, "document.visibilityState", "hidden");
    },
    async concurrent(tab) {
      await Promise.all([interact(tab, "scroll", {}), interact(tab, "click", { selector: "#b" }), interact(tab, "press", { key: "a" }),
        call("page.screenshot", { tabId: tab })]);
      await sees(tab, "seen.wheel", 1);
      await sees(tab, "seen.click", 1);
      await sees(tab, "seen.keydown", 1);
    },
    async "click that navigates"(tab) { await interact(tab, "click", { selector: "#link" }); await sees(tab, "document.title", "next"); },
    async "click that opens a dialog"(tab) {
      const started = Date.now();
      const reply = await request("page.interact", { tabId: tab, action: "click", selector: "#dialog" });
      t.diagnostic(`dialog click: ${reply.ok ? "ok" : reply.error} after ${Date.now() - started} ms`);
    },
    // Each of these loses the click when the frame before it is skipped (docs/design.md 4.2).
    async "click over a cross-origin iframe"(tab) {
      await coveredBy(tab, `box => { ${framed("iframe", "src", url.replace("127.0.0.1", "localhost") + "child")}; box.append(f); }`);
    },
    async "click over a PDF iframe"(tab) { await coveredBy(tab, `box => { ${framed("iframe", "src", "/x.pdf")}; box.append(f); }`); },
    async "click over a PDF embed in a closed shadow root"(tab) {
      await coveredBy(tab, `box => { ${framed("embed", "src", "/x.pdf")}; f.type = 'application/pdf'; box.attachShadow({ mode: 'closed' }).append(f); }`);
    },
    async "click over a PDF embed in a same-origin iframe"(tab) {
      await coveredBy(tab, `box => { ${framed("iframe", "src", "/nested")}; box.append(f); }`);
    },
    async "click right after a navigation"(tab) {
      await paint(tab);
      await call("page.navigate", { tabId: tab, url: url + "?again" });
      await clickArrives(tab, "after page.navigate");
    },
    async "click right after a reload"(tab) {
      await paint(tab);
      await evaluate(tab, "window.old = 1");
      await call("devtools.reload", { tabId: tab });
      await waitFor(async () => await evaluate(tab, "window.old === undefined && document.readyState === 'complete'"), "the page did not reload");
      await clickArrives(tab, "after reload");
    },
    async "click after a discard and reload"(tab) {
      await paint(tab);
      const { tabId } = await call("test.discard", { tabId: tab });
      try {
        await call("page.navigate", { tabId, url });
        await loadedAt(tabId, "/");
        // Google Chrome gives the loaded tab no view until it is shown; a Chrome that keeps one takes input at once.
        const reply = await request("page.interact", { tabId, action: "click", selector: "#b" });
        if (!reply.ok) {
          assert.match(reply.error, /call tab_activate/);
          await call("tabs.activate", { tabId });
          await call("tabs.activate", { tabId: front });
          await interact(tabId, "click", { selector: "#b" });
        }
        await sees(tabId, "seen.click", 1);
      } finally { if (tabId !== tab) await call("tabs.close", { tabId }); }
    },
    async "screenshot of a discarded tab answers at once"(tab) {
      await paint(tab);
      const { tabId } = await call("test.discard", { tabId: tab });
      try {
        const reply = await request("page.screenshot", { tabId });
        if (!reply.ok) assert.match(reply.error, /call tab_activate/);
        assert.equal(await evaluate(tabId, "document.title"), "input");
      } finally { if (tabId !== tab) await call("tabs.close", { tabId }); }
    },
    async "click after a dialog tab was closed"(tab) { await interact(tab, "click", { selector: "#b" }); await sees(tab, "seen.click", 1); },
  };
  for (const [name, run] of Object.entries(cases)) {
    await t.test(name, async () => {
      const tab = await open();
      try { await run(tab); }
      // A discard can give the tab a new id, so the old one may be gone.
      finally { await request("tabs.close", { tabId: tab }); }
    });
  }
  assert.equal((await call("tabs.list")).find(entry => entry.active).id, front, "the active tab changed");

  await t.test("a screenshot is an MCP image", async () => {
    const mcp = new Client({ name: "kitetab-mcp-test", version: "1.0.0" });
    const tab = await open();
    try {
      await mcp.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env, stderr: "pipe" }));
      const [image, text] = (await mcp.callTool({ name: "page_screenshot", arguments: { tabId: tab } })).content;
      assert.deepEqual([image.type, image.mimeType, Buffer.from(image.data, "base64").subarray(0, 2).toString("hex")], ["image", "image/jpeg", "ffd8"]);
      assert.deepEqual(JSON.parse(text.text), { tabId: tab });
    } finally { await mcp.close(); await call("tabs.close", { tabId: tab }); }
  });
  await t.test("replies over the budget reach the MCP client in pieces", async () => {
    const mcp = new Client({ name: "kitetab-mcp-test", version: "1.0.0" });
    const tab = await open();
    try {
      await mcp.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env, stderr: "pipe" }));
      await call("devtools.attach", { tabId: tab });
      await evaluate(tab, "for (let i = 0; i < 600; i++) console.log(i, '\"'.repeat(20000)); 1");
      await waitFor(async () => (await call("devtools.consoleRead", { tabId: tab, limit: 2000 })).entries.length, "nothing was recorded");
      const read = async args => JSON.parse((await mcp.callTool({ name: "console_read", arguments: { tabId: tab, ...args } })).content[0].text);
      let reply = await read({}), seen = 0;
      assert.equal(Array.isArray(reply), false);
      for (; reply.entries.length; reply = await read({ after: reply.next })) seen += reply.entries.length;
      assert.equal(seen, 600);
      const big = await mcp.callTool({ name: "runtime_evaluate", arguments: { tabId: tab, expression: "'x'.repeat(11 * 1024 * 1024)" } });
      assert.match(big.content[0].text, /over the 8388608-byte limit/);
      assert.equal((await mcp.callTool({ name: "tabs_list", arguments: {} })).isError, undefined);
    } finally { await mcp.close(); await call("tabs.close", { tabId: tab }); }
  });
  await t.test("records are dropped when the page closes its own tab", async () => {
    const tab = await open();
    await call("devtools.attach", { tabId: tab });
    await evaluate(tab, "console.log('kept until close'); fetch('data:image/png;base64,' + 'A'.repeat(5000)).then(r => r.status)");
    let urls = [];
    await waitFor(async () => (urls = (await call("network.requests", { tabId: tab })).map(r => r.url)).length, "no request was recorded");
    assert.ok(urls.includes("data:image/png;base64,... (5022 chars)"), String(urls));
    assert.ok((await call("devtools.consoleRead", { tabId: tab })).length);
    await evaluate(tab, "setTimeout(() => window.close(), 50); 1");
    await waitFor(async () => !(await call("tabs.list")).some(entry => entry.id === tab), "the tab did not close");
    assert.deepEqual(await call("network.requests", { tabId: tab }), []);
    assert.deepEqual(await call("devtools.consoleRead", { tabId: tab }), []);
  });
  await t.test("a Bridge reload fails the waiting call at once, and input arrives after it", async () => {
    const tab = await open();
    const painted = await open();
    await paint(painted);
    const waiting = request("devtools.evaluate", { tabId: tab, expression: "new Promise(() => {})" });
    await sleep(300);
    const started = Date.now();
    await call("extensions.reloadSelf");
    const reply = await waiting;
    assert.equal(reply.error, "Bridge connection lost; action completion unknown");
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`); // the Bridge reloads 200 ms after replying
    await waitFor(async () => (await call("host.status")).connected, "the Bridge did not come back");
    await clickArrives(painted, "painted tab after the extension restarted");
    await clickArrives(tab, "unpainted tab after the extension restarted");
  });
  await t.test("input arrives after the Bridge reconnects to a new Host", async () => {
    const painted = await open();
    await paint(painted);
    const unpainted = await open();
    host.child.kill("SIGTERM");
    await host.closed;
    client.close();
    start(process.execPath, ["dist/host.js"], { env, stdio: "ignore" });
    await connect();
    await clickArrives(painted, "painted tab after reconnect");
    await clickArrives(unpainted, "unpainted tab after reconnect");
  });
});
