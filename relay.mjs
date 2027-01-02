#!/usr/bin/env node
// Non-focus CDP relay. Contract and tables: docs/design.md
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, validateHeaderName, validateHeaderValue } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { WebSocket, WebSocketServer } from 'ws';
import { verifyListener, verifyPeer } from './port-owner.mjs';
import { DEFAULT_PORT, DEFAULT_STATE_FILE, fail, writeState } from './state.mjs';

const usage = 'usage: kitetab relay [--user-data-dir DIR] [--port N] [--state-file PATH] (node relay.mjs requires --user-data-dir unless KITETAB_UPSTREAM_URL is set)';
let opt;
try {
  ({ values: opt } = parseArgs({ options: {
    'user-data-dir': { type: 'string' }, port: { type: 'string', default: DEFAULT_PORT }, 'state-file': { type: 'string', default: DEFAULT_STATE_FILE },
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
  } }));
} catch (e) { fail(`${e.message.split('. ')[0]}. ${usage}`, 64); }
if (opt.help) { console.log(usage); process.exit(0); }
const { version } = createRequire(import.meta.url)('./package.json');
if (opt.version) { console.log(version); process.exit(0); }
// Peers send anything: only a JSON object is a message.
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Environment only, never argv: ps must not show them. No message quotes a value, which may hold a secret.
const { KITETAB_UPSTREAM_URL: upstreamUrl, KITETAB_UPSTREAM_HEADERS: upstreamHeaders, KITETAB_IDLE_EXIT_MS: idleExit } = process.env;
const explicit = upstreamUrl !== undefined; // the operator vouches for it: no DevToolsActivePort, no owner check
const upstreamOptions = { maxPayload: 256 * 1024 * 1024, perMessageDeflate: false };
if (explicit) {
  let url;
  try { url = new URL(upstreamUrl); } catch { /* reported below */ }
  if (!['ws:', 'wss:'].includes(url?.protocol) || url.hash) fail('KITETAB_UPSTREAM_URL must be a ws: or wss: URL without a #fragment', 64);
  upstreamOptions.handshakeTimeout = 60_000; // never for Chrome: its Allow prompt waits for a person
}
if (upstreamHeaders !== undefined) {
  if (!explicit) fail('KITETAB_UPSTREAM_HEADERS needs KITETAB_UPSTREAM_URL', 64);
  let headers;
  try { headers = JSON.parse(upstreamHeaders); } catch { /* the parser's message quotes the input */ }
  if (!isRecord(headers)) fail('KITETAB_UPSTREAM_HEADERS must be a JSON object of strings', 64);
  for (const [name, value] of Object.entries(headers)) {
    try {
      if (typeof value !== 'string') throw new TypeError();
      validateHeaderName(name);
      validateHeaderValue(name, value);
    } catch { fail(`KITETAB_UPSTREAM_HEADERS: bad header ${JSON.stringify(name)}`, 64); }
  }
  upstreamOptions.headers = headers;
}
if (idleExit !== undefined && !(/^\d+$/.test(idleExit) && Number(idleExit) >= 1 && Number(idleExit) <= 2147483647)) {
  fail('KITETAB_IDLE_EXIT_MS must be an integer from 1 to 2147483647', 64);
}
if (!explicit && !opt['user-data-dir']) fail(usage, 64);
if (!/^\d{1,5}$/.test(opt.port) || Number(opt.port) > 65535) fail(`bad --port: ${opt.port}`, 64);
const guard = readFileSync(new URL('./extension/popup-guard.js', import.meta.url), 'utf8');
const token = randomBytes(16).toString('hex'); // never read back: a token someone else captured dies with this start
const proofKey = randomBytes(32).toString('hex'); // never sent: answers a client's nonce so it can tell this relay from a port squatter

