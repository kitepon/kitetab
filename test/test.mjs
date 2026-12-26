// Self-check against a fake Chrome: node test/test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

const here = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'relay-test-'));
const stateFile = join(dir, 'state', 'endpoint');
const got = [], closedTargets = [];
let connections = 0, slowCreate = null;

// hold: keep the upgrade pending, like Chrome's Allow prompt.
let hold = null, n = 0;
async function fakeChrome() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', verifyClient: (info, done) => (hold ? hold.push(() => done(true)) : done(true)) });
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => (connections++, ws.on('message', (d) => {
    const { id, method, sessionId, params } = JSON.parse(d);
    got.push(method);
    if (method === 'Target.closeTarget') closedTargets.push(params.targetId);
    const result = method === 'Target.createTarget' ? { targetId: 'T' + ++n }
      : /attachTo/.test(method) ? { sessionId: 'S' + ++n } : method === 'Target.getTargets' ? { targetInfos: [] } : {};
    const answer = () => ws.send(JSON.stringify({ id, sessionId, result }));
    if (method === 'Target.createTarget' && slowCreate) slowCreate.push(answer);
    else answer();
  })));
  writeFileSync(join(dir, 'DevToolsActivePort'), wss.address().port + '\n/devtools/browser/x\n');
  return () => { for (const c of wss.clients) c.terminate(); wss.close(); };
}
async function startRelay() {
  const p = spawn(process.execPath, [here + 'relay.mjs', '--user-data-dir', dir, '--port', '0', '--state-file', stateFile], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r, j) => { p.stdout.once('data', r); p.once('exit', () => j(new Error('relay exited'))); });
  return { p, ...JSON.parse(readFileSync(stateFile, 'utf8')) };
}
function client(relay, scope = 'a', headers = { Authorization: 'Bearer ' + relay.token }) {
  const ws = new WebSocket(relay.url + '/' + scope, { headers });
  let id = 0; const wait = new Map();
  ws.on('message', (d) => { const m = JSON.parse(d); wait.get(m.id)?.(m); });
  ws.on('error', () => {});
  const opened = new Promise((r) => { ws.once('open', () => r(101)); ws.once('unexpected-response', (q, res) => r(res.statusCode)); });
  const closed = new Promise((r) => ws.once('close', (code, why) => r([code, String(why)])));
  const send = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  return { ws, opened, closed, send };
}
const status = (url, path, headers) => new Promise((r) => request({ port: new URL(url).port, host: '127.0.0.1', path, headers }, (res) => { res.resume(); r(res.statusCode); }).end());

