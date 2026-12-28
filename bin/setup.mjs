// kitetab setup / uninstall: put the Native Messaging host where it stays, and register it with Chrome.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { system32 } from '../programs.mjs';
import { DEFAULT_STATE_FILE, fail, peekState } from '../state.mjs';

export const HOST_NAME = 'dev.kitepon.kitetab';
// The Chrome Web Store ID. --extension-id adds a development build (an unpacked extension/ has another ID).
export const EXTENSION_ID = 'ondgfinoneeljdegepkelifjkkhloleg';
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('..', import.meta.url));
const registry = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`;

export function hostDir() {
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'KiteTab', 'host');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'KiteTab', 'host');
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'kitetab', 'host');
}

// Where Chrome looks. A directory given in KITETAB_CHROME_DIR (a non-default profile root) gets one too.
function manifestDirs() {
  if (process.platform === 'win32') return [];
  const base = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const browsers = process.platform === 'darwin'
    ? [['Google', 'Chrome'], ['Google', 'Chrome Beta'], ['Google', 'Chrome for Testing'], ['Chromium']]
    : [['google-chrome'], ['google-chrome-beta'], ['google-chrome-for-testing'], ['chromium']];
  const roots = browsers.map((parts) => join(base, ...parts)).filter((dir, i) => i === 0 || existsSync(dir));
  if (process.env.KITETAB_CHROME_DIR) roots.push(resolve(process.env.KITETAB_CHROME_DIR));
  return roots.map((dir) => join(dir, 'NativeMessagingHosts'));
}

const quote = (path) => `'${path.replaceAll("'", `'\\''`)}'`;
export function launcher(node, host, platform = process.platform) {
  if (platform !== 'win32') return `#!/bin/sh\nexec ${quote(node)} ${quote(host)}\n`;
  if (/["%]/.test(node + host)) fail(`unsupported character in path: ${node} or ${host}`);
  return `@echo off\r\n"${node}" "${host}"\r\n`;
}

function install({ extensionId, port, stateFile }) {
  const dir = hostDir();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'extension'), { recursive: true, mode: 0o700 });
  for (const file of ['native-host.mjs', 'state.mjs', 'programs.mjs', join('extension', 'chunk.js')]) cpSync(join(root, file), join(dir, file));
  cpSync(dirname(require.resolve('ws/package.json')), join(dir, 'node_modules', 'ws'), { recursive: true });
  const { version } = require('../package.json');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module', version }) + '\n');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ version, port, stateFile }) + '\n');
  const start = join(dir, process.platform === 'win32' ? 'native-host.cmd' : 'native-host.sh');
  writeFileSync(start, launcher(process.execPath, join(dir, 'native-host.mjs')));
  if (process.platform !== 'win32') chmodSync(start, 0o755);
  const ids = [...new Set([EXTENSION_ID, ...(extensionId ? [extensionId] : [])])];
  const manifest = JSON.stringify({
    name: HOST_NAME, description: 'KiteTab', path: start, type: 'stdio',
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  }, null, 2) + '\n';
  if (process.platform === 'win32') {
    const file = join(dir, `${HOST_NAME}.json`);
    writeFileSync(file, manifest);
    execFileSync(system32('reg.exe'), ['add', registry, '/ve', '/t', 'REG_SZ', '/d', file, '/f'], { stdio: 'ignore' });
  }
  for (const target of manifestDirs()) {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, `${HOST_NAME}.json`), manifest);
  }
  return dir;
}

// Stop-ScheduledTask ends only conhost: also end the relay it started, found from the task's own arguments.
// `exit 0`, not `return`: after the failed lookup of a missing task, powershell.exe -Command would exit 1.
export const WINDOWS_RETIRE_SCRIPT = `$ErrorActionPreference = 'Stop'
$t = Get-ScheduledTask -TaskName kitetab -ErrorAction SilentlyContinue
if (-not $t) { exit 0 }
$relay = if ($t.Actions[0].Arguments -match '"([^"]*relay\\.mjs)"') { $Matches[1] }
Stop-ScheduledTask -TaskName kitetab -ErrorAction SilentlyContinue
if ($relay) { Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($relay) -and (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User -eq $env:USERNAME } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force } }
Unregister-ScheduledTask -TaskName kitetab -Confirm:$false
'retired'`;