const owner = new Map();          // AI target id -> client scope that created it
const foreign = new Set();        // targets already judged not AI-owned (probing one emits events about it again)
let creating = 0;                 // createTarget calls in flight, any client: their events precede the reply
const clients = new Set();
const sessions = new Map();       // upstream sessionId -> client
const probes = new Map();         // probe sessionId -> child targetInfos
const pending = new Map();        // upstream id -> callback
const pages = new Set();          // owned page targets
const generation = new Map();     // scope -> times its tabs were closed: a later createTarget reply is closed too
const EPHEMERAL = /^mcp-[0-9a-f]{16,32}$/; // random per MCP process: nobody can reattach to its tabs
const keepalive = new Map();      // page targetId -> keeper sessionId, or a token while attaching
const keepers = new Map();        // keeper sessionId -> page targetId
const lifecycleMachine = JSON.parse(readFileSync(new URL('./relay-lifecycle.machine.json', import.meta.url), 'utf8'));
const nextLifecycle = (state, event) => lifecycleMachine.states[state]?.on?.[event]?.target ?? state;
const upstreamMachine = JSON.parse(readFileSync(new URL('./relay-upstream.machine.json', import.meta.url), 'utf8'));
const nextUpstream = (state, event) => upstreamMachine.states[state]?.on?.[event]?.target ?? state;
const clientMachine = JSON.parse(readFileSync(new URL('./relay-client.machine.json', import.meta.url), 'utf8'));
const nextClient = (state, event) => clientMachine.states[state]?.on?.[event]?.target ?? state;
const keepaliveMachine = JSON.parse(readFileSync(new URL('./relay-keepalive.machine.json', import.meta.url), 'utf8'));
const nextKeepalive = (state, event) => keepaliveMachine.states[state]?.on?.[event]?.target ?? state;
const keepaliveState = (targetId) => keepalive.get(targetId)?.state ?? keepaliveMachine.initial;
let upstream = null, ready = null, pendingUp = null, nextId = 0, port, lifecycle = lifecycleMachine.initial, upstreamState = upstreamMachine.initial, idleTimer;

// ws rejects a close reason over 123 bytes by throwing.
function clip(text) {
  const b = Buffer.from(text);
  if (b.length <= 120) return text;
  let n = 120;
  while ((b[n] & 0xc0) === 0x80) n--;
  return b.subarray(0, n).toString();
}

function devtoolsEndpoint() {
  let text;
  try {
    text = readFileSync(join(opt['user-data-dir'], 'DevToolsActivePort'), 'utf8');
  } catch (e) {
    throw new Error(e.code === 'EPERM' || e.code === 'EACCES'
      ? `${e.code} reading DevToolsActivePort: allow this node to access Chrome's data (macOS privacy settings)`
      : `${e.code} DevToolsActivePort: open Chrome, go to chrome://inspect/#remote-debugging and turn remote debugging on`);
  }
  const [p, path] = text.trim().split(/\r?\n/);
  if (!/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535 || !path?.startsWith('/')) throw new Error('DevToolsActivePort is incomplete');
  return { endpoint: `ws://127.0.0.1:${p}${path}`, port: Number(p) };
}

// Not a guard: a private screencast counts as a video consumer, so Chrome keeps producing frames for the
// hidden tab (without it rAF stalls after Input.insertText). Held only while a client is connected.
function ensureKeepalive(targetId) {
  if (!clients.size || keepaliveState(targetId) !== 'none') return;
  const entry = { state: nextKeepalive(keepaliveState(targetId), 'ATTACH'), session: null };
  keepalive.set(targetId, entry);
  send('Target.attachToTarget', { targetId, flatten: true }, undefined, ({ result }) => {
    const current = keepalive.get(targetId) === entry && entry.state === 'attaching';
    if (!result) {
      if (current) {
        entry.state = nextKeepalive(entry.state, 'ATTACH_FAILED');
        keepalive.delete(targetId);
      }
      return;
    }
    if (!current) return void send('Target.detachFromTarget', { sessionId: result.sessionId });
    entry.state = nextKeepalive(entry.state, 'ATTACH_OK');
    entry.session = result.sessionId;
    keepers.set(result.sessionId, targetId);
    send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 30 }, result.sessionId);
  });
}
function dropKeepalive(targetId) {
  const entry = keepalive.get(targetId);
  if (!entry) return;
  const wasScreencasting = entry.state === 'screencasting';
  entry.state = nextKeepalive(entry.state, 'DROP');
  keepalive.delete(targetId);
  if (!wasScreencasting || !entry.session) return;
  keepers.delete(entry.session);
  send('Target.detachFromTarget', { sessionId: entry.session });
}
function ownPage(targetId) {
  pages.add(targetId);
  ensureKeepalive(targetId);
}

