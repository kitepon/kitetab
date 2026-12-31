// Self-check of the packed npm package: node test/test-cli.mjs (needs the npm cache or the network)
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'kitetab-cli-'));
const npm = (args, cwd) => execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
let relay;
try {
  const tarball = npm(['pack', '--silent', '--pack-destination', dir], here).trim().split('\n').pop();
  npm(['install', '--silent', '--no-audit', '--no-fund', '--prefix', dir, join(dir, tarball)], dir);
  const cli = join(dir, 'node_modules', 'kitetab', 'bin', 'kitetab.mjs');
  const env = { ...process.env, KITETAB_STATE_FILE: join(dir, 'state', 'endpoint') };
  delete env.KITETAB_PORT;
  for (const file of ['native-host.mjs', 'extension/manifest.json', 'extension/popup-guard.js', 'bin/setup.mjs']) {
    assert.ok(existsSync(join(dir, 'node_modules', 'kitetab', file)), file);
  }
  assert.equal(spawnSync(process.execPath, [cli, 'nope'], { env }).status, 64);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  assert.equal(run('--help').status, 0);
  assert.equal(run('relay', '--help').status, 0);
  assert.match(run('--version').stdout, /^\d+\.\d+\.\d+/);
  // Chrome closed (no endpoint file): the MCP server still starts and stays.
  const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.match(execFileSync(process.execPath, [cli, 'mcp'], { env, encoding: 'utf8', timeout: 30000, input: `${initialize}\n`, stdio: ['pipe', 'pipe', 'ignore'] }), /"serverInfo"/);
  for (const bad of [['relay', '--bogus'], ['ab', 'open', 'https://example.com']]) {
    const out = run(...bad);
    assert.notEqual(out.status, 0);
    assert.equal(out.stderr.trim().split('\n').length, 1, out.stderr);
  }
  // With KITETAB_UPSTREAM_URL, `kitetab relay` adds no Chrome directory; the idle exit ends it at once.
  const probe = 'data:text/javascript,' + encodeURIComponent('process.on("exit", () => console.log("added=" + process.argv.includes("--user-data-dir")))');
  const remote = spawnSync(process.execPath, ['--import', probe, cli, 'relay', '--port', '0'], {
    env: { ...env, KITETAB_UPSTREAM_URL: 'ws://127.0.0.1:9', KITETAB_IDLE_EXIT_MS: '1' }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(remote.status, 0, remote.stderr);
  assert.match(remote.stdout, /added=false/);
  // KITETAB_PORT becomes --port unless argv already has one.
  const ports = 'data:text/javascript,' + encodeURIComponent('process.on("exit", () => console.log("ports=" + JSON.stringify(process.argv.filter((a, i, all) => a === "--port" || all[i - 1] === "--port"))))');
  const forwarded = (port, ...args) => spawnSync(process.execPath, ['--import', ports, cli, 'relay', ...args], {
    env: { ...env, KITETAB_PORT: port, KITETAB_UPSTREAM_URL: 'ws://127.0.0.1:9', KITETAB_IDLE_EXIT_MS: '1' }, encoding: 'utf8', timeout: 30000,
  });
  assert.match(forwarded('0').stdout, /ports=\["--port","0"\]/);
  assert.match(forwarded('abc', '--port', '0').stdout, /ports=\["--port","0"\]/);
  assert.equal(forwarded('abc').status, 64);
  // Without a live add-on host, a local relay needs to be asked for by name.
  assert.match(run('relay').stderr, /kitetab@latest setup/);
  relay = spawn(process.execPath, [cli, 'relay', '--legacy-cdp', '--user-data-dir', dir, '--port', '0'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => { relay.stdout.once('data', resolve); relay.once('exit', () => reject(new Error('relay exited'))); });
  assert.match(execFileSync(process.execPath, [cli, 'mcp', '--version'], { env, encoding: 'utf8', timeout: 30000 }), /^\d+\.\d+\.\d+/);
  assert.match(execFileSync(process.execPath, [cli, 'ab', '--version'], { env, encoding: 'utf8', timeout: 30000 }), /0\.45\.1/);
  for (const scope of [['--scope', 'demo'], ['--scope=demo']]) {
    assert.match(execFileSync(process.execPath, [cli, 'mcp', ...scope, '--version'], { env, encoding: 'utf8', timeout: 30000 }), /^\d+\.\d+\.\d+/);
  }
  for (const bad of [['bad name'], ['--help'], ['a', '--scope', 'b']]) assert.equal(run('mcp', '--scope', ...bad).status, 64);
  const ssh = (...args) => spawnSync(process.execPath, [join(dir, 'node_modules', 'kitetab', 'bin', 'kitetab-ssh.mjs'), ...args], { env, encoding: 'utf8' });
  assert.equal(ssh('--help').status, 0);
  for (const bad of [[], ['-oProxyCommand=x', 'mcp'], ['h', 'mcp', '--scope', '--help'], ['h', 'nope']]) assert.equal(ssh(...bad).status, 64);
  console.log('ALL PASS');
} finally {
  relay?.kill();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
