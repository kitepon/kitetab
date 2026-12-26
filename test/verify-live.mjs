// Live proof on an isolated Chrome profile: nothing done through the relay moves the human's focus or tab.
// usage: node verify-live.mjs  (CHROME=path overrides; HUMAN=other (Linux) focuses a second app instead of the test Chrome)
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';

const here = fileURLToPath(new URL('..', import.meta.url));
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const os = process.platform;
const CHROME = process.env.CHROME ?? { linux: '/usr/bin/google-chrome', darwin: '/Applications/Google Chrome.app', win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' }[os];
const posts = [];
const site = createServer((req, res) => {
  let body = ''; req.on('data', (d) => (body += d)); req.on('end', () => {
    const name = req.url.slice(1) || 'page';
    if (req.method === 'POST') posts.push(body);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(name !== 'page' ? `<title>${name}</title><p>${name} ${body}` : `<title>aiwork</title><body style="margin:0">
<button id=b style="display:block;width:200px;height:60px" onclick="window.clicks=(window.clicks||0)+1">count</button>
<input id=i aria-label=field style="display:block;height:40px">
<a href=/blank target=_blank style="display:block;height:40px">blanklink</a>
<form method=post action=/posted target=_blank><input type=hidden name=k value=v><button style="height:40px">send</button></form>
<button style="display:block;height:40px" onclick="window.open('/opened')">opener</button>
<script>window.ticks=0;const f=()=>{ticks++;requestAnimationFrame(f)};f()</script>`);
  });
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${site.address().port}/`;

const dirs = [], procs = [];
async function chrome(title) {
  const dir = mkdtempSync(join(tmpdir(), 'nf-')); dirs.push(dir);
  const args = [`--user-data-dir=${dir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--password-store=basic', '--use-mock-keychain', base + title];
  if (os === 'darwin') execFileSync('open', ['-g', '-n', '-a', CHROME, '--args', ...args]);
  else procs.push(spawn(CHROME, args, { stdio: 'ignore' }));
  const file = join(dir, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !(existsSync(file) && statSync(file).size); i++) await sleep(200);
  const [port, path] = readFileSync(file, 'utf8').trim().split(/\r?\n/);
  return { dir, url: `ws://127.0.0.1:${port}${path}` };
}

async function cdp(url, headers) {
  const ws = new WebSocket(url, { maxPayload: 256 * 1024 * 1024, headers });
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  let id = 0; const wait = new Map(); const events = [];
  ws.on('message', (d) => { const m = JSON.parse(d); if (m.id) wait.get(m.id)?.(m); else events.push(m); });
  const send = (method, params = {}, sessionId) => new Promise((res) => {
    const n = ++id; const t = setTimeout(() => res({ error: { message: 'TIMEOUT ' + method } }), 10000);
    wait.set(n, (m) => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: n, method, params, sessionId }));
  });
  const ok = async (...a) => { const m = await send(...a); assert.ok(!m.error, a[0] + ': ' + m.error?.message); return m.result; };
  const ev = async (s, expression) => (await ok('Runtime.evaluate', { expression, returnByValue: true }, s)).result.value;
  return { ws, send, ok, ev, events };
}

// OS-level keyboard focus, as the human experiences it.
let winProbe;
if (os === 'win32') {
  winProbe = spawn('powershell', ['-NoProfile', '-Command', "Add-Type 'using System;using System.Text;using System.Runtime.InteropServices;public class F{[DllImport(\"user32.dll\")]public static extern IntPtr GetForegroundWindow();[DllImport(\"user32.dll\",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);}'; while($null -ne [Console]::In.ReadLine()){ $h=[F]::GetForegroundWindow(); $s=New-Object Text.StringBuilder 300; [void][F]::GetWindowText($h,$s,300); [Console]::Out.WriteLine(\"$h $s\") }"], { stdio: ['pipe', 'pipe', 'inherit'] });
  procs.push(winProbe);
}
async function focus() {
  if (os === 'linux') return (await run('xdotool', ['getactivewindow', 'getwindowname'])).stdout.trim();
  if (os === 'darwin') { const front = (await run('lsappinfo', ['front'])).stdout.trim(); return (await run('lsappinfo', ['info', '-only', 'pid', '-only', 'name', front])).stdout.replace(/\s+/g, ' ').trim(); }
  winProbe.stdin.write('\n');
  return new Promise((r) => winProbe.stdout.once('data', (d) => r(d.toString().trim())));
}

let relay, failed = 0;
try {
  const main = await chrome('human');
  const direct = await cdp(main.url);
  await sleep(1500);
  const human = (await direct.ok('Target.getTargets')).targetInfos.find((t) => t.type === 'page' && t.url === base + 'human');
  const H = (await direct.ok('Target.attachToTarget', { targetId: human.targetId, flatten: true })).sessionId;
  if (os === 'linux') {
    if (process.env.HUMAN === 'other') { await chrome('otherapp'); await sleep(2000); }
    const name = process.env.HUMAN === 'other' ? '^otherapp' : '^human';
    execFileSync('sh', ['-c', `xdotool windowactivate --sync $(xdotool search --name '${name}' | tail -1)`]);
    await sleep(500);
  }
  if (os === 'win32' && process.env.HUMAN_APP) {
    // Our own window as the "other app", so nothing of the human's is touched or closed.
    procs.push(spawn('powershell', ['-NoProfile', '-Command', "Add-Type -AssemblyName System.Windows.Forms; $f=New-Object Windows.Forms.Form; $f.Text='human-app'; $f.TopMost=$false; $f.Add_Shown({$f.Activate()}); [void]$f.ShowDialog()"], { stdio: 'ignore' }));
    await sleep(3000);
  }
  if (os === 'darwin' && process.env.HUMAN_APP) { execFileSync('open', ['-a', process.env.HUMAN_APP]); await sleep(2000); }
  const state = async () => ({ focus: await focus(), human: await direct.ev(H, 'location.pathname + " " + document.visibilityState') });
  const before = await state();
  console.log('platform', os, 'human baseline', before);
  const step = async (label, fn) => {
    try {
      const note = await fn();
      await sleep(700);
      assert.deepEqual(await state(), before, 'human focus/tab changed');
      console.log('PASS', label, note ?? '');
    } catch (e) { failed++; console.log('FAIL', label, e.message.split('\n').slice(0, 6).join(' ')); }
  };

  const stateFile = join(main.dir, 'state', 'endpoint');
  relay = spawn(process.execPath, [here + 'relay.mjs', '--user-data-dir', main.dir, '--port', '0', '--state-file', stateFile], { stdio: ['ignore', 'pipe', 'inherit'] });
  procs.push(relay);
  await new Promise((r) => relay.stdout.once('data', r));
  const { url: base_, token } = JSON.parse(readFileSync(stateFile, 'utf8'));
  const url = base_ + '/verify', auth = { Authorization: 'Bearer ' + token };
  const env = { ...process.env, KITETAB_STATE_FILE: stateFile };

  const c = await cdp(url, auth);
  let targetId, A;
  await step('human tabs invisible and refused', async () => {
    assert.deepEqual((await c.ok('Target.getTargets')).targetInfos.filter((t) => t.type !== 'browser'), []);
    for (const m of ['Target.attachToTarget', 'Target.closeTarget']) assert.match((await c.send(m, { targetId: human.targetId, flatten: true })).error.message, /not an AI-owned/);
    assert.ok((await c.send('Runtime.evaluate', { expression: '1' }, H)).error);
    assert.ok((await c.send('Target.createBrowserContext')).error);
  });
  await step('create + attach background tab', async () => {
    ({ targetId } = await c.ok('Target.createTarget', { url: base, newWindow: true, width: 500, height: 400 }));
    A = (await c.ok('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await sleep(800);
    return await c.ev(A, 'document.title + " " + document.visibilityState');
  });
  const center = (selector) => c.ev(A, `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + 5, r.y + 5]; })()`);
  const click = async (selector) => { const [x, y] = await center(selector); for (const type of ['mousePressed', 'mouseReleased']) await c.ok('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, A); };
  const open = async () => { await c.ok('Page.navigate', { url: base }, A); await sleep(800); };
  const landed = async (path) => { await sleep(800); assert.equal(await c.ev(A, 'location.pathname'), path); };
  await step('click', async () => { await click('#b'); assert.equal(await c.ev(A, 'window.clicks'), 1); });
  await step('type', async () => { await click('#i'); await c.ok('Input.insertText', { text: 'abc' }, A); assert.equal(await c.ev(A, 'i.value'), 'abc'); });
  await step('animation frames + screenshot', async () => { const t = await c.ev(A, 'ticks'); await sleep(500); assert.ok((await c.ev(A, 'ticks')) > t); assert.ok((await c.ok('Page.captureScreenshot', {}, A)).data.length > 1000); });
  await step('bringToFront / activateTarget swallowed', async () => { await c.ok('Page.bringToFront', {}, A); await c.ok('Target.activateTarget', { targetId }); });
  await step('target=_blank stays in tab', async () => { await click('a'); await landed('/blank'); });
  await step('POST form target=_blank stays in tab', async () => { await open(); await click('form button'); await landed('/posted'); assert.deepEqual(posts, ['k=v']); });
  await step('window.open stays in tab', async () => { await open(); await click('button[onclick^="window.open"]'); await landed('/opened'); });
  await step('empty window.open keeps page', async () => { await open(); assert.equal(await c.ev(A, 'String(window.open())'), 'null'); await landed('/'); });
  await step('alert', async () => { await c.ok('Page.enable', {}, A); const shown = c.send('Runtime.evaluate', { expression: 'alert(1)' }, A); await sleep(800); await c.ok('Page.handleJavaScriptDialog', { accept: true }, A); await shown; });
  const aiPages = async () => (await direct.ok('Target.getTargets')).targetInfos.filter((t) => t.type === 'page' && t.url.startsWith(base) && t.url !== base + 'human').length;
  await step('disconnect keeps tabs; Browser.close closes them and leaves Chrome up', async () => {
    c.ws.close(); await sleep(500);
    const other = await cdp(base_ + '/other', auth);
    assert.deepEqual((await other.ok('Target.getTargets')).targetInfos.filter((t) => t.type === 'page'), []);
    assert.match((await other.send('Target.closeTarget', { targetId })).error.message, /not an AI-owned/);
    other.ws.close();
    const c2 = await cdp(url, auth);
    assert.deepEqual((await c2.ok('Target.getTargets')).targetInfos.filter((t) => t.type === 'page').map((t) => t.targetId), [targetId]);
    await c2.ok('Browser.close'); await sleep(500);
    assert.equal(await aiPages(), 0);
    assert.ok((await direct.ok('Browser.getVersion')).product);
  });

  const ab = async (...a) => (await run(process.execPath, [here + 'bin/agent-browser.mjs', '--scope', 'ab' + process.pid, ...a], { env, timeout: 40000 })).stdout.trim().replace(/\s+/g, ' ').slice(0, 160);
  await step('agent-browser open (0 owned tabs)', () => ab('open', base));
  await step('agent-browser click + fill', async () => { await ab('click', '#b'); await ab('fill', '#i', 'xyz'); const v = await ab('eval', 'i.value + clicks'); assert.match(v, /xyz1/); return v; });
  await step('agent-browser screenshot', () => ab('screenshot', join(main.dir, 'ab.png')));
  await step('agent-browser popup link', async () => { await ab('click', 'a'); await sleep(800); assert.match(await ab('eval', 'location.pathname'), /blank/); });
  await step('agent-browser tab new', () => ab('tab', 'new', base + 'second'));
  await step('agent-browser close removes its tabs', async () => { assert.ok((await aiPages()) > 0); await ab('close'); await sleep(800); assert.equal(await aiPages(), 0); });

  const mcp = spawn(process.execPath, [here + 'bin/mcp.mjs'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  procs.push(mcp);
  let buf = '', n = 0; const wait = new Map();
  mcp.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); wait.get(m.id)?.(m); } });
  const rpc = (method, params) => new Promise((r, j) => { const t = setTimeout(() => j(new Error('mcp timeout ' + (params.name ?? method))), 40000); wait.set(++n, (m) => { clearTimeout(t); r(m); }); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify', version: '0' } });
  const tool = async (name, args = {}) => { const m = await rpc('tools/call', { name, arguments: args }); const text = (m.result?.content ?? []).map((x) => x.text ?? '[' + x.type + ']').join(' '); assert.ok(!m.error && !m.result?.isError, name + ': ' + (text || JSON.stringify(m.error))); return text.replace(/\s+/g, ' '); };
  const uid = (snapshot, label) => { const m = snapshot.match(new RegExp('uid=(\\S+) \\w+ "' + label + '"')); assert.ok(m, 'no ' + label + ' in snapshot'); return m[1]; };
  await step('mcp list_pages hides human', async () => { const t = await tool('list_pages'); assert.ok(!t.includes('/human'), t); return t.slice(0, 160); });
  let pageId;
  await step('mcp new_page', async () => { const t = await tool('new_page', { url: base }); pageId = Number(t.match(/(\d+): (?:(?!\d+: ).)*?\[selected\]/)[1]); return 'pageId ' + pageId + ' ' + t.slice(0, 120); });
  await step('mcp click + fill', async () => { const s = await tool('take_snapshot', { pageId }); await tool('click', { pageId, uid: uid(s, 'count') }); await tool('fill', { pageId, uid: uid(s, 'field'), value: 'mcp' }); const v = await tool('evaluate_script', { pageId, function: '() => document.querySelector("#i").value + window.clicks' }); assert.match(v, /mcp1/); });
  await step('mcp screenshot', async () => { await tool('take_screenshot', { pageId }); });
  await step('mcp popup link', async () => { const s = await tool('take_snapshot', { pageId }); await tool('click', { pageId, uid: uid(s, 'blanklink') }); await sleep(800); assert.match(await tool('evaluate_script', { pageId, function: '() => location.pathname' }), /blank/); });
  if (os !== 'win32') await step('token not on any command line', async () => { assert.ok(!(await run('ps', ['-axww', '-o', 'args'], { maxBuffer: 1 << 24 })).stdout.includes(token)); });
  await step('mcp select_page bringToFront', async () => { await tool('select_page', { pageId, bringToFront: true }); });
  await step('mcp close_page', async () => { await tool('close_page', { pageId }); });
  await step('mcp exit removes its tabs', async () => {
    await tool('new_page', { url: base }); assert.ok((await aiPages()) > 0);
    mcp.stdin.end(); await sleep(3000);
    assert.equal(await aiPages(), 0);
  });
  direct.ws.close();
} finally {
  for (const p of procs) p.kill();
  if (os !== 'linux') for (const d of dirs) await (os === 'darwin' ? run('pkill', ['-f', d]) : run('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ? CommandLine -like '*${d.split('\\').pop()}*' | % { Stop-Process -Id $_.ProcessId -Force -ea 0 }`])).catch(() => {});
  await sleep(1000);
  for (const d of dirs) try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) { console.log('leftover temp profile', d, e.code); }
  site.close();
}
console.log(failed ? failed + ' FAILED' : 'ALL PASS');
process.exit(failed ? 1 : 0);