// Pages only: owner also holds workers and frames that the human's tabs may share.
function closeScope(scope) {
  generation.set(scope, (generation.get(scope) ?? 0) + 1);
  return Promise.all([...pages].filter((id) => owner.get(id) === scope).map((targetId) => {
    dropKeepalive(targetId); pages.delete(targetId); owner.delete(targetId);
    return call('Target.closeTarget', { targetId });
  }));
}

function connect() {
  let found, unreadable;
  try { found = explicit ? { endpoint: upstreamUrl } : devtoolsEndpoint(); } catch (e) { unreadable = e; }
  // Chrome restarted while an attempt was still waiting for Allow: that attempt can never succeed.
  if (pendingUp && found && found.endpoint !== pendingUp.endpoint) pendingUp.abort('Chrome restarted');
  if (upstreamState !== 'none') return ready;
  if (unreadable) return Promise.reject(unreadable);
  const { endpoint, port: chromePort } = found;
  upstreamState = nextUpstream(upstreamState, explicit ? 'CONNECT_DIRECT' : 'VERIFY_LISTENER');
  // ready and pendingUp are set before anything is awaited: later clients join this attempt.
  return (ready = new Promise((resolve, reject) => {
    const abort = new AbortController(); // kills an owner check still running
    let ws, done = false;
    const down = (reason) => {
      if (done) return;
      done = true;
      abort.abort();
      upstream = ready = pendingUp = null;
      upstreamState = nextUpstream(upstreamState, 'DOWN');
      // One line a caller can capture: the reason only, never the URL or headers.
      if (explicit && lifecycle !== 'shutting_down') console.error(reason.replace(/[\x00-\x1f\x7f]+/g, ' '));
      lifecycle = nextLifecycle(lifecycle, 'UPSTREAM_LOST');
      for (const c of clients) c.ws.close(1011, clip(reason));
      for (const cb of pending.values()) cb({ error: { code: -32000, message: reason } });
      for (const entry of keepalive.values()) entry.state = nextKeepalive(entry.state, 'DROP');
      pending.clear(); sessions.clear(); probes.clear(); keepalive.clear(); keepers.clear();
      owner.clear(); pages.clear(); foreign.clear();
      creating = 0;
      reject(new Error(reason));
    };
    pendingUp = { endpoint, abort: (reason) => { down(reason); ws?.terminate(); } };
    const unverified = (verdict) => down(verdict === 'error'
      ? `upstream error: cannot verify listener owner on 127.0.0.1:${chromePort}`
      : `upstream error: connect ECONNREFUSED 127.0.0.1:${chromePort}`);
    // A refused upgrade carries the reason in its body.
    const onRefused = (_req, res) => {
      const chunks = [];
      let size = 0;
      const refused = () => {
        const body = Buffer.concat(chunks).subarray(0, 4096).toString().replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
        down(body || `upstream refused: HTTP ${res.statusCode}`);
        ws.terminate();
      };
      res.on('data', (d) => { chunks.push(d); if ((size += d.length) >= 4096) refused(); });
      res.on('end', refused);
      res.on('error', refused);
    };
    const open = async () => {
      if (!explicit) {
        // Another user can take the port a stopped Chrome left in the file: ask who listens, then who accepted.
        const listener = await verifyListener(chromePort, { signal: abort.signal });
        if (done) return;
        if (listener !== 'ok') return unverified(listener);
        upstreamState = nextUpstream(upstreamState, 'LISTENER_OK');
      }
      ws = new WebSocket(endpoint, upstreamOptions);
      if (explicit) ws.on('unexpected-response', onRefused);
      ws.on('open', async () => {
        if (done) return;
        if (!explicit) {
          upstreamState = nextUpstream(upstreamState, 'SOCKET_OPEN_VERIFY');
          const accepted = await verifyPeer(chromePort, ws._socket?.localPort, { signal: abort.signal });
          if (done) return;
          // terminate, not close: nothing more goes to a peer that is not ours.
          if (accepted !== 'ok') { unverified(accepted); return ws.terminate(); }
          upstreamState = nextUpstream(upstreamState, 'PEER_OK');
        } else {
          upstreamState = nextUpstream(upstreamState, 'SOCKET_OPEN_DIRECT');
        }
        upstream = ws;
        pendingUp = null;
        resolve();
        // Ownership pruning needs target events even with no client.
        send('Target.setDiscoverTargets', { discover: true });
      });
      ws.on('message', (d) => { const msg = parse(d); if (!done && upstream === ws && msg) onUpstream(msg); });
      ws.on('error', (e) => down(`upstream error: ${e.message}`));
      ws.on('close', (_code, why) => down((explicit && String(why)) || 'upstream closed'));
    };
    open().catch((e) => down(`upstream error: ${e.message}`));
  }));
}

