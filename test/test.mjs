// Self-check against a fake Chrome: node test/test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { forward } from '../bin/forwarder.mjs';
import { findOnPath, sshProgram, system32 } from '../programs.mjs';
import { peekState } from '../state.mjs';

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
async function startRelay(nodeArgs = []) {
  const p = spawn(process.execPath, [...nodeArgs, here + 'relay.mjs', '--user-data-dir', dir, '--port', '0', '--state-file', stateFile], { stdio: ['ignore', 'pipe', 'inherit'] });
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

// Windows program paths: never the current or a relative directory.
const env = { PATH: '.;rel;"C:\\repo";C:\\tools', SystemRoot: 'C:\\Windows' };
assert.equal(system32('whoami.exe', env), 'C:\\Windows\\System32\\whoami.exe');
assert.equal(findOnPath('ssh.exe', { env, cwd: 'c:\\REPO', exists: () => true }), 'C:\\tools\\ssh.exe');
assert.equal(findOnPath('ssh.exe', { env: { PATH: '.;C:\\repo' }, cwd: 'C:\\repo', exists: () => true }), null);
assert.equal(sshProgram({ env, cwd: 'C:\\repo', exists: () => true }), 'C:\\Windows\\System32\\OpenSSH\\ssh.exe');

// KITETAB_UPSTREAM_URL and KITETAB_IDLE_EXIT_MS, against a fake remote endpoint.
async function explicitUpstream() {
  const state = join(dir, 'explicit', 'endpoint');
  const argv = [here + 'relay.mjs', '--port', '0', '--state-file', state];
  const envWith = (extra) => ({ ...process.env, KITETAB_UPSTREAM_URL: undefined, KITETAB_UPSTREAM_HEADERS: undefined, KITETAB_IDLE_EXIT_MS: undefined, ...extra });
  let mode = 'ok', seen;
  const held = new Set();
  const remote = new WebSocketServer({ noServer: true });
  const server = createHttpServer();
  server.on('upgrade', (req, socket, head) => {
    seen = req.headers;
    held.add(socket);
    socket.on('error', () => {});
    const refuse = (body, length = Buffer.byteLength(body)) => socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${body}`);
    if (mode === 'refuse') return void refuse('  QUOTA_EXCEEDED\r\n  try   later ');
    if (mode === 'empty') return void refuse('');
    if (mode === 'stall') return void refuse('partial', 100);
    if (mode === 'mute') return;
    remote.handleUpgrade(req, socket, head, (ws) => ws.on('message', (d) => {
      const { id, sessionId, method } = JSON.parse(d);
      if (mode === 'close') return ws.close(1008, 'BROWSER_CAPACITY_REACHED');
      ws.send(JSON.stringify({ id, sessionId, result: method === 'Target.attachToBrowserTarget' ? { sessionId: 'B' } : { targetId: 'R1' } }));
    }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}/session?key=URLSECRET`;

  // Bad values: exit 64, one line, no secret.
  for (const extra of [
    { KITETAB_UPSTREAM_URL: '' }, { KITETAB_UPSTREAM_URL: 'http://h/?key=URLSECRET' }, { KITETAB_UPSTREAM_URL: url + '#f' }, { KITETAB_UPSTREAM_URL: 'URLSECRET' },
    { KITETAB_UPSTREAM_HEADERS: '{}' },
    ...['{"Authorization": HDRSECRET', '["HDRSECRET"]', 'null', '{"a":1}', '{"bad name":"HDRSECRET"}', '{"x":"HDRSECRET\\r\\n"}']
      .map((KITETAB_UPSTREAM_HEADERS) => ({ KITETAB_UPSTREAM_URL: url, KITETAB_UPSTREAM_HEADERS })),
    ...['', '0', '-1', '1.5', '2147483648'].map((KITETAB_IDLE_EXIT_MS) => ({ KITETAB_UPSTREAM_URL: url, KITETAB_IDLE_EXIT_MS })),
  ]) {
    const out = spawnSync(process.execPath, argv, { env: envWith(extra), encoding: 'utf8', timeout: 10000 });
    assert.equal(out.status, 64, JSON.stringify(extra));
    assert.match(out.stderr, /^kitetab: KITETAB_(UPSTREAM|IDLE)[^\n]*\n$/);
    assert.ok(!/SECRET/.test(out.stderr), out.stderr);
  }

  // The 60 s handshake timeout, shortened from outside: the relay has no setting for it.
  const fast = 'import http from "node:http"; const real = http.request; http.request = (o, ...rest) => { if (o.timeout === 60000) o.timeout = 300; return real(o, ...rest); };';
  let errors = '';
  const start = async (extra) => {
    const p = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(fast), ...argv], { env: envWith({ KITETAB_UPSTREAM_URL: url, ...extra }), stdio: ['ignore', 'pipe', 'pipe'] });
    p.stderr.on('data', (d) => { errors += d; });
    const exited = new Promise((r) => p.once('exit', r));
    await new Promise((r, j) => { p.stdout.once('data', r); p.once('exit', () => j(new Error(`relay exited: ${errors}`))); });
    return { p, exited, ...JSON.parse(readFileSync(state, 'utf8')) };
  };
  let explicit, idle;
  try {
    explicit = await start({ KITETAB_UPSTREAM_HEADERS: '{"Authorization":"Bearer HDRSECRET"}' });
    for (const [next, reason] of [
      ['refuse', 'QUOTA_EXCEEDED try later'], ['empty', 'upstream refused: HTTP 403'],
      ['stall', 'upstream error: Opening handshake has timed out'], ['mute', 'upstream error: Opening handshake has timed out'],
      ['close', 'BROWSER_CAPACITY_REACHED'],
    ]) {
      mode = next;
      assert.deepEqual(await client(explicit).closed, [1011, reason], next);
      mode = 'ok';
      const fresh = client(explicit);
      await fresh.opened;
      assert.ok((await fresh.send('Target.createTarget', {})).result, `a fresh client after ${next}`);
      // Drop the good upstream so the next mode gets its own attempt.
      for (const socket of held) socket.destroy();
      held.clear();
      await fresh.closed;
    }
    assert.equal(seen.authorization, 'Bearer HDRSECRET');
    assert.ok(errors.includes('QUOTA_EXCEEDED try later\n') && errors.includes('BROWSER_CAPACITY_REACHED\n'), errors);
    assert.ok(!/SECRET/.test(errors), errors);

    // Idle exit: not while a client is connected, and /close restarts the window.
    idle = await start({ KITETAB_IDLE_EXIT_MS: '1000' });
    const busy = client(idle);
    await busy.opened;
    await sleep(1500);
    assert.equal(idle.p.exitCode, null, 'held while a client is connected');
    busy.ws.close();
    await busy.closed;
    await sleep(600);
    await client(idle, 'a/close').closed;
    await sleep(600);
    assert.equal(idle.p.exitCode, null, '/close re-arms');
    assert.equal(await idle.exited, 0);
    const lonely = await start({ KITETAB_IDLE_EXIT_MS: '1' });
    assert.equal(await lonely.exited, 0, 'exits with no client ever');
  } finally {
    explicit?.p.kill();
    idle?.p.kill();
    for (const socket of held) socket.destroy();
    server.close();
  }
}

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

  // Ownership proof: an HMAC of the client's nonce under proofKey, never under the token.
  const proofOf = async (nonce) => {
    const ws = new WebSocket(relay.url + '/proof', { headers: nonce === undefined ? auth : { ...auth, 'X-KiteTab-Nonce': nonce } });
    let proof;
    ws.once('upgrade', (res) => { proof = res.headers['x-kitetab-proof']; }); // 'open' follows in the same tick
    await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
    ws.close(); await new Promise((r) => ws.once('close', r));
    return proof;
  };
  const hmac = (key, nonce) => createHmac('sha256', Buffer.from(key, 'hex')).update(nonce, 'ascii').digest('hex');
  assert.equal(relay.version, JSON.parse(readFileSync(here + 'package.json', 'utf8')).version);
  assert.match(relay.proofKey, /^[0-9a-f]{64}$/);
  assert.notEqual(relay.proofKey, relay.token);
  for (const nonce of ['0123456789abcdef', 'AB'.repeat(64)]) {
    const proof = await proofOf(nonce);
    assert.equal(proof, hmac(relay.proofKey, nonce));
    assert.notEqual(proof, hmac(relay.token, nonce));
  }
  for (const nonce of [undefined, '', 'a'.repeat(15), 'a'.repeat(129), 'g'.repeat(16), '0123456789abcdef, 0123456789abcdef']) {
    assert.equal(await proofOf(nonce), undefined, `no proof for ${nonce}`);
  }

  const probe = join(dir, 'probe.json');
  const read = (extra) => { writeFileSync(probe, JSON.stringify({ url: relay.url, token: relay.token, ...extra })); return peekState(probe); };
  assert.equal(read({ proofKey: relay.proofKey }).proofKey, relay.proofKey);
  assert.ok(read({}), 'an endpoint file from an older relay');
  for (const proofKey of ['', 'ab'.repeat(15), 'a'.repeat(33), 'AB'.repeat(16), 'zz'.repeat(16), null, 1, ['ab'.repeat(16)]]) {
    assert.equal(read({ proofKey }), null, `rejects proofKey ${JSON.stringify(proofKey)}`);
  }

  for (const version of ['0.1.3', '1.2.3-rc.1']) assert.equal(read({ version }).version, version);
  for (const version of ['', '0.1', 'v0.1.3', null, 13]) assert.equal(read({ version }), null, `rejects version ${JSON.stringify(version)}`);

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
  // Clients that arrive together share one attempt, owner checks included.
  const before1 = connections;
  const c = client(relay), c2 = client(relay, 'c2'); await c.opened; await c2.opened;
  assert.ok((await c.send('Target.createTarget', {})).result);
  assert.ok((await c2.send('Target.createTarget', {})).result);
  assert.equal(connections, before1 + 1, 'one upstream connection');
  c2.ws.close();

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

  // A port nobody listens on, and one that is no port.
  const closedPort = await new Promise((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
  stopChrome(); await fresh.closed;
  for (const [text, reason] of [[closedPort, `upstream error: connect ECONNREFUSED 127.0.0.1:${closedPort}`], [0, 'DevToolsActivePort is incomplete'], [65536, 'DevToolsActivePort is incomplete']]) {
    writeFileSync(join(dir, 'DevToolsActivePort'), text + '\n/devtools/browser/x\n');
    assert.deepEqual(await client(relay).closed, [1011, reason]);
  }

  // A long non-ASCII reason must not crash the daemon.
  rmSync(join(dir, 'DevToolsActivePort'));
  const d = client(relay);
  assert.equal((await d.closed)[0], 1011);
  assert.equal(relay.p.exitCode, null);

  // A peer that sends junk, or resets a refused upgrade, changes nothing.
  stopChrome = await fakeChrome();
  const junk = client(relay); await junk.opened;
  for (const text of ['null', '1', '"x"', '[]', '{', '{"id":1,"method":"Page.enable","params":null}', '{"id":1,"method":5}']) junk.ws.send(text);
  assert.ok((await junk.send('Target.createTarget', {})).result);
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => {
      const socket = connect(Number(new URL(relay.url).port), '127.0.0.1', () => {
        socket.write('GET /devtools/browser/a HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
        socket.resetAndDestroy();
        r();
      });
    });
  }
  await sleep(100);
  assert.equal(relay.p.exitCode, null);

  // A running launcher keeps working across a restart; a token from before is refused.
  const local = await forward('keep', stateFile);
  const base = local.url.replace(/\/keep$/, '');
  const through = async () => {
    const x = client({ url: base, token: local.token }, 'keep');
    const code = await x.opened;
    if (code === 101) assert.ok((await x.send('Target.createTarget', {})).result);
    x.ws.close();
    return code;
  };
  assert.equal(await through(), 101);
  const before = relay.token;
  for (const headers of [{}, { Authorization: 'Bearer ' + before }]) {
    assert.equal(await client({ url: base }, 'keep', headers).opened, 403, 'the forwarder takes its own token only');
  }
  assert.equal(await client({ url: base, token: local.token }, 'other').opened, 403, 'and its own scope only');
  const down = new Promise((r) => relay.p.once('exit', r));
  relay.p.kill();
  await down;
  stopChrome();
  stopChrome = await fakeChrome();
  relay = await startRelay();
  assert.notEqual(relay.token, before);
  assert.equal(await client(relay, 'a', { Authorization: 'Bearer ' + before }).opened, 403);
  assert.equal(await through(), 101);
  local.server.close();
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

  // Another user's listener, or another user's accepting socket (a stand-in uid): refused, and no command is sent.
  if (process.platform === 'linux') {
    for (const [patch, opened] of [['process.getuid = () => 4242', 0], ['const u = process.getuid(); let n = 0; process.getuid = () => (n++ ? 4242 : u)', 1]]) {
      relay = await startRelay(['--import', 'data:text/javascript,' + encodeURIComponent(patch)]);
      const connectedBefore = connections, sentBefore = got.length;
      const [, why] = await Promise.race([client(relay).closed, sleep(10000).then(() => [0, 'not refused'])]);
      assert.match(why, /^upstream error: connect ECONNREFUSED 127\.0\.0\.1:\d+$/);
      assert.equal(connections - connectedBefore, opened);
      assert.equal(got.length, sentBefore);
      relay.p.kill();
    }
  }
  await explicitUpstream();
  console.log('ALL PASS');
} finally {
  relay.p.kill();
  stopChrome();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
