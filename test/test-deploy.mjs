// Self-check of the macOS scripts with a throwaway HOME and stubbed uname/launchctl: node test/test-deploy.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') { console.log('ALL PASS (skipped on Windows)'); process.exit(0); }
const here = fileURLToPath(new URL('..', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'relay-deploy-'));
try {
  const stubs = join(home, 'stubs');
  for (const d of ['stubs', '.ssh', 'dotfiles']) mkdirSync(join(home, d));
  writeFileSync(join(stubs, 'uname'), '#!/bin/sh\necho Darwin\n', { mode: 0o755 });
  writeFileSync(join(stubs, 'launchctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: stubs + delimiter + process.env.PATH };
  const run = (script) => execFileSync('sh', [join(here, 'deploy', 'macos', script)], { env });
  const real = join(home, 'dotfiles', 'authorized_keys'), link = join(home, '.ssh', 'authorized_keys');
  const other = 'ssh-ed25519 AAAAother someone@example'; // no trailing newline
  writeFileSync(real, other);
  symlinkSync(real, link);

  run('install.sh'); run('install.sh');
  const lines = readFileSync(real, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2, 'idempotent');
  assert.equal(lines[0], other);
  assert.match(lines[1], /^from="127\.0\.0\.1,::1",restrict,command="'.*run-relay\.sh' '.*'" ssh-ed25519 \S+ kitetab-loopback$/);
  assert.ok(lstatSync(link).isSymbolicLink(), 'symlink kept');
  run('uninstall.sh');
  assert.equal(readFileSync(real, 'utf8'), other + '\n');
  env.KITETAB_CHROME_DIR = join(home, 'Chrome Data');
  run('install.sh');
  assert.match(readFileSync(real, 'utf8'), /run-relay\.sh' '[^']+' '[^']+Chrome Data'/);
  env.KITETAB_CHROME_DIR = "/bad'dir";
  assert.throws(() => run('install.sh'), /unsupported character/);
  delete env.KITETAB_CHROME_DIR;
  run('uninstall.sh');
  const echo = join(home, 'echo-node');
  writeFileSync(echo, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  // stdin stays open: EOF makes the wrapper stop the relay, possibly before it has printed.
  const relayArgs = (...extra) => new Promise((resolve) => {
    const p = spawn('sh', [join(here, 'deploy', 'macos', 'run-relay.sh'), echo, ...extra], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => { p.stdin.end(); resolve(out); });
  });
  assert.match(await relayArgs('/custom/Chrome Data'), /--user-data-dir\n\/custom\/Chrome Data\n/);
  assert.match(await relayArgs(), /Library\/Application Support\/Google\/Chrome\n/);

  // run-relay.sh ends when the relay ends (stdin still open), and stops the relay on stdin EOF.
  const fake = join(home, 'fake-node');
  const wrapper = (seconds) => {
    writeFileSync(fake, `#!/bin/sh\nexec sleep ${seconds}\n`, { mode: 0o755 });
    const p = spawn('sh', [join(here, 'deploy', 'macos', 'run-relay.sh'), fake], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    p.stdout.resume(); p.stderr.resume();
    return { p, closed: new Promise((r) => p.on('close', r)) };
  };
  const within = (promise) => Promise.race([promise.then(() => true), new Promise((r) => setTimeout(r, 8000, false).unref())]);
  const ends = wrapper(1);
  assert.ok(await within(ends.closed), 'wrapper exits with the relay');
  ends.p.stdin.end();
  const stops = wrapper(60);
  stops.p.stdin.end();
  assert.ok(await within(stops.closed), 'stdin EOF stops the relay');
  console.log('ALL PASS');
} finally {
  rmSync(home, { recursive: true, force: true });
}