function send(method, params = {}, sessionId, cb = () => {}) {
  if (upstreamState !== 'open' || upstream?.readyState !== WebSocket.OPEN) return cb({ error: { code: -32000, message: 'upstream closed' } });
  const id = ++nextId;
  pending.set(id, cb);
  upstream.send(JSON.stringify({ id, method, params, sessionId }));
}
const call = (method, params, sessionId) => new Promise((r) => send(method, params, sessionId, r));

const ownerOf = (t) => owner.get(t.targetId) ?? (t.openerId ? owner.get(t.openerId) : undefined);

// Puppeteer attaches the "tab" target first; its id differs from the page id that createTarget returned.
async function classify(info, inherited, scope) {
  if (info.type === 'browser') return true;
  const known = inherited ? scope : ownerOf(info);
  if (known) {
    owner.set(info.targetId, known); foreign.delete(info.targetId);
    if (info.type === 'page') ownPage(info.targetId);
    return known === scope;
  }
  if (info.type !== 'tab' || foreign.has(info.targetId)) return foreign.add(info.targetId), false;
  foreign.add(info.targetId);
  const { result } = await call('Target.attachToTarget', { targetId: info.targetId, flatten: true });
  if (!result) return false;
  const children = [];
  probes.set(result.sessionId, children);
  await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, result.sessionId);
  probes.delete(result.sessionId);
  send('Target.detachFromTarget', { sessionId: result.sessionId });
  const found = children.map(ownerOf).find(Boolean);
  if (!found) return false;
  foreign.delete(info.targetId);
  owner.set(info.targetId, found);
  return found === scope;
}

function toClient(c, msg) {
  if (c.state !== 'closed' && c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg));
}
// Per-client order: classification can need a round trip.
function enqueue(c, fn) {
  c.chain = c.chain.then(fn).catch((e) => console.error(e));
}

function prepare(sessionId) {
  send('Page.enable', {}, sessionId);
  send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
  send('Page.addScriptToEvaluateOnNewDocument', { source: guard, runImmediately: true }, sessionId);
  send('Runtime.evaluate', { expression: guard }, sessionId);
}

