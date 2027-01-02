// Both Host ports, the MCP client and the Bridge act only on a peer that proves the owner's Host key.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { webcrypto } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import vm from "node:vm";
import WebSocket, { WebSocketServer } from "ws";
import { handshake, serveHost } from "./fixtures/peer.mjs";

const { ensureKey, keyPath, proof, readKey } = await import("../dist/auth.js");
const { ChromeBridgeClient } = await import("../dist/bridge.js");
const ORIGIN = "chrome-extension://" + "a".repeat(32);

async function startHost(t) {
  const servers = [net.createServer(), net.createServer()];
  for (const server of servers) { server.listen(0, "127.0.0.1"); await once(server, "listening"); }
  const [chromePort, clientPort] = servers.map(server => server.address().port);
  for (const server of servers) { server.close(); await once(server, "close"); }
  const child = spawn(process.execPath, ["dist/host.js"], {
    env: { ...process.env, KITETAB_MCP_CHROME_PORT: String(chromePort), KITETAB_MCP_HOST_PORT: String(clientPort) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  await once(child.stderr, "data");
  const open = async (port, origin) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : undefined);
    socket.on("error", () => {});
    t.after(() => socket.terminate());
    await once(socket, "open");
    return socket;
  };
  return { child, bridge: () => open(chromePort, ORIGIN), client: () => open(clientPort) };
}
async function ask(socket, method) {
  const reply = once(socket, "message");
  socket.send(JSON.stringify({ id: method, type: "request", method, params: { secret: 1 } }));
  return JSON.parse((await reply)[0]);
}

test("the key is readable by the owner only", { skip: process.platform === "win32" }, () => {
  ensureKey();
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(keyPath)).mode & 0o777, 0o700);
});

// Separate processes released at the same instant, as parallel test files or two starting Hosts are.
async function ensureTogether(path, count = 12) {
  const script = `const { ensureKey } = await import("./dist/auth.js");
    await new Promise(r => setTimeout(r, ${Date.now() + 1500} - Date.now()));
    console.log(ensureKey(${JSON.stringify(path)}));`;
  return Promise.all(Array.from({ length: count }, async () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", data => { out += data; });
    assert.equal((await once(child, "close"))[0], 0);
    return out.trim();
  }));
}

