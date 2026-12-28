// Self-check of kitetab setup / uninstall in a throwaway home: node test/test-setup.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_ID, launcher, WINDOWS_RETIRE_SCRIPT } from '../bin/setup.mjs';

assert.equal(EXTENSION_ID, 'ondgfinoneeljdegepkelifjkkhloleg'); // the store listing
assert.equal(launcher('C:\\n o\\node.exe', 'C:\\h\\native-host.mjs', 'win32'), '@echo off\r\n"C:\\n o\\node.exe" "C:\\h\\native-host.mjs"\r\n');
assert.equal(launcher("/a'b/node", '/h', 'linux'), "#!/bin/sh\nexec '/a'\\''b/node' '/h'\n");
// A machine without the 0.2 task must not fail setup. The Windows run looks up a task name that does not exist.
assert.match(WINDOWS_RETIRE_SCRIPT, /if \(-not \$t\) \{ exit 0 \}/);
if (process.platform === 'win32') {
  const script = WINDOWS_RETIRE_SCRIPT.replaceAll('-TaskName kitetab', '-TaskName kitetab-selftest-absent');
  const none = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.stdout, '');
}
// Windows registers in the real registry and Task Scheduler: beyond the above, only its launcher text is checked here.
if (process.platform !== 'linux' && process.platform !== 'darwin') { console.log('ALL PASS'); process.exit(0); }

const home = mkdtempSync(join(tmpdir(), 'kitetab-setup-'));
try {
  const cli = fileURLToPath(new URL('../bin/kitetab.mjs', import.meta.url));
  const stubs = join(home, 'stubs');
  mkdirSync(stubs);
  writeFileSync(join(stubs, 'systemctl'), `#!/bin/sh\necho "$*" >> '${home}/systemctl.log'\n`);
  chmodSync(join(stubs, 'systemctl'), 0o755);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, 'data'), PATH: stubs + delimiter + process.env.PATH };
  delete env.KITETAB_PORT;
  delete env.KITETAB_CHROME_DIR;
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  const linux = process.platform === 'linux';
  const host = linux ? join(home, 'data', 'kitetab', 'host') : join(home, 'Library', 'Application Support', 'KiteTab', 'host');
  const chromeDir = linux ? join(home, '.config', 'google-chrome') : join(home, 'Library', 'Application Support', 'Google', 'Chrome');
  const manifestFile = join(chromeDir, 'NativeMessagingHosts', 'dev.kitepon.kitetab.json');
  const unit = join(home, '.config', 'systemd', 'user', 'kitetab.service');
  if (linux) {
    mkdirSync(join(unit, '..'), { recursive: true });
    writeFileSync(unit, '[Service]\n');
  }
  for (const bad of [['--extension-id', 'x'], ['--port', '65536'], ['--bogus']]) assert.equal(run('setup', ...bad).status, 64);
  assert.ok(!existsSync(host));

  const stateFile = join(home, 'state', 'endpoint');
  const other = 'b'.repeat(32);
  const done = run('setup', '--extension-id', other, '--state-file', stateFile);
  assert.equal(done.status, 0, done.stderr);
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  assert.deepEqual(manifest.allowed_origins, [EXTENSION_ID, other].map((id) => `chrome-extension://${id}/`));
  assert.equal(manifest.path, join(host, 'native-host.sh'));
  assert.ok(readFileSync(manifest.path, 'utf8').includes(process.execPath));
  if (linux) {
    assert.ok(!existsSync(unit), 'the 0.2 service is retired');
    assert.match(readFileSync(join(home, 'systemctl.log'), 'utf8'), /--user disable --now kitetab/);
  }
  // The installed copy runs on its own: it greets the extension and leaves when the pipe closes.
  const out = spawnSync(manifest.path, [], { env, input: '', timeout: 20_000 });
  assert.equal(out.status, 0, String(out.stderr));
  assert.match(out.stdout.toString('latin1'), /"t":"hello","protocolVersion":1/);

  mkdirSync(join(stateFile, '..'), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ url: 'ws://127.0.0.1:1/devtools/browser', token: 'a'.repeat(32), mode: 'extension' }));
  assert.equal(run('uninstall').status, 0);
  for (const gone of [host, manifestFile, stateFile]) assert.ok(!existsSync(gone), gone);
  console.log('ALL PASS');
} finally {
  rmSync(home, { recursive: true, force: true });
}
