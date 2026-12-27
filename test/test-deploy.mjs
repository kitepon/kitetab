// Self-check of the install scripts with a throwaway HOME and stubbed uname/launchctl/systemctl: node test/test-deploy.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const badPorts = ['abc', '65536', '-1', '   ', '９２２３'];

// register-task.ps1: the port is checked before anything is stopped, and reaches the task's command line.
const task = readFileSync(join(here, 'deploy', 'windows', 'register-task.ps1'), 'utf8');
assert.ok(task.includes("if ($Port -eq '') { $Port = '9223' }"), 'default 9223');
assert.ok(task.includes("$Port -notmatch '^[0-9]{1,5}$' -or [int]$Port -gt 65535"), '0..65535');
assert.ok(task.indexOf('bad KITETAB_PORT') < task.indexOf('Stop-ScheduledTask -TaskName'), 'checked before stopping');
assert.match(task, /--user-data-dir .* --port \$Port"/);

if (process.platform === 'win32') {
  // Only rejected values are run: an accepted one would register a real task.
  const env = { ...process.env };
  delete env.KITETAB_PORT;
  delete env.KITETAB_CHROME_DIR;
  const register = (args, extra) => spawnSync('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'deploy', 'windows', 'register-task.ps1'), ...args],
    { env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 });
  for (const bad of badPorts) {
    for (const out of [register(['-Port', bad]), register([], { KITETAB_PORT: bad })]) {
      assert.notEqual(out.status, 0, bad);
      assert.match(out.stderr.replace(/\r?\n/g, ''), /bad ?KITETAB_PORT/, bad);
    }
  }
  console.log('ALL PASS');
  process.exit(0);
}
const home = mkdtempSync(join(tmpdir(), 'relay-deploy-'));
try {
  const stubs = join(home, 'stubs');
  for (const d of ['stubs', '.ssh', 'dotfiles']) mkdirSync(join(home, d));
  writeFileSync(join(stubs, 'uname'), '#!/bin/sh\necho Darwin\n', { mode: 0o755 });
  const calls = join(home, 'calls');
  for (const name of ['launchctl', 'systemctl']) writeFileSync(join(stubs, name), `#!/bin/sh\necho "$0 $*" >> '${calls}'\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: stubs + delimiter + process.env.PATH };
  delete env.KITETAB_PORT;
  delete env.KITETAB_CHROME_DIR;

  // Linux: the port reaches the unit; a bad one writes and calls nothing.
  const linux = () => execFileSync('sh', [join(here, 'deploy', 'linux', 'install.sh')], { env, encoding: 'utf8', stdio: 'pipe' });
  const unit = join(home, '.config', 'systemd', 'user', 'kitetab.service');
  for (const bad of [...badPorts, '123456']) {
    env.KITETAB_PORT = bad;
    assert.throws(linux, /bad KITETAB_PORT/, bad);
  }
  assert.ok(!existsSync(unit) && !existsSync(calls), 'nothing touched');
  for (const [given, port] of [[undefined, '9223'], ['', '9223'], ['12345', '12345'], ['0', '0']]) {
    if (given === undefined) delete env.KITETAB_PORT; else env.KITETAB_PORT = given;
    assert.ok(linux().includes(`port: ${port})`));
    assert.match(readFileSync(unit, 'utf8'), new RegExp(`--user-data-dir ".*/google-chrome" --port "${port}"\n`));
  }
  delete env.KITETAB_PORT;
  rmSync(calls);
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
  env.KITETAB_PORT = '12345';
  run('install.sh');
  assert.match(readFileSync(real, 'utf8'), /run-relay\.sh' '[^']+' '[^']+Chrome Data' '12345'"/);
  delete env.KITETAB_CHROME_DIR;
  run('install.sh');
  assert.match(readFileSync(real, 'utf8'), /run-relay\.sh' '[^']+' '' '12345'"/);
  // A bad port stops nothing and changes nothing; uninstall does not care.
  const installed = readFileSync(real, 'utf8');
  rmSync(calls);
  for (const bad of badPorts) {
    env.KITETAB_PORT = bad;
    assert.throws(() => run('install.sh'), /bad KITETAB_PORT/, bad);
  }
  assert.ok(!existsSync(calls), 'the running agent is not stopped');
  assert.equal(readFileSync(real, 'utf8'), installed);
  run('uninstall.sh');
  assert.equal(readFileSync(real, 'utf8'), other + '\n');
  delete env.KITETAB_PORT;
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
  assert.match(await relayArgs(), /Library\/Application Support\/Google\/Chrome\n$/);
  assert.match(await relayArgs('', '12345'), /Google\/Chrome\n--port\n12345\n$/);
  env.KITETAB_PORT = '0';
  assert.match(await relayArgs('/custom/Chrome Data'), /Chrome Data\n--port\n0\n$/);
  delete env.KITETAB_PORT;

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