async function onTargetEvent(c, msg) {
  const { method, params, sessionId } = msg;
  const parent = sessionId === c.browser ? undefined : sessionId;
  const info = params.targetInfo;
  const inherited = parent !== undefined && method === 'Target.attachedToTarget';
  if (info && !inherited && info.type !== 'browser' && !ownerOf(info) && creating) return void c.held.push(msg);
  const visible = info ? await classify(info, inherited, c.scope) : owner.get(params.targetId) === c.scope;
  if (!visible) {
    if (method === 'Target.attachedToTarget') {
      if (params.waitingForDebugger) send('Runtime.runIfWaitingForDebugger', {}, params.sessionId);
      send('Target.detachFromTarget', { sessionId: params.sessionId }, parent ?? c.browser);
      sessions.delete(params.sessionId);
    }
    return;
  }
  if (method === 'Target.attachedToTarget') {
    sessions.set(params.sessionId, c);
    c.sessions.add(params.sessionId);
    if (info.type === 'page') prepare(params.sessionId);
  }
  toClient(c, { method, params, sessionId: parent });
}

function onUpstream(msg) {
  if (msg.id !== undefined) {
    const cb = pending.get(msg.id);
    pending.delete(msg.id);
    return cb?.(msg);
  }
  const { method, params, sessionId } = msg;
  if (keepers.has(sessionId)) {
    if (method === 'Page.screencastFrame') send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId);
    return;
  }
  if (probes.has(sessionId)) {
    if (method === 'Target.attachedToTarget') probes.get(sessionId).push(params.targetInfo);
    return;
  }
  if (!sessionId) {             // the relay's own root session
    if (method === 'Target.targetDestroyed') {
      owner.delete(params.targetId); foreign.delete(params.targetId); pages.delete(params.targetId);
      dropKeepalive(params.targetId);
    }
    if (method === 'Target.detachedFromTarget' && keepers.has(params.sessionId)) {
      const targetId = keepers.get(params.sessionId);
      const entry = keepalive.get(targetId);
      if (entry && entry.session === params.sessionId) {
        entry.state = nextKeepalive(entry.state, 'DROP');
        keepalive.delete(targetId);
      }
      keepers.delete(params.sessionId);
    }
    if (method === 'Target.targetCreated' && ownerOf(params.targetInfo)) {
      owner.set(params.targetInfo.targetId, ownerOf(params.targetInfo));
      if (params.targetInfo.type === 'page') ownPage(params.targetInfo.targetId);
    }
    return;
  }
  const c = sessions.get(sessionId);
  if (!c) return;
  // Register the child session at once so its own messages are routed (they queue behind the attach).
  if (method === 'Target.attachedToTarget') sessions.set(params.sessionId, c);
  if (/^Target\.(targetCreated|targetInfoChanged|targetDestroyed|targetCrashed|attachedToTarget)$/.test(method)) {
    return enqueue(c, () => onTargetEvent(c, msg));
  }
  enqueue(c, () => {
    if (sessionId !== c.browser && !c.sessions.has(sessionId)) return;
    if (method === 'Target.detachedFromTarget') {
      sessions.delete(params.sessionId);
      if (!c.sessions.delete(params.sessionId)) return;
    }
    toClient(c, { method, params, sessionId: sessionId === c.browser ? undefined : sessionId });
  });
}

const CLOSES = /^(Browser\.close|Browser\.crash\w*|Target\.disposeBrowserContext)$/;
const SWALLOW = /^(Page\.bringToFront|Target\.activateTarget|Browser\.setDownloadBehavior)$/;
const REFUSE = /^(Browser\.setWindowBounds|Browser\.setContentsSize|Target\.createBrowserContext|Target\.sendMessageToTarget|Target\.exposeDevToolsProtocol|Target\.attachToBrowserTarget)$/;