// The 0.2.x relay services and their endpoint would otherwise keep winning over the add-on.
export function retireRelayServices() {
  if (process.platform === 'linux') {
    const config = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
    const unit = join(config, 'systemd', 'user', 'kitetab.service');
    if (!existsSync(unit)) return null;
    const stop = spawnSync('systemctl', ['--user', 'disable', '--now', 'kitetab'], { encoding: 'utf8' });
    if (stop.status !== 0) throw new Error(`cannot stop the kitetab service: ${(stop.stderr || stop.error?.message || '').trim()}`);
    rmSync(unit);
    spawnSync('systemctl', ['--user', 'daemon-reload']);
    return 'systemd user service kitetab';
  }
  if (process.platform === 'darwin') {
    const plist = join(homedir(), 'Library', 'LaunchAgents', `${HOST_NAME}.plist`);
    if (!existsSync(plist) && !existsSync(join(homedir(), '.ssh', 'kitetab-loopback'))) return null;
    execFileSync('/bin/sh', [join(root, 'deploy', 'macos', 'uninstall.sh')], { stdio: 'ignore' });
    return 'LaunchAgent dev.kitepon.kitetab and its loopback SSH key';
  }
  if (process.platform === 'win32') {
    const powershell = join(dirname(system32('reg.exe')), 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const out = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_RETIRE_SCRIPT], { encoding: 'utf8' });
    return out.includes('retired') ? 'scheduled task kitetab' : null;
  }
  return null;
}

export function setup(argv) {
  let opt;
  const usage = 'usage: kitetab setup [--extension-id ID] [--port N] [--state-file PATH]';
  try {
    ({ values: opt } = parseArgs({ args: argv, options: {
      'extension-id': { type: 'string' }, port: { type: 'string', default: process.env.KITETAB_PORT || '0' },
      'state-file': { type: 'string', default: DEFAULT_STATE_FILE }, help: { type: 'boolean', short: 'h' },
    } }));
  } catch (e) { fail(`${e.message.split('. ')[0]}. ${usage}`, 64); }
  if (opt.help) return console.log(usage);
  if (opt['extension-id'] !== undefined && !/^[a-p]{32}$/.test(opt['extension-id'])) fail('--extension-id must be 32 letters a-p', 64);
  if (!/^\d{1,5}$/.test(opt.port) || Number(opt.port) > 65535) fail(`bad --port: ${opt.port}`, 64);
  if (!['linux', 'darwin', 'win32'].includes(process.platform)) fail(`setup does not support ${process.platform}`, 64);
  const dir = install({ extensionId: opt['extension-id'], port: Number(opt.port), stateFile: resolve(opt['state-file']) });
  console.log(`host installed in ${dir}`);
  try {
    const retired = retireRelayServices();
    if (retired) console.log(`retired the 0.2.x relay: ${retired}`);
  } catch (e) { fail(`could not retire the 0.2.x relay service: ${e.message.trim()}`); }
  console.log('next: install the KiteTab extension in Chrome, then open the KiteTab popup and agree.');
}

export function uninstall() {
  const dir = hostDir();
  let stateFile = DEFAULT_STATE_FILE;
  try { stateFile = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).stateFile ?? stateFile; } catch { /* not installed */ }
  if (process.platform === 'win32') spawnSync(system32('reg.exe'), ['delete', registry, '/f'], { stdio: 'ignore' });
  for (const target of manifestDirs()) rmSync(join(target, `${HOST_NAME}.json`), { force: true });
  rmSync(dir, { recursive: true, force: true });
  if (peekState(stateFile)?.mode === 'extension') rmSync(stateFile, { force: true });
  console.log('uninstalled');
}