let stopChrome = await fakeChrome();
let relay = await startRelay();
try {
  if (process.platform !== 'win32') {
    assert.equal(statSync(stateFile).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'state')).mode & 0o777, 0o700);
  }
  assert.ok(!relay.url.includes(relay.token), 'no token in the URL');
  assert.equal(await status(relay.url, '/json/version', {}), 404);
  assert.equal(got.length, 0, 'no upstream connection at boot');
  const auth = { Authorization: 'Bearer ' + relay.token };
  for (const headers of [{}, { Authorization: 'Bearer nope' }, { ...auth, Origin: 'http://evil.example' }, { ...auth, Host: 'rebound.example' }]) {
    assert.equal(await client(relay, 'a', headers).opened, 403);
  }

  const a = client(relay, 'a'), b = client(relay, 'b');
  await a.opened; await b.opened;
  const { result: { targetId } } = await a.send('Target.createTarget', { url: 'about:blank' });
  assert.match((await b.send('Target.closeTarget', { targetId })).error.message, /not an AI-owned tab/);
  assert.ok((await a.send('Target.closeTarget', { targetId })).result, 'owner closes its tab');

  // Tab cleanup: a named scope keeps its tabs on disconnect; Browser.close and mcp-* disconnect close them.
  const newTab = async (c) => (await c.send('Target.createTarget', {})).result.targetId;
  const open = async (scope) => { const c = client(relay, scope); await c.opened; return c; };
  const kept = await open('keep'), keptTab = await newTab(kept), otherTab = await newTab(b);
  kept.ws.close(); await kept.closed; await sleep(100);
  assert.ok(!closedTargets.includes(keptTab), 'named scope survives disconnect');
  const m = await open('mcp-0123456789abcdef'), mTab = await newTab(m);
  m.ws.close(); await m.closed; await sleep(100);
  assert.ok(closedTargets.includes(mTab), 'mcp scope closed on disconnect');
  const again = await open('keep'), second = await newTab(again);
  slowCreate = [];
  again.send('Target.createTarget', {}); await sleep(100);
  const late = slowCreate; slowCreate = null;
  assert.ok((await again.send('Browser.close')).result);
  late[0](); await sleep(100);
  assert.ok(closedTargets.includes(keptTab) && closedTargets.includes(second), 'Browser.close closes own tabs');
  assert.equal(closedTargets.at(-1), 'T' + n, 'a tab created after the close is closed too');
  assert.ok(!closedTargets.includes(otherTab), 'other scopes untouched');
  const viaClose = await open('keep'), third = await newTab(viaClose);
  viaClose.ws.close(); await viaClose.closed;
  await client(relay, 'keep/close').closed;
  assert.ok(closedTargets.includes(third) && !closedTargets.includes(otherTab), '/close');

  // Chrome restart: clients are closed, the next one reconnects to the new port.
  stopChrome();
  await a.closed;
  stopChrome = await fakeChrome();
  const c = client(relay); await c.opened;
  assert.ok((await c.send('Target.createTarget', {})).result);

  // A client that gives up while Allow is pending never has its commands replayed.
  stopChrome(); await c.closed;
  hold = [];
  stopChrome = await fakeChrome();
  const gaveUp = client(relay); await gaveUp.opened; gaveUp.send('Page.navigate', {}); await sleep(200); gaveUp.ws.close(); await gaveUp.closed;
  // Chrome restarts while still pending: the stale attempt is replaced.
  const stale = client(relay); await stale.opened; await sleep(100);
  const stopOld = stopChrome;
  hold = null;
  stopChrome = await fakeChrome();
  const fresh = client(relay); await fresh.opened;
  assert.match((await stale.closed)[1], /Chrome restarted/);
  assert.ok((await fresh.send('Target.createTarget', {})).result);
  assert.ok(!got.includes('Page.navigate'), 'no replay');
  stopOld();

  // A long non-ASCII reason must not crash the daemon.
  stopChrome(); await fresh.closed;
  rmSync(join(dir, 'DevToolsActivePort'));
  const d = client(relay);
  assert.equal((await d.closed)[0], 1011);
  assert.equal(relay.p.exitCode, null);

  // Relay restart keeps the token.
  relay.p.kill();
  const before = relay.token;
  stopChrome = await fakeChrome();
  relay = await startRelay();
  assert.equal(relay.token, before);
  const seen = connections;
  await client(relay, 'keep/close').closed;
  assert.equal(connections, seen, '/close never opens upstream (no Allow prompt)');
  assert.equal(await client(relay, 'x/shutdown', { Authorization: 'Bearer nope' }).opened, 403);
  const exited = new Promise((r) => relay.p.once('exit', r));
  // With a live upstream and a throwaway-scope client owning a tab: still exit 0, and close no tab.
  const last = client(relay, 'mcp-0123456789abcdef'); await last.opened;
  await last.send('Target.createTarget', {});
  const closedBefore = closedTargets.length;
  assert.equal((await client(relay, 'x/shutdown').closed)[0], 1000);
  assert.equal(await exited, 0, 'shutdown exits 0');
  assert.equal(closedTargets.length, closedBefore, 'shutdown closes no tab');
  console.log('ALL PASS');
} finally {
  relay.p.kill();
  stopChrome();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