function onClient(c, { id, method, params = {}, sessionId }) {
  const reply = (body) => toClient(c, { id, sessionId, ...body });
  const refuse = (message) => reply({ error: { code: -32000, message: `${message} (non-focus relay)` } });
  if (sessionId && !c.sessions.has(sessionId)) return refuse('unknown session');
  // Browser.close means "my browser": this scope's tabs. The human's Chrome stays.
  if (CLOSES.test(method)) {
    return void (method === 'Browser.close' ? closeScope(c.scope) : Promise.resolve()).then(() => {
      reply({ result: {} });
      c.state = nextClient(c.state, 'CLOSE');
      c.ws.close(1000, 'browser stays open');
    });
  }
  if (params.targetId && owner.get(params.targetId) !== c.scope) return refuse('not an AI-owned tab');
  if (SWALLOW.test(method)) return reply({ result: {} });
  if (REFUSE.test(method)) return refuse(`${method} is blocked`);
  if (params.sessionId && !c.sessions.has(params.sessionId)) return refuse('unknown session');
  const create = method === 'Target.createTarget';
  if (create) {
    const { left, top, width, height, windowState, focus, ...rest } = params;
    params = { ...rest, background: true, newWindow: false };
    creating++;
  }
  const born = generation.get(c.scope);
  if (method === 'Target.setAutoAttach' && !sessionId) params = { ...params, waitForDebuggerOnStart: false };
  send(method, params, sessionId ?? c.browser, ({ result, error }) => {
    if (create) {
      if (result && generation.get(c.scope) !== born) send('Target.closeTarget', { targetId: result.targetId });
      else if (result) { owner.set(result.targetId, c.scope); foreign.delete(result.targetId); ownPage(result.targetId); }
      reply(error ? { error } : { result });
      if (--creating === 0) for (const each of clients) for (const held of each.held.splice(0)) enqueue(each, () => onTargetEvent(each, held));
      return;
    }
    // Replies must not overtake the target events Chrome sent before them.
    enqueue(c, async () => {
      if (result && method === 'Target.getTargets') {
        const seen = [];
        for (const t of result.targetInfos) if (await classify(t, false, c.scope)) seen.push(t);
        result = { targetInfos: seen };
      }
      if (result && method === 'Target.attachToTarget') { sessions.set(result.sessionId, c); c.sessions.add(result.sessionId); }
      reply(error ? { error } : { result });
    });
  });
}

function parse(data) {
  try { const msg = JSON.parse(data); return isRecord(msg) ? msg : null; } catch { return null; }
}
const command = (msg) => typeof msg?.method === 'string' && (msg.params === undefined || isRecord(msg.params));

