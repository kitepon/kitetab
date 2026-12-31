// Self-check of the Native Messaging host, speaking to it as Chrome would: node test/test-host.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { frames, joiner } from '../extension/chunk.js';
import { isLive, peekState } from '../state.mjs';

const host = fileURLToPath(new URL('../native-host.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'kitetab-host-'));
const stateFile = join(dir, 'state', 'endpoint');
const hosts = [];

function start() {
  const child = spawn(process.execPath, [host], { env: { ...process.env, KITETAB_STATE_FILE: stateFile }, stdio: ['pipe', 'pipe', 'inherit'] });
  const got = [], waiting = [];
  const join_ = joiner();
  let buffer = Buffer.alloc(0);
  child.stdout.on('data', (data) => {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
      const size = buffer.readUInt32LE(0);
      assert.ok(size < 1_000_000);
      const message = join_(JSON.parse(buffer.subarray(4, 4 + size)));
      buffer = buffer.subarray(4 + size);
      if (message) got.push(message);
    }
    for (const w of [...waiting]) w();
  });
  const next = (match) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no message: ${match}`)), 10_000);
    const look = () => {
      const at = got.findIndex(match);
      if (at < 0) return;
      clearTimeout(timer);
      waiting.splice(waiting.indexOf(look), 1);
      resolve(got.splice(at, 1)[0]);
    };
    waiting.push(look);
    look();
  });
  const send = (message) => {
    for (const frame of frames(message, 32 * 1024 * 1024)) {
      const body = Buffer.from(JSON.stringify(frame));
      const head = Buffer.alloc(4);
      head.writeUInt32LE(body.length);
      child.stdin.write(Buffer.concat([head, body]));
    }
  };
  const h = { child, next, send, exited: new Promise((r) => child.on('exit', r)) };
  hosts.push(h);
  return h;
}
const ws = (path, token) => new Promise((resolve, reject) => {
  const socket = new WebSocket(`${peekState(stateFile).url}/${path}`, { headers: { Authorization: `Bearer ${token ?? peekState(stateFile).token}` } });
  socket.on('open', () => resolve(socket));
  socket.on('error', reject);
});
const ready = (m) => m.t === 'state' && m.state === 'ready';

try {
  const first = start();
  assert.equal((await first.next((m) => m.t === 'hello')).protocolVersion, 1);
  await first.next(ready);
  const state = peekState(stateFile);
  assert.equal(state.mode, 'extension');
  assert.ok(await isLive(state));
  await assert.rejects(ws('ab-a', 'a'.repeat(32)), /403/);

  const client = await ws('ab-a');
  const open = await first.next((m) => m.t === 'open');
  assert.equal(open.scope, 'ab-a');
  client.send(JSON.stringify({ id: 1, method: 'Browser.getVersion', params: { big: '日本"'.repeat(700_000) } }));
  const command = await first.next((m) => m.t === 'cdp');
  assert.equal(command.m.params.big.length, 2_100_000);
  const reply = new Promise((r) => client.once('message', (d) => r(JSON.parse(d))));
  first.send({ t: 'cdp', c: open.c, m: { id: 1, result: { ok: true } } });
  assert.deepEqual(await reply, { id: 1, result: { ok: true } });

  const closed = ws('ab-a/close');
  const request = await first.next((m) => m.t === 'closeScope');
  first.send({ t: 'done', r: request.r });
  await new Promise(async (r) => (await closed).on('close', r));

  // A second profile waits; "use this profile" takes the endpoint over.
  const second = start();
  await second.next((m) => m.t === 'state' && m.state === 'standby_other_profile');
  assert.equal(peekState(stateFile).token, state.token);
  const dropped = new Promise((r) => client.on('close', r));
  second.send({ t: 'claim' });
  await second.next(ready);
  await first.next((m) => m.t === 'state' && m.state === 'standby_other_profile');
  assert.equal(await dropped, 1001);
  assert.notEqual(peekState(stateFile).token, state.token);

  // The one that no longer owns the file leaves it; the owner removes it.
  first.child.stdin.end();
  await first.exited;
  assert.ok(existsSync(stateFile));
  second.child.stdin.end();
  await second.exited;
  assert.ok(!existsSync(stateFile));
  console.log('ALL PASS');
} finally {
  for (const h of hosts) h.child.kill();
  rmSync(dir, { recursive: true, force: true });
}
