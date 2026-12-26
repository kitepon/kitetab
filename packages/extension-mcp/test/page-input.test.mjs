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

const { chromeBinary } = await import("../dist/os/linux-paths.js");
const skip = process.platform !== "linux" ? "Linux only" : chromeBinary() ? false : "Chrome is not installed";

const page = `<!doctype html><title>input</title><body style="height:4000px;margin:0">
<button id="b" style="width:200px;height:40px">b</button><input id="i">
<a id="link" href="/next">link</a><button id="dialog" onclick="alert(1)">dialog</button>
<script>window.seen={wheel:0,click:0,keydown:0};for(const type in seen)addEventListener(type,()=>seen[type]++,{passive:true})</script>`;

const freePort = () => new Promise(resolve => {
  const server = net.createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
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
    const child = spawn(command, args, options);
    const closed = new Promise(resolve => child.once("close", resolve));
    child.on("error", () => {});
    children.push({ child, closed });
    return child;
  };
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(req.url === "/next" ? "<title>next</title>next" : page);
  });
  let client;
  t.after(async () => {
    client?.close();
    server.close();
    for (const { child, closed } of children.reverse()) { child.kill("SIGTERM"); await closed; }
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
  start(process.execPath, ["dist/os/linux-chrome.js"], { env, stdio: "ignore" });
  await waitFor(() => existsSync(env.KITETAB_MCP_CHROME_SOCKET), "the development Chrome did not start");
  const bridge = join(dir, "bridge");
  cpSync("extension", bridge, { recursive: true });
  const worker = join(bridge, "service-worker.js");
  writeFileSync(worker, readFileSync(worker, "utf8").replace("ws://127.0.0.1:32245", `ws://127.0.0.1:${chromePort}`));
  const loaded = spawnSync(process.execPath, ["dist/os/linux-helper.js", "load", bridge], { env, encoding: "utf8" });
  assert.equal(loaded.status, 0, loaded.stdout);

  client = new WebSocket(`ws://127.0.0.1:${clientPort}`);
  await new Promise((resolve, reject) => { client.once("open", resolve); client.once("error", reject); });
  const pending = new Map();
  client.on("message", raw => { const reply = JSON.parse(raw); pending.get(reply.id)?.(reply); });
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
  await waitFor(async () => (await call("host.status")).connected, "the Bridge did not connect");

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
  const front = (await call("tabs.list")).find(tab => tab.active).id;
  // Each case's first input goes to a tab nothing has painted yet.
  const cases = {
    async click(tab) { await interact(tab, "click", { selector: "#b" }); await sees(tab, "seen.click", 1); },
    async press(tab) { await interact(tab, "press", { key: "a" }); await sees(tab, "seen.keydown", 1); },
    async type(tab) { await interact(tab, "type", { selector: "#i", text: "abc" }); await sees(tab, "document.querySelector('#i').value", "abc"); },
    async "scroll, then screenshot"(tab) {
      for (let i = 0; i < 5; i++) await interact(tab, "scroll", {});
      await sees(tab, "scrollY", 1500);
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
    async "click after a dialog tab was closed"(tab) { await interact(tab, "click", { selector: "#b" }); await sees(tab, "seen.click", 1); },
  };
  for (const [name, run] of Object.entries(cases)) {
    await t.test(name, async () => {
      const tab = await open();
      try { await run(tab); }
      finally { await call("tabs.close", { tabId: tab }); }
    });
  }
  assert.equal((await call("tabs.list")).find(entry => entry.active).id, front, "the active tab changed");
});