const bearer = Buffer.from(`Bearer ${token}`);
const allowed = (req) => {
  const given = Buffer.from(req.headers.authorization ?? '');
  return !req.headers.origin && [`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)
    && given.length === bearer.length && timingSafeEqual(given, bearer);
};

// No HTTP API: /json/version would hand the endpoint to any local process.
const server = createServer((req, res) => res.writeHead(404).end());

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
wss.on('headers', (headers, req) => {
  const nonce = req.headers['x-kitetab-nonce'];
  if (typeof nonce === 'string' && /^[0-9a-f]{16,128}$/i.test(nonce)) {
    headers.push(`X-KiteTab-Proof: ${createHmac('sha256', Buffer.from(proofKey, 'hex')).update(nonce, 'ascii').digest('hex')}`);
  }
});
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {}); // a peer that resets a refused upgrade must not stop the relay
  const [, scope, verb] = req.url.match(/^\/devtools\/browser\/([A-Za-z0-9_-]{1,64})(\/close|\/shutdown)?$/) ?? [];
  if (lifecycle === 'shutting_down' || !scope || !allowed(req)) return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  wss.handleUpgrade(req, socket, head, async (ws) => {
    watchIdle(); // a liveness probe (/close included) gets a full window
    // Cleanup without a CDP client: never opens upstream, so it never raises the Allow prompt.
    if (verb === '/close') {
      lifecycle = nextLifecycle(lifecycle, 'PROBE');
      return void closeScope(scope).then(() => ws.close(1000));
    }
    if (verb === '/shutdown') return void shutdown(ws);
    const c = { ws, scope, state: clientMachine.initial, browser: null, sessions: new Set(), held: [], chain: Promise.resolve() };
    const early = [];
    const gone = () => c.state === 'closed' || ws.readyState !== WebSocket.OPEN;
    ws.on('message', (d) => {
      const msg = parse(d);
      if (command(msg)) {
        if (c.state === 'ready') onClient(c, msg);
        else if (c.state !== 'closed') early.push(msg);
      }
    });
    ws.on('close', () => {
      c.state = nextClient(c.state, 'CLOSE');
      early.length = 0;
      clients.delete(c);
      if (!clients.size) lifecycle = nextLifecycle(lifecycle, 'LAST_CLIENT_GONE');
      watchIdle();
      if (EPHEMERAL.test(scope) && ![...clients].some((o) => o.scope === scope)) closeScope(scope);
      if (!clients.size) for (const id of [...keepalive.keys()]) dropKeepalive(id);
      for (const [s, held] of sessions) if (held === c) sessions.delete(s);
      if (c.browser) send('Target.detachFromTarget', { sessionId: c.browser });
    });
    try {
      // connect() first: replacing a stale attempt must not close this new client.
      const connected = connect();
      clients.add(c);
      lifecycle = nextLifecycle(lifecycle, 'CLIENT_CONNECT');
      watchIdle();
      await connected;
      if (gone()) { // it gave up waiting for Allow: never replay its commands
        c.state = nextClient(c.state, 'CLOSE');
        early.length = 0;
        return;
      }
      c.state = nextClient(c.state, 'UPSTREAM_OPEN');
      const { result, error } = await call('Target.attachToBrowserTarget');
      if (error) throw new Error(error.message);
      if (gone()) {
        c.state = nextClient(c.state, 'CLOSE');
        early.length = 0;
        return void send('Target.detachFromTarget', { sessionId: result.sessionId });
      }
      c.browser = result.sessionId;
      c.state = nextClient(c.state, 'ATTACHED');
      sessions.set(c.browser, c);
      for (const id of pages) ensureKeepalive(id);
      for (const msg of early.splice(0)) onClient(c, msg);
    } catch (e) {
      c.state = nextClient(c.state, 'CLOSE');
      early.length = 0;
      ws.close(1011, clip(e.message));
    }
  });
});
// Armed only while no client is connected; every accepted upgrade restarts the full window.
function watchIdle() {
  if (idleExit === undefined) return;
  clearTimeout(idleTimer);
  if (!clients.size && lifecycle !== 'shutting_down') idleTimer = setTimeout(() => { if (!clients.size && lifecycle !== 'shutting_down') shutdown(undefined, 'IDLE_TIMEOUT'); }, Number(idleExit));
}

// Exit 0: supervisors that restart on failure leave it stopped. Tabs stay, as after a kill.
function shutdown(caller, event = 'SHUTDOWN') {
  const exit = () => process.exit(0);
  caller?.on('close', exit);
  setTimeout(exit, 1000).unref();
  lifecycle = nextLifecycle(lifecycle, event);
  clearTimeout(idleTimer);
  server.close();
  const up = upstream;
  upstream = null; upstreamState = nextUpstream(upstreamState, 'DOWN'); pages.clear(); // detached first: closing clients must not close tabs or write to a closing socket
  for (const c of clients) c.ws.close(1001, 'relay shutting down');
  up?.close();
  pendingUp?.abort('relay shutting down');
  caller?.close(1000);
}

server.on('error', (e) => {
  lifecycle = nextLifecycle(lifecycle, 'LISTEN_FAILED');
  fail(e.code === 'EADDRINUSE' ? `port ${opt.port} is in use: is a relay already running? (choose another with --port)` : e.message);
});
server.listen(Number(opt.port), '127.0.0.1', () => {
  port = server.address().port;
  writeState(opt['state-file'], { url: `ws://127.0.0.1:${port}/devtools/browser`, token, proofKey, version });
  lifecycle = nextLifecycle(lifecycle, 'LISTEN_OK');
  console.log(`listening on 127.0.0.1:${port}; endpoint in ${opt['state-file']}`);
  watchIdle();
});