test("concurrent creators all get the one published key and leave no temporary file", async t => {
  const dir = mkdtempSync(join(tmpdir(), "kitetab-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let round = 0; round < 3; round++) {
    const path = join(dir, String(round), "host-key.json");
    const keys = await ensureTogether(path);
    assert.deepEqual([...new Set(keys)], [readKey(path)]);
    assert.deepEqual(readdirSync(dirname(path)), ["host-key.json"]);
  }
});

test("a damaged key file is replaced by a whole key", async t => {
  const dir = mkdtempSync(join(tmpdir(), "kitetab-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "host-key.json");
  writeFileSync(path, "{");
  const key = ensureKey(path);
  assert.equal(readKey(path), key);
  assert.equal(ensureKey(path), key);
  assert.deepEqual(readdirSync(dir), ["host-key.json"]);
});

test("an unproven socket reaches neither Chrome nor the Bridge count", async t => {
  const host = await startHost(t);
  const real = await handshake(await host.bridge(), "chrome-extension");
  const seen = [];
  real.on("message", raw => seen.push(JSON.parse(raw)));
  const client = await handshake(await host.client(), "mcp-client");

  const stranger = await host.client();
  const closed = once(stranger, "close");
  stranger.send(JSON.stringify({ id: "1", type: "request", method: "tabs.list" }));
  assert.equal((await closed)[0], 1008);

  for (const hello of [{ protocol: 1 }, { protocol: 2, nonce: "0".repeat(32) }]) {
    const forged = await host.bridge();
    forged.send(JSON.stringify({ type: "hello", role: "chrome-extension", ...hello }));
    forged.send(JSON.stringify({ type: "auth", proof: "0".repeat(64) }));
  }
  await assert.rejects(handshake(await host.bridge(), "chrome-extension", "1".repeat(64)), /bad Host proof/);
  const big = await host.client();
  const tooBig = once(big, "close");
  big.send("x".repeat(5000));
  assert.equal((await tooBig)[0], 1009);
  await delay(100);
  assert.equal((await ask(client, "host.status")).result.bridgeCount, 1);
  assert.equal(seen.length, 0);
});

test("messages that are not objects change nothing, before or after the handshake", async t => {
  const host = await startHost(t);
  const junk = socket => { for (const text of ["null", "1", '"x"', "[]", "{"]) socket.send(text); };
  const real = await host.bridge();
  junk(real);
  await handshake(real, "chrome-extension");
  const raw = await host.client();
  junk(raw);
  const client = await handshake(raw, "mcp-client");
  real.on("message", data => { junk(real); junk(client); real.send(JSON.stringify({ id: JSON.parse(data).id, type: "response", ok: true, result: "ok" })); });
  assert.equal((await ask(client, "tabs.list")).result, "ok");
  assert.equal(host.child.exitCode, null);
});

test("the MCP client sends nothing but its hello to a listener that is not the Host", async t => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => server.close());
  const received = [];
  server.on("connection", socket => {
    socket.on("message", raw => received.push(JSON.parse(raw)));
    serveHost(socket, () => {}, "2".repeat(64));
  });
  const client = new ChromeBridgeClient(`ws://127.0.0.1:${server.address().port}`);
  t.after(() => client.close());
  await assert.rejects(client.call("tabs.list", { secret: 1 }), /did not prove/);
  await delay(50);
  assert.deepEqual(received.map(m => m.type), ["hello"]);
});

// The shipped service worker against a scripted listener.
async function worker() {
  const sent = [], asked = [];
  let socket, closed = false;
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) { sent.push(JSON.parse(data)); }
    close() { closed = true; this.readyState = 3; }
  }
  const listener = { addListener() {} };
  const key = ensureKey();
  const machine = JSON.parse(readFileSync("extension/bridge-connection.machine.json", "utf8"));
  const debuggerMachine = JSON.parse(readFileSync("extension/bridge-debugger.machine.json", "utf8"));
  const context = {
    TextEncoder, Uint8Array, crypto: webcrypto, WebSocket: FakeWebSocket, console,
    clearTimeout() {}, clearInterval() {}, setTimeout() {}, setInterval() {},
    fetch: async url => ({
      json: async () => url.endsWith("bridge-connection.machine.json")
        ? machine
        : url.endsWith("bridge-debugger.machine.json") ? debuggerMachine : { key },
    }),
    chrome: {
      runtime: { onStartup: listener, onInstalled: listener, getURL: path => path },
      action: { onClicked: listener }, alarms: { create() {}, onAlarm: listener },
      debugger: { onDetach: listener, onEvent: listener }, tabs: { onRemoved: listener, onUpdated: listener },
      management: { getAll: async () => { asked.push("extensions.list"); return []; } },
    },
  };
  vm.runInNewContext(readFileSync("extension/service-worker.js", "utf8"), context);
  while (!socket) await Promise.resolve();
  socket.onopen();
  const deliver = message => socket.onmessage({ data: JSON.stringify(message) });
  return { sent, asked, deliver, key, closed: () => closed };
}
const request = { id: "r", type: "request", method: "extensions.list" };

test("the Bridge executes nothing for a listener that is not the Host", async () => {
  const early = await worker();
  await early.deliver(request);
  const wrong = await worker();
  await wrong.deliver({ type: "challenge", nonce: "0".repeat(32), proof: "0".repeat(64) });
  await wrong.deliver(request);
  for (const fake of [early, wrong]) {
    assert.equal(fake.closed(), true);
    assert.deepEqual([fake.asked, fake.sent.map(m => m.type)], [[], ["hello"]]);
  }
});

test("the Bridge answers the owner's Host and then serves its requests", async () => {
  const fx = await worker();
  const [{ nonce }] = fx.sent, hostNonce = "3".repeat(32);
  await fx.deliver({ type: "challenge", nonce: hostNonce, proof: proof(fx.key, "host", "chrome-extension", nonce, hostNonce) });
  assert.equal(fx.sent[1].proof, proof(fx.key, "peer", "chrome-extension", nonce, hostNonce));
  await fx.deliver(request);
  assert.deepEqual(fx.asked, ["extensions.list"]);
  assert.equal(fx.sent[2].ok, true);
});
