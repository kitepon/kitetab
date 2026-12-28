#!/usr/bin/env node
// Native Messaging host: a pipe between the KiteTab add-on (stdio) and CDP clients (loopback WebSocket),
// serving the same ports and endpoint file as the relay. Contract: docs/design.md, "Extension bridge".
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { frames, joiner } from './extension/chunk.js';
import { DEFAULT_STATE_FILE, isLive, peekState, writeState } from './state.mjs';

const PROTOCOL = 1;
const TO_EXTENSION_LIMIT = 1_000_000; // Chrome refuses a bigger message to an extension
const optional = (file) => { try { return JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8')); } catch { return undefined; } };
const config = optional('./config.json') ?? {};
const version = config.version ?? optional('./package.json')?.version;
const stateFile = config.stateFile ?? DEFAULT_STATE_FILE;
const port = Number(config.port ?? 0);

const toExtension = (message) => {
  for (const frame of frames(message, TO_EXTENSION_LIMIT)) {
    const body = Buffer.from(JSON.stringify(frame));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    process.stdout.write(head);
    process.stdout.write(body);
  }
};

let serving = null; // { server, token, clients } while this host owns the endpoint
const closing = new Map(); // request id -> done
let nextId = 0;

function listen() {
  const token = randomBytes(16).toString('hex');
  const proofKey = randomBytes(32).toString('hex');
  const bearer = Buffer.from(`Bearer ${token}`);
  const clients = new Map();
  const server = createServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
  const allowed = (req) => {
    const given = Buffer.from(req.headers.authorization ?? '');
    const own = server.address().port;
    return !req.headers.origin && [`127.0.0.1:${own}`, `localhost:${own}`].includes(req.headers.host)
      && given.length === bearer.length && timingSafeEqual(given, bearer);
  };
  wss.on('headers', (headers, req) => {
    const nonce = req.headers['x-kitetab-nonce'];
    if (typeof nonce === 'string' && /^[0-9a-f]{16,128}$/i.test(nonce)) {
      headers.push(`X-KiteTab-Proof: ${createHmac('sha256', Buffer.from(proofKey, 'hex')).update(nonce, 'ascii').digest('hex')}`);
    }
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const [, scope, verb] = req.url.match(/^\/devtools\/browser\/([A-Za-z0-9_-]{1,64})(\/close|\/shutdown)?$/) ?? [];
    if (!scope || !allowed(req)) return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (verb === '/shutdown') { // another profile takes over: give up the endpoint, stay connected to Chrome
        ws.close(1000);
        release();
        return void toExtension({ t: 'state', state: 'standby_other_profile' });
      }
      if (verb === '/close') {
        if (scope === '_probe') return void ws.close(1000);
        const r = ++nextId;
        const done = () => { closing.delete(r); clearTimeout(timer); ws.close(1000); };
        const timer = setTimeout(done, 5000);
        closing.set(r, done);
        return void toExtension({ t: 'closeScope', scope, r });
      }
      const c = ++nextId;
      clients.set(c, ws);
      toExtension({ t: 'open', c, scope });
      ws.on('message', (data) => {
        let message;
        try { message = JSON.parse(data); } catch { return; }
        if (typeof message?.method !== 'string' || (message.params !== undefined && (typeof message.params !== 'object' || message.params === null))) return;
        toExtension({ t: 'cdp', c, m: message });
      });
      ws.on('close', () => { if (clients.delete(c)) toExtension({ t: 'gone', c }); });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, token, proofKey, clients }));
  });
}

function release() {
  if (!serving) return;
  const { server, clients } = serving;
  serving = null;
  server.close();
  const open = [...clients.values()];
  clients.clear();
  for (const ws of open) ws.close(1001, 'KiteTab moved to another profile');
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// Two hosts starting together must not both believe they own the file.
async function locked(fn) {
  const lock = `${stateFile}.lock`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  for (;;) {
    try { closeSync(openSync(lock, 'wx', 0o600)); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
      if (age > 20_000) rmSync(lock, { force: true });
      else await pause(100);
    }
  }
  try { return await fn(); } finally { rmSync(lock, { force: true }); }
}

async function take(force) {
  if (serving) return toExtension({ t: 'state', state: 'ready' });
  try {
    await locked(async () => {
      const other = peekState(stateFile);
      if (other && (await isLive(other))) {
        if (!force) return toExtension({ t: 'state', state: 'standby_other_profile' });
        await new Promise((resolve) => {
          const ws = new WebSocket(`${other.url}/_kitetab/shutdown`, { headers: { Authorization: `Bearer ${other.token}` }, handshakeTimeout: 2000 });
          ws.on('close', resolve);
          ws.on('error', resolve);
        });
        for (let i = 0; i < 20 && (await isLive(other)); i++) await pause(100);
      }
      const next = await listen();
      writeState(stateFile, {
        url: `ws://127.0.0.1:${next.server.address().port}/devtools/browser`,
        token: next.token, proofKey: next.proofKey, version, mode: 'extension',
      });
      serving = next;
      toExtension({ t: 'state', state: 'ready' });
    });
  } catch (e) {
    console.error(e.message);
    toExtension({ t: 'state', state: 'disconnected', error: e.message });
  }
}

function onExtension(message) {
  switch (message.t) {
    case 'claim': return void take(true);
    case 'cdp': {
      const ws = serving?.clients.get(message.c);
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message.m));
      return;
    }
    case 'close': return void serving?.clients.get(message.c)?.close(message.code, message.reason);
    case 'done': return void closing.get(message.r)?.();
  }
}

function exit() {
  if (serving && peekState(stateFile)?.token === serving.token) rmSync(stateFile, { force: true });
  process.exit(0);
}

const join = joiner();
let chunks = [], held = 0, need = null;
process.stdin.on('data', (data) => {
  chunks.push(data);
  held += data.length;
  for (;;) {
    if (held < (need ?? 4)) return;
    const all = Buffer.concat(chunks);
    const size = need ?? 4;
    const taken = all.subarray(0, size);
    chunks = [all.subarray(size)];
    held -= size;
    if (need === null) need = taken.readUInt32LE(0);
    else {
      need = null;
      const message = join(JSON.parse(taken.toString()));
      if (message) onExtension(message);
    }
  }
});
process.stdin.on('end', exit);
process.stdout.on('error', exit);
process.on('SIGTERM', exit);
process.on('SIGINT', exit);

toExtension({ t: 'hello', protocolVersion: PROTOCOL, version });
take(false);
