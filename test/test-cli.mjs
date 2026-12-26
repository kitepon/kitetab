// Self-check of the packed npm package: node test/test-cli.mjs (needs the npm cache or the network)
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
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
  assert.equal(spawnSync(process.execPath, [cli, 'nope'], { env }).status, 64);
  relay = spawn(process.execPath, [cli, 'relay', '--user-data-dir', dir, '--port', '0'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => { relay.stdout.once('data', resolve); relay.once('exit', () => reject(new Error('relay exited'))); });
  assert.match(execFileSync(process.execPath, [cli, 'mcp', '--version'], { env, encoding: 'utf8', timeout: 30000 }), /^\d+\.\d+\.\d+/);
  assert.match(execFileSync(process.execPath, [cli, 'ab', '--version'], { env, encoding: 'utf8', timeout: 30000 }), /0\.45\.1/);
  console.log('ALL PASS');
} finally {
  relay?.kill();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
