// Live proof in a real headed Chrome: the same work through the 0.2 relay (debugging port) and through the add-on,
// judged by what reached the page. Run under a private display; needs Chrome for Testing (or Chromium), which
// still loads an unpacked add-on.  usage: CHROME=path node test/verify-extension.mjs [relay|extension]...
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { isLive, peekState } from '../state.mjs';

const here = fileURLToPath(new URL('..', import.meta.url));
const DEV_ID = 'ikboibmfgoohkbgnckmlhcokjibgcejg'; // of the manifest's "key": the unpacked build, not the store's
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 15000) => {
  for (const end = Date.now() + ms; ;) {
    const value = await fn();
    if (value) return value;
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await sleep(100);
  }
};

// ---- the site: everything the page does is reported here ----
const seen = [];
const serve = (handler) => new Promise((r) => { const s = createServer(handler).listen(0, '127.0.0.1', () => r(s)); });
const report = "const say=(m)=>fetch('/say?'+encodeURIComponent(m));";
const frameSite = await serve((req, res) => {
  if (req.url.startsWith('/say?')) { seen.push(decodeURIComponent(req.url.slice(5))); return void res.end(); }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<title>frame</title><script>${report}</script><button onclick="say('frame-click')">inside frame</button>`);
});
const site = await serve((req, res) => {
  if (req.url.startsWith('/say?')) { seen.push(decodeURIComponent(req.url.slice(5))); return void res.end(); }
  const name = new URL(req.url, 'http://x').pathname.slice(1) || 'page';
  if (name === 'cred') seen.push(`cred:${req.headers.cookie ?? ''}`);
  if (name === 'login') res.setHeader('set-cookie', `login=${req.headers.host.split(':')[0]}; Path=/; Max-Age=3600`);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': '*' });
  if (name !== 'page') return void res.end(`<title>${name}</title><h1>${name}</h1>`);
  res.end(`<!doctype html><html lang="en"><head><title>work</title></head><body>
<h1>work</h1><button id="b" onclick="say('click')">count</button>
<input id="i" aria-label="field" oninput="say('typed:'+this.value)">
<button onclick="window.open('/popup','p','width=300,height=300')">popup</button>
<a href="/other">next</a>
<iframe title="f" src="http://localhost:${frameSite.address().port}/" width="300" height="80"></iframe>
<script>${report}let n=0;const f=()=>{if(++n===30)say('frames');requestAnimationFrame(f)};f()</script></body></html>`);
});
const base = `http://127.0.0.1:${site.address().port}/`;

// ---- Chrome on a throwaway profile and home ----
const home = mkdtempSync(join(tmpdir(), 'kt-live-'));
const profile = join(home, 'profile');
const env = {
  ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'),
  XDG_CACHE_HOME: join(home, '.cache'), KITETAB_CHROME_DIR: profile,
};
const shots = process.env.SHOTS || home;
const stateFiles = { relay: join(home, 'relay', 'endpoint'), extension: join(home, 'extension', 'endpoint') };
await run(process.execPath, [join(here, 'bin', 'kitetab.mjs'), 'setup', '--extension-id', DEV_ID, '--state-file', stateFiles.extension], { env });
const chrome = spawn(process.env.CHROME, [
  `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--password-store=basic',
  '--use-mock-keychain', '--no-sandbox', '--test-type', '--disable-gpu', '--host-resolver-rules=MAP *.test 127.0.0.1',
  `--load-extension=${join(here, 'extension')}`, `--disable-extensions-except=${join(here, 'extension')}`, base + 'human',
], { env, stdio: ['ignore', 'ignore', 'pipe'] });
let chromeLog = '';
chrome.stderr.on('data', (d) => (chromeLog += d));
const children = [chrome];

// The test's own eyes: the debugging port, independent of what is being tested.
const portFile = join(profile, 'DevToolsActivePort');
await until(() => existsSync(portFile) && statSync(portFile).size, 'Chrome start');
const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n');
const eyes = new WebSocket(`ws://127.0.0.1:${port}${path}`);
await new Promise((r, j) => { eyes.once('open', r); eyes.once('error', j); });
let eyeId = 0;
const eyeWait = new Map();
eyes.on('message', (d) => { const m = JSON.parse(d); eyeWait.get(m.id)?.(m); });
const eye = async (method, params = {}, sessionId) => {
  const id = ++eyeId;
  const m = await new Promise((r) => { eyeWait.set(id, r); eyes.send(JSON.stringify({ id, method, params, sessionId })); });
  assert.ok(!m.error, `${method}: ${m.error?.message}`);
  return m.result;
};
const targets = async () => (await eye('Target.getTargets')).targetInfos;
// Runs inside the add-on's service worker, for tab and group facts.
async function inWorker(expression) {
  const worker = await until(async () => (await targets()).find((t) => t.type === 'service_worker' && t.url.includes(DEV_ID)), 'service worker');
  const { sessionId } = await eye('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  const { result, exceptionDetails } = await eye('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
  await eye('Target.detachFromTarget', { sessionId });
  assert.ok(!exceptionDetails, JSON.stringify(exceptionDetails));
  return result.value;
}

// ---- consent: the person's own clicks in the popup ----
const popupUrl = `chrome-extension://${DEV_ID}/popup.html`;
async function popup(expression) {
  let target = (await targets()).find((t) => t.type === 'page' && t.url === popupUrl);
  if (!target) {
    await eye('Target.createTarget', { url: popupUrl, background: true });
    target = await until(async () => (await targets()).find((t) => t.type === 'page' && t.url === popupUrl), 'popup');
    await sleep(500);
  }
  const { sessionId } = await eye('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const { result } = await eye('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
  await eye('Target.detachFromTarget', { sessionId }).catch(() => {}); // "Not now" closed the page
  return result.value;
}
const press = (id) => popup(`document.getElementById('${id}').click()`);
const closePopups = async () => {
  for (const t of await targets()) if (t.type === 'page' && t.url === popupUrl) await eye('Target.closeTarget', { targetId: t.targetId });
  await until(async () => !(await targets()).some((t) => t.url === popupUrl), 'popups closed'); // a closing one refuses a new session
};
const hostRunning = () => run('pgrep', ['-f', join(home, '.local', 'share', 'kitetab', 'host', 'native-host.mjs')]).then(() => true, () => false);

async function beforeConsent() {
  const check = (what) => console.log(`  [consent] ${what}`);
  await sleep(2000);
  assert.equal(await hostRunning(), false, 'no host on Chrome start');
  await popup('1');
  await sleep(1500);
  const text = await popup('document.body.innerText');
  assert.match(text, /Before you connect an AI tool|AI ツールをつなぐ前に/);
  check(`popup: ${text.replace(/\n+/g, ' | ').slice(0, 60)}…`);
  await shootPage(popupUrl, join(shots, 'consent.png'));
  assert.equal(await inWorker('chrome.action.getBadgeText({})'), '!');
  await inWorker('chrome.alarms.create("reconnect", { when: Date.now() + 100, periodInMinutes: 1 }).then(() => true)');
  await press('later');
  await sleep(2000);
  // Dragging a tab into a group of that name shares nothing and brings the consent screen.
  await closePopups();
  const human = (await inWorker('chrome.tabs.query({})')).find((t) => t.url === base + 'human');
  await inWorker(`chrome.tabs.group({ tabIds: [${human.id}] }).then((id) => chrome.tabGroups.update(id, { title: 'KiteTab' })).then(() => true)`);
  await until(async () => (await targets()).some((t) => t.url === popupUrl) || null, 'consent screen after a drag', 5000)
    .then(() => check('a drag opened the consent screen in a tab'), () => check('a drag asked Chrome to open the popup'));
  assert.equal(await hostRunning(), false, 'no host after alarm, popup and drag');
  assert.ok(!peekState(stateFiles.extension));
  await inWorker(`chrome.tabs.ungroup([${human.id}]).then(() => true)`);
  check('no native host before consent: start, alarm, popup, drag');
  await press('agree');
  await until(async () => peekState(stateFiles.extension) && (await isLive(peekState(stateFiles.extension))), 'host after consent');
  assert.equal(await inWorker('chrome.action.getBadgeText({})'), '');
  await closePopups();
  check('agreed');
}

async function shootPage(url, file) {
  const target = (await targets()).find((t) => t.type === 'page' && t.url === url);
  const { sessionId } = await eye('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const { data } = await eye('Page.captureScreenshot', {}, sessionId);
  await eye('Target.detachFromTarget', { sessionId });
  writeFileSync(file, Buffer.from(data, 'base64'));
}

// ---- cookies: the AI reaches the sites of its own tabs; every other sign-in survives ----
async function cookieScope() {
  const check = (what) => console.log(`  [cookies] ${what}`);
  const at = (host, path = '') => `http://${host}.test:${site.address().port}/${path}`;
  const jar = async () => (await eye('Storage.getCookies')).cookies.filter((c) => c.domain.endsWith('.test')).map((c) => `${c.name}@${c.domain.replace(/^\./, '')}`).sort();
  await eye('Storage.setCookies', { cookies: [{ name: 'login', value: 'person', url: at('c'), expires: Date.now() / 1000 + 3600 }] });
  const a = ab('extension', 'jar');
  await a('open', at('a', 'login'));
  await a('tab', 'new', at('b', 'login'));
  await until(async () => (await jar()).length === 3, 'three sign-ins');
  const listed = await a('cookies');
  assert.ok(listed.includes('login=b.test') && !listed.includes('person'), listed); // the current page's, as with any Chrome
  check('ab cookies lists the current site');
  await a('cookies', 'set', 'extra', '1', '--domain', 'a.test');
  assert.ok((await jar()).includes('extra@a.test'));
  const refused = await a('cookies', 'set', 'bad', '1', '--domain', 'c.test').then((out) => out, (e) => e.message);
  assert.match(refused, /open or share a tab on that site first/);
  assert.ok(!(await jar()).includes('bad@c.test'));
  check('cookies set: in scope works, out of scope refused with the way out');
  const saved = join(home, 'state.json');
  await a('state', 'save', saved);
  const state = readFileSync(saved, 'utf8');
  assert.ok(state.includes('a.test') && state.includes('b.test') && !state.includes('person'));
  await a('cookies', 'clear');
  assert.deepEqual(await jar(), ['login@c.test']);
  check('cookies clear removed the two sites; the other sign-in stayed');
  await a('state', 'load', saved);
  await until(async () => (await jar()).filter((c) => c.startsWith('login@')).length === 3, 'state load');
  check('state save and load restore both sites');

  // Straight CDP, as any client could.
  const endpoint = peekState(stateFiles.extension);
  const ws = new WebSocket(`${endpoint.url}/ab-jar`, { headers: { Authorization: `Bearer ${endpoint.token}` } });
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  let id = 0;
  const wait = new Map();
  ws.on('message', (d) => { const m = JSON.parse(d); wait.get(m.id)?.(m); });
  const cdp = (method, params = {}, sessionId) => new Promise((r) => { const n = ++id; wait.set(n, r); ws.send(JSON.stringify({ id: n, method, params, sessionId })); });
  const tab = (await cdp('Target.getTargets')).result.targetInfos.find((t) => t.url === at('a', 'login'));
  const { sessionId } = (await cdp('Target.attachToTarget', { targetId: tab.targetId, flatten: true })).result;
  for (const [method, params] of [
    ['Network.getCookies', { urls: [at('c')] }],
    ['Storage.clearDataForOrigin', { origin: at('c').slice(0, -1), storageTypes: 'all' }],
    ['Network.deleteCookies', { name: 'login', domain: 'c.test' }],
  ]) assert.match((await cdp(method, params, sessionId)).error?.message ?? '', /open or share a tab on that site first/, method);
  const frameId = (await cdp('Page.getFrameTree', {}, sessionId)).result.frameTree.frame.id;
  const load = async (url) => {
    seen.length = 0;
    const reply = await cdp('Network.loadNetworkResource', { frameId, url, options: { disableCache: true, includeCredentials: true } }, sessionId);
    assert.ok(!reply.error, reply.error?.message);
    return until(() => seen.find((s) => s.startsWith('cred:')), 'resource');
  };
  assert.match(await load(at('a', 'cred')), /login=a\.test/);
  assert.equal(await load(at('c', 'cred')), 'cred:');
  check('out of scope: reads and clears refused, resource loads carry no cookie');
  ws.close();

  const m = await mcp('extension', ['--scope', 'jar']);
  const pageId = Number((await m('list_pages')).match(/^(\d+): .*a\.test.*$/m)?.[1]);
  await m('lighthouse_audit', { pageId });
  await m.end();
  assert.deepEqual((await jar()).filter((c) => c.startsWith('login@')), ['login@a.test', 'login@b.test', 'login@c.test']);
  check('lighthouse_audit ran and every sign-in survived');
  await a('close');
}

// ---- withdrawing in the middle of work: nothing stays attached or grouped, nothing is closed ----
async function withdrawal() {
  const check = (what) => console.log(`  [consent] ${what}`);
  const held = async () => ({
    attached: (await inWorker('chrome.debugger.getTargets().then((l) => l.filter((t) => t.attached && t.type === "page").map((t) => t.url))')),
    groups: (await inWorker('chrome.tabGroups.query({})')).length,
  });
  for (const during of ['Target.attachToTarget', 'Target.createTarget']) {
    await press('agree');
    await until(async () => peekState(stateFiles.extension) && (await isLive(peekState(stateFiles.extension))), 'host');
    await popup('1');
    const endpoint = peekState(stateFiles.extension);
    const ws = new WebSocket(`${endpoint.url}/ab-gone`, { headers: { Authorization: `Bearer ${endpoint.token}` } });
    await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
    let id = 0;
    const wait = new Map();
    ws.on('message', (d) => { const m = JSON.parse(d); wait.get(m.id)?.(m); });
    ws.on('error', () => {});
    const cdp = (method, params = {}) => new Promise((r) => { const n = ++id; wait.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
    const first = (await cdp('Target.createTarget', { url: base + 'withdraw' })).result.targetId;
    const count = async () => (await inWorker('chrome.tabs.query({})')).length;
    const before = await count();
    cdp(during, during === 'Target.createTarget' ? { url: base + 'withdraw2' } : { targetId: first });
    await press('withdraw');
    await sleep(2500);
    assert.deepEqual(await held(), { attached: [], groups: 0 }, during);
    assert.ok((await count()) >= before, 'no tab closed');
    assert.equal(await hostRunning(), false);
    assert.ok(!peekState(stateFiles.extension));
    check(`withdrawn during ${during.split('.')[1]}: no attachment, no group, no tab closed, no host`);
    await closePopups();
  }
}

// ---- the two real clients ----
const clientEnv = (backend) => ({ ...env, KITETAB_STATE_FILE: stateFiles[backend] });
function ab(backend, scope) {
  return async (...args) => {
    const out = await run(process.execPath, [join(here, 'bin', 'agent-browser.mjs'), '--scope', scope, ...args], { env: clientEnv(backend), timeout: 60000, maxBuffer: 64 * 1024 * 1024 })
      .catch((e) => { throw new Error(`ab ${args.join(' ')}: ${e.stdout}${e.stderr}`); });
    return out.stdout.trim();
  };
}
async function mcp(backend, extra = []) {
  const child = spawn(process.execPath, [join(here, 'bin', 'mcp.mjs'), ...extra], { env: clientEnv(backend), stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  let log = '';
  child.stderr.on('data', (d) => (log += d));
  const wait = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => { const m = JSON.parse(line); wait.get(m.id)?.(m); });
  let id = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => reject(new Error(`mcp ${method} ${JSON.stringify(params)} timed out\n${log.slice(-2000)}`)), 120000);
    wait.set(n, (m) => { clearTimeout(timer); m.error ? reject(new Error(m.error.message)) : resolve(m.result); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'live', version: '1' } });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const tool = async (name, args = {}) => {
    const result = await rpc('tools/call', { name, arguments: args });
    const text = result.content.map((c) => c.text ?? `[${c.type} ${c.data?.length ?? 0}]`).join('\n');
    assert.ok(!result.isError, `${name}: ${text}`);
    return text;
  };
  tool.tools = async () => (await rpc('tools/list', {})).tools.map((t) => t.name);
  tool.end = async () => { child.stdin.end(); await new Promise((r) => child.once('exit', r)); };
  return tool;
}
const uid = (snapshot, label) => snapshot.split('\n').find((l) => l.includes(label))?.match(/uid=(\S+)/)?.[1];
const heard = (what) => until(() => seen.includes(what), `page said ${what}`);

// ---- the same work, on either backend ----
async function work(backend) {
  const facts = {};
  const note = (key, value) => { facts[key] = value; console.log(`  [${backend}] ${key}: ${JSON.stringify(value)}`); };
  seen.length = 0;
  const humanBefore = (await targets()).filter((t) => t.url === base + 'human').length;
  assert.equal(humanBefore, 1);

  const a = ab(backend, 'one');
  await a('open', base);
  await heard('frames');
  note('ab.animationFrames', true);
  await a('click', '#b');
  await heard('click');
  note('ab.click', true);
  await a('fill', '#i', 'héllo 日本');
  await heard('typed:héllo 日本');
  note('ab.type', true);
  const snapshot = await a('snapshot', '-i');
  note('ab.snapshotHasFrame', snapshot.includes('inside frame'));
  const frameRef = snapshot.split('\n').find((l) => l.includes('inside frame'))?.match(/ref=(e\d+)/)?.[1];
  if (frameRef) {
    await a('click', `@${frameRef}`).catch((e) => console.log(e.message));
    note('ab.frameClick', await heard('frame-click').then(() => true, () => false));
  }
  const shot = join(home, `${backend}-ab.png`);
  await a('screenshot', shot);
  note('ab.screenshot', existsSync(shot) && statSync(shot).size > 3000);
  note('ab.title', await a('get', 'title'));
  // A second client of the same scope sees and drives the same tab.
  const b = ab(backend, 'one');
  const [t1, t2] = await Promise.all([a('get', 'url'), b('eval', 'document.title')]);
  note('ab.twoClients', [t1.replace(base, '/'), t2]);
  note('ab.otherScopeSees', (await ab(backend, 'two')('tab', 'list')).includes('work'));
  await a('click', 'text=popup');
  await sleep(1500);
  note('ab.popup', (await targets()).filter((t) => t.type === 'page' && t.url === base + 'popup').length);
  await a('open', base + 'other');
  note('ab.navigate', await a('get', 'title'));
  await a('close');
  await until(async () => !(await targets()).some((t) => t.url === base + 'other'), 'ab close');
  note('ab.close', true);

  let m = await mcp(backend, ['--experimentalScreencast']);
  seen.length = 0;
  const opened = await m('new_page', { url: base });
  const pageId = Number(opened.match(/^(\d+): .*\[selected\]/m)?.[1]);
  assert.ok(pageId, opened);
  await heard('frames');
  const plain = m;
  m = Object.assign((name, args = {}) => plain(name, { pageId, ...args }), { end: plain.end });
  const snap = await m('take_snapshot');
  await m('click', { uid: uid(snap, 'button "count"') });
  await heard('click');
  note('mcp.click', true);
  await m('fill', { uid: uid(snap, 'textbox "field"'), value: 'mcp input' });
  await heard('typed:mcp input');
  note('mcp.type', true);
  note('mcp.snapshotHasFrame', snap.includes('inside frame'));
  if (uid(snap, 'button "inside frame"')) {
    await m('click', { uid: uid(snap, 'button "inside frame"') });
    note('mcp.frameClick', await heard('frame-click').then(() => true, () => false));
  }
  note('mcp.screenshot', /\[image \d{4,}\]/.test(await m('take_screenshot')));
  note('mcp.seesHumanTab', (await plain('list_pages')).includes('/human'));
  const video = join(home, `${backend}.webm`);
  try {
    await m('screencast_start', { filePath: video });
    await m('evaluate_script', { function: '() => new Promise((r) => { let i = 0; const t = setInterval(() => { document.body.style.background = i % 2 ? "red" : "white"; if (++i > 20) { clearInterval(t); r(); } }, 100); })' });
    const saved = (await m('screencast_stop')).match(/saved to (.+?)\.$/m)?.[1] ?? video;
    note('mcp.screencast', existsSync(saved) && statSync(saved).size > 1000);
  } catch (e) { note('mcp.screencast', e.message.slice(0, 200)); }
  try { note('mcp.lighthouse', (await m('lighthouse_audit', {})).match(/Accessibility[^\n]*/i)?.[0] ?? 'ran'); }
  catch (e) { note('mcp.lighthouse', e.message.slice(0, 200)); }
  try {
    const trace = await m('performance_start_trace', { reload: true, autoStop: true });
    note('mcp.traceUrl', trace.match(/^URL:.*$/m)?.[0].replace(base, '/') ?? trace.slice(0, 200));
  } catch (e) { note('mcp.traceUrl', e.message.slice(0, 300)); }
  // Over a megabyte each way, quotes and Japanese included.
  const big = await m('evaluate_script', { function: '() => "\\"日本".repeat(400000).length' });
  note('mcp.bigReply', big.includes('1200000'));
  const long = '"日本'.repeat(300000);
  note('mcp.bigRequest', (await m('evaluate_script', { function: `() => ${JSON.stringify(long)}.length` })).includes(String(long.length)));
  await m.end();
  await until(async () => !(await targets()).some((t) => t.url === base), 'mcp tabs closed at exit');
  note('mcp.exitCloses', true);
  note('humanTabKept', (await targets()).filter((t) => t.url === base + 'human').length === 1);
  return facts;
}

// ---- what only the add-on has: sharing, groups, Chrome's own tab operations ----
async function addOn() {
  const tabsNow = () => inWorker('chrome.tabs.query({})');
  const groupsNow = () => inWorker('chrome.tabGroups.query({})');
  const find = async (suffix) => (await tabsNow()).find((t) => t.url === base + suffix);
  const check = (what) => console.log(`  [add-on] ${what}`);
  const a = ab('extension', 'one');
  await a('open', base + 'kept');
  const mine = await find('kept');
  const [group] = await groupsNow();
  assert.equal(group.title, 'KiteTab');
  assert.equal(mine.groupId, group.id);
  check('AI tab is in the KiteTab group');

  // The person drags their tab into the group, then out again.
  const human = await find('human');
  await inWorker(`chrome.tabs.group({ tabIds: [${human.id}], groupId: ${group.id} })`);
  await until(async () => (await a('tab', 'list')).includes('human'), 'shared tab visible');
  check('a tab dragged into the group is shared');
  assert.equal(await inWorker(`chrome.scripting === undefined`), true);
  await inWorker(`chrome.tabs.ungroup([${human.id}])`);
  await until(async () => !(await a('tab', 'list')).includes('human'), 'unshared');
  check('a tab dragged out is unshared');

  // A second window has its own group; moving a group between windows keeps it shared.
  await inWorker(`chrome.tabs.group({ tabIds: [${human.id}], groupId: ${group.id} })`);
  const other = await inWorker(`chrome.windows.create({ url: '${base}second', focused: false })`);
  await inWorker(`chrome.tabGroups.move(${group.id}, { windowId: ${other.id}, index: -1 })`);
  await sleep(1500);
  const list = await a('tab', 'list');
  assert.ok(list.includes('human') && list.includes('kept'), list);
  assert.equal((await find('human')).windowId, other.id);
  check('a group moved to another window stays shared');

  // close releases the shared tab and closes only the AI's own.
  await a('close');
  await until(async () => !(await find('kept')), 'AI tab closed');
  await sleep(500);
  assert.ok(await find('human'), 'the shared tab must survive close');
  check('close keeps the shared tab');

  // Same for an MCP process that leaves: the tab is still shared.
  const m = await mcp('extension');
  const listed = await m('list_pages');
  assert.ok(listed.includes('/human'), listed);
  await m.end();
  await sleep(1000);
  assert.ok(await find('human'), 'the shared tab must survive the MCP exit');
  check('an MCP exit keeps the shared tab');

  // What a person sees: the indicator on a driven tab, gone from the AI's screenshots, and the popup.
  await a('open', base + 'seen');
  await sleep(500);
  const shoot = async (url, file) => {
    const target = (await targets()).find((t) => t.type === 'page' && t.url === url);
    const { sessionId } = await eye('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const { data } = await eye('Page.captureScreenshot', {}, sessionId);
    const text = (await eye('Runtime.evaluate', { expression: '[document.title, typeof window.kt, document.body.innerText]', returnByValue: true }, sessionId)).result.value;
    await eye('Target.detachFromTarget', { sessionId });
    writeFileSync(file, Buffer.from(data, 'base64'));
    return text;
  };
  const [title, global] = await shoot(base + 'seen', join(shots, 'indicator.png'));
  assert.deepEqual([title, global], ['seen', 'undefined']);
  await a('screenshot', join(shots, 'agent-view.png'));
  await inWorker(`chrome.tabs.create({ url: 'chrome-extension://${DEV_ID}/popup.html' })`);
  await sleep(1500);
  const shown = await shoot(`chrome-extension://${DEV_ID}/popup.html`, join(shots, 'popup.png'));
  assert.match(shown[2], /agent is connected|No agent/);
  check(`popup: ${shown[2].replace(/\n+/g, ' | ')}`);

  // Chrome's "started debugging this browser" bar: Cancel detaches, and nothing attaches again by itself.
  // Needs a pointer on the display: CANCEL_AT="x,y" of Cancel or the bar's x, with xdotool (SHOW_BAR=1 saves a picture).
  if (process.env.SHOW_BAR) {
    await run('import', ['-window', 'root', join(shots, 'bar.png')], { env });
    if (process.env.CANCEL_AT) {
      const attached = async () => (await targets()).filter((t) => t.type === 'page' && t.url === base + 'seen' && t.attached).length;
      const driver = await mcp('extension', ['--scope', 'one']);
      await driver('list_pages');
      assert.equal(await inWorker(`chrome.debugger.getTargets().then((l) => l.some((t) => t.url.endsWith('/seen') && t.attached))`), true);
      await run('xdotool', ['mousemove', ...process.env.CANCEL_AT.split(','), 'click', '1'], { env });
      await sleep(1500);
      await run('import', ['-window', 'root', join(shots, 'bar-after.png')], { env });
      assert.equal(await inWorker(`chrome.debugger.getTargets().then((l) => l.some((t) => t.url.endsWith('/seen') && t.attached))`), false);
      assert.ok(await find('seen'), 'the AI tab stays');
      await sleep(6000);
      await shoot(base + 'seen', join(shots, 'after-cancel.png'));
      assert.equal((await find('human')).groupId, -1, 'the shared tab is given back');
      check('the bar detached everything: the AI tab stayed, the shared tab left the group');
      await driver.end();
    }
  }

  // An update or restart (its session storage is gone) forgets who made a tab: it becomes the person's alone.
  await inWorker('chrome.storage.session.clear().then(() => true)');
  const worker = (await targets()).find((t) => t.type === 'service_worker' && t.url.includes(DEV_ID));
  await eye('Target.closeTarget', { targetId: worker.targetId });
  await until(() => !peekState(stateFiles.extension), 'endpoint removed with its host');
  await eye('Target.createTarget', { url: `chrome-extension://${DEV_ID}/popup.html`, background: true });
  await until(async () => peekState(stateFiles.extension) && (await isLive(peekState(stateFiles.extension))), 'host after the worker restarted');
  await until(async () => (await find('seen')).groupId === -1, 'the leftover group is dissolved');
  // A command of the old client never reaches the leftover page.
  await a('eval', 'document.title = "driven"').catch(() => {});
  const second = ab('extension', 'two');
  for (const [client, name] of [[a, 'after-one'], [second, 'after-two']]) {
    assert.ok(!(await client('tab', 'list')).includes('seen'));
    await client('open', base + name);
  }
  assert.ok((await find('after-one')) && (await find('after-two')));
  assert.equal((await find('seen')).title, 'seen', 'the leftover page is untouched');
  check('after a forgetful restart no scope sees the leftover tab; open makes new tabs');

  // Dragged into our group again, it is shared.
  await inWorker(`chrome.tabs.group({ tabIds: [${(await find('seen')).id}], groupId: ${(await find('after-one')).groupId} })`);
  await until(async () => (await second('tab', 'list')).includes('seen'), 'shared again');
  check('dragged into our group again: shared');

  // A "KiteTab" group that appears later, as a restored session does, is dissolved.
  const empty = await inWorker(`chrome.windows.create({ url: '${base}late', focused: false })`);
  const late = await until(async () => find('late'), 'late tab');
  await inWorker(`chrome.tabs.group({ tabIds: [${late.id}], createProperties: { windowId: ${empty.id} } }).then((id) => chrome.tabGroups.update(id, { title: 'KiteTab' }))`);
  await until(async () => (await find('late')).groupId === -1, 'late group dissolved');
  assert.ok(!(await second('tab', 'list')).includes('late'));
  check('a KiteTab group that appears later is dissolved, not shared');
  await a('close');
  await second('close');
  await sleep(1000);
  assert.ok((await find('seen')) && (await find('late')), 'the person\'s tabs survive close');
}

// ---- a page the person shared keeps its state: only "tab tN" puts a client on it ----
async function sharedPage() {
  const check = (what) => console.log(`  [shared] ${what}`);
  const tabsNow = () => inWorker('chrome.tabs.query({})');
  const human = (await tabsNow()).find((t) => t.url === base + 'human');
  const onHuman = async (expression) => {
    const target = (await targets()).find((t) => t.type === 'page' && t.url.startsWith(base + 'human'));
    assert.ok(target, 'the shared page is still on its address');
    const { sessionId } = await eye('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const { result } = await eye('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    await eye('Target.detachFromTarget', { sessionId });
    return result.value;
  };
  await onHuman('window.draft = "typed by the person"');
  const untouched = async (what) => {
    assert.equal(await onHuman('window.draft'), 'typed by the person', what);
    check(what);
  };
  const at = async (name) => assert.ok((await tabsNow()).some((t) => t.url === base + name), name);
  const first = ab('extension', 'shared-a'), second = ab('extension', 'shared-b');
  // The person's page is the only tab in the group: it is listed first to both.
  // Another scope's tab makes the KiteTab group; the person's page is then the only tab the new scopes are told about.
  const owner = ab('extension', 'shared-owner');
  await owner('open', base + 'group');
  const [group] = await inWorker('chrome.tabGroups.query({})');
  await inWorker(`chrome.tabs.group({ tabIds: [${human.id}], groupId: ${group.id} }).then(() => true)`);
  await until(async () => (await ab('extension', 'shared-look')('tab', 'list')).includes('human'), 'shared');
  await first('open', base + 'first');
  await second('open', base + 'second-scope');
  await at('first'); await at('second-scope');
  await untouched('the first open of two new scopes made new tabs');

  await first('tab', 'new', base + 'extra');
  await first('tab', 'close');
  const after = await first('eval', 'location.assign("/stolen")').catch((e) => e.message);
  assert.match(after, /tab_gone|tab new/);
  await first('click', 'h1').catch(() => {});
  await untouched('after tab close, eval and click reach nothing');
  await first('open', base + 'after-tab-close');
  await at('after-tab-close');
  await untouched('open after tab close made a new tab');

  await first('close');
  await first('open', base + 'after-close');
  await at('after-close');
  const json = JSON.parse(await first('--json', 'get', 'url'));
  assert.equal(json.data.url, base + 'after-close');
  await first('close');
  await first('--json', 'open', base + 'after-close-json');
  await at('after-close-json');
  await untouched('close, then open, made a new tab');

  process.kill(Number(readFileSync(join(home, '.agent-browser', 'kitetab-shared-a.pid'), 'utf8')));
  await sleep(500);
  await first('open', base + 'after-daemon');
  await at('after-daemon');
  await untouched('open after a daemon restart stayed on its own tab');

  // "close" releases the shared tab for that scope, so a fresh one picks it.
  const picker = ab('extension', 'shared-c');
  await picker('open', base + 'picker');
  const tab = (await picker('tab', 'list')).split('\n').find((l) => l.includes('human')).match(/\bt\d+\b/)[0];
  await untouched('open with the shared tab listed stayed on the own tab');
  await picker('tab', tab);
  await picker('open', base + 'picked');
  await until(async () => (await tabsNow()).find((t) => t.id === human.id).url === base + 'picked', 'picked tab navigates');
  check('after "tab tN", open drives the shared tab');
  await picker('close');
  await first('close');
  await second('close');
  await owner('close');
  await sleep(500);
  await inWorker(`chrome.tabs.ungroup([${human.id}]).then(() => chrome.tabs.update(${human.id}, { url: '${base}human' })).then(() => true)`);
  await until(async () => (await targets()).some((t) => t.url === base + 'human'), 'human back');
}

const results = {};
try {
  const backends = process.argv.slice(2).length ? process.argv.slice(2) : ['relay', 'extension'];
  if (backends.includes('extension')) await beforeConsent();
  if (backends.includes('relay')) {
    const relay = spawn(process.execPath, [join(here, 'relay.mjs'), '--user-data-dir', profile, '--port', '0', '--state-file', stateFiles.relay], { env, stdio: 'inherit' });
    children.push(relay);
    await until(() => peekState(stateFiles.relay), 'relay');
  }
  if (backends.includes('extension')) {
    await until(async () => peekState(stateFiles.extension) && (await isLive(peekState(stateFiles.extension))), 'add-on host');
  }
  for (const backend of backends) results[backend] = await work(backend);
  if (backends.includes('extension')) {
    await sharedPage();
    await addOn();
    await cookieScope();
    await withdrawal();
  }
  console.table(results);
  // Known limit: chrome.debugger traces carry no browser-process events, so the trace summary has no page URL.
  const comparable = ({ 'mcp.traceUrl': _, ...rest }) => rest;
  if (results.relay && results.extension) assert.deepEqual(comparable(results.extension), comparable(results.relay));
  for (const [backend, facts] of Object.entries(results)) {
    for (const [key, value] of Object.entries(facts)) if (value === false) assert.ok(['ab.otherScopeSees', 'mcp.seesHumanTab'].includes(key), `${backend} ${key}`);
  }
  console.log('ALL PASS');
} catch (e) {
  console.log(chromeLog.split('\n').filter((l) => /native|extension|kitetab/i.test(l)).slice(-20).join('\n'));
  throw e;
} finally {
  eyes.close();
  for (const child of children.reverse()) child.kill();
  site.close(); site.closeAllConnections(); frameSite.close(); frameSite.closeAllConnections();
  await sleep(1000);
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit(0);
