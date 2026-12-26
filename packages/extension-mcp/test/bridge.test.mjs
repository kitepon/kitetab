// The MCP side's Host socket: parallel first calls share one connection, and a failed attempt can be retried.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import { WebSocketServer } from "ws";

const { ChromeBridgeClient } = await import("../dist/bridge.js");
import { serveHost } from "./fixtures/peer.mjs";

test("parallel first calls open one socket and all succeed", async t => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  let sockets = 0;
  server.on("connection", socket => {
    sockets++;
    serveHost(socket, ({ id, method }) => socket.send(JSON.stringify({ id, type: "response", ok: true, result: method })));
  });
  const client = new ChromeBridgeClient(`ws://127.0.0.1:${server.address().port}`);
  t.after(() => { client.close(); server.close(); });
  assert.deepEqual(await Promise.all(["a", "b", "c", "d"].map(method => client.call(method))), ["a", "b", "c", "d"]);
  assert.equal(sockets, 1);
});

test("a timed-out connect drops its socket and the next call tries again", async t => {
  const accepted = [];
  const server = net.createServer(socket => accepted.push(socket)).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { for (const socket of accepted) socket.destroy(); server.close(); });
  const client = new ChromeBridgeClient(`ws://127.0.0.1:${server.address().port}`);
  for (let attempt = 1; attempt <= 2; attempt++) {
    await assert.rejects(client.connect(200), /timed out/);
    assert.equal(accepted.length, attempt);
    const socket = accepted.at(-1);
    if (!socket.destroyed) await once(socket.resume(), "close");
  }
});
