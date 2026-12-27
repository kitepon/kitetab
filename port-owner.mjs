// Who holds Chrome's debugging port? The relay talks only to sockets owned by the current OS user. Contract: docs/design.md
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import { system32 } from './programs.mjs';

// /proc/net addresses that receive a connection to 127.0.0.1. Never ::1.
const LOOPBACK4 = ['0100007F', '7F000001']; // little- and big-endian
const MAPPED4 = '0000000000000000FFFF00000100007F';
const ANY4 = '00000000', ANY6 = '0'.repeat(32);
const hexPort = (port) => port.toString(16).toUpperCase().padStart(4, '0');

function linuxRows(readFileSync, path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } // no tcp6: IPv6 is off
  return text.split('\n').slice(1).map((line) => {
    const f = line.trim().split(/\s+/);
    return { local: f[1], remote: f[2], state: f[3], uid: Number(f[7]) };
  });
}

function judge(rows, uid) {
  if (!rows.length) return 'not_listening';
  return rows.every((row) => row.uid === uid) ? 'ok' : 'foreign';
}

function linux(port, localPort, { getuid, readFileSync }) {
  const v4 = linuxRows(readFileSync, '/proc/net/tcp'), v6 = linuxRows(readFileSync, '/proc/net/tcp6');
  const here = `:${hexPort(port)}`;
  if (localPort === undefined) {
    const listens = (rows, addresses) => rows.filter((row) => row.state === '0A' && addresses.some((a) => row.local === a + here));
    // The connection goes to the most specific listener: a wider one beside it never receives it.
    const tiers = [[...listens(v4, LOOPBACK4), ...listens(v6, [MAPPED4])], listens(v4, [ANY4]), listens(v6, [ANY6])];
    return judge(tiers.find((rows) => rows.length) ?? [], getuid());
  }
  const peer = `:${hexPort(localPort)}`;
  const accepted = (addresses) => (row) => row.state === '01'
    && addresses.some((a) => row.local === a + here && row.remote === a + peer);
  return judge([...v4.filter(accepted(LOOPBACK4)), ...v6.filter(accepted([MAPPED4]))], getuid());
}

// Resolves instead of rejecting: the caller decides what each failure means.
const run = (execFile, file, args, options) => new Promise((resolve) => {
  execFile(file, args, { encoding: 'utf8', ...options }, (error, stdout) => resolve({ error, stdout: String(stdout ?? '') }));
});

async function darwin(port, localPort, { signal, getuid, execFile }) {
  const uid = getuid();
  const { error, stdout } = await run(execFile, '/usr/sbin/lsof',
    ['-nP', '-a', '-u', String(uid), `-i4TCP:${port}`, ...(localPort === undefined ? ['-sTCP:LISTEN'] : []), '-F', 'un'],
    { timeout: 2000, signal });
  if (error && error.code !== 1) return 'error'; // 1: lsof found nothing
  const wanted = localPort === undefined ? [`n127.0.0.1:${port}`, `n*:${port}`] : [`n127.0.0.1:${port}->127.0.0.1:${localPort}`];
  let owner;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) owner = undefined;
    else if (line.startsWith('u')) owner = line.slice(1);
    else if (owner === String(uid) && wanted.includes(line)) return 'ok';
  }
  return 'not_listening';
}

// The same tiers as linux(): the first that has a listener is the one judged.
const WIN_LISTEN = (port) => [
  `$all = @(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue)`,
  "$rows = @($all | Where-Object { $_.LocalAddress -in '127.0.0.1','::ffff:127.0.0.1' })",
  "if ($rows.Count -eq 0) { $rows = @($all | Where-Object { $_.LocalAddress -eq '0.0.0.0' }) }",
  "if ($rows.Count -eq 0) { $rows = @($all | Where-Object { $_.LocalAddress -eq '::' }) }",
];

// Prints one word. A process whose owner cannot be read (SYSTEM, another user) is foreign.
const script = (port, localPort) => [
  "$ErrorActionPreference = 'Stop'",
  '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  ...(localPort === undefined ? WIN_LISTEN(port) : [`$rows = @(Get-NetTCPConnection -LocalPort ${port} -RemotePort ${localPort} -State Established -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -in '127.0.0.1','::ffff:127.0.0.1' })`]),
  "if ($rows.Count -eq 0) { 'not_listening'; exit 0 }",
  'foreach ($id in ($rows.OwningProcess | Sort-Object -Unique)) {',
  "  $process = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $id)",
  '  $owner = if ($process) { Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction SilentlyContinue }',
  "  if (-not $owner -or $owner.ReturnValue -ne 0 -or $owner.Sid -ne $me) { 'foreign'; exit 0 }",
  '}',
  "'ok'",
].join('\n');

async function win(port, localPort, { signal, execFile }) {
  const { error, stdout } = await run(execFile, system32('WindowsPowerShell\\v1.0\\powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script(port, localPort)],
    { windowsHide: true, timeout: 5000, signal });
  const word = stdout.trim();
  return !error && ['ok', 'not_listening', 'foreign'].includes(word) ? word : 'error';
}

const BY_PLATFORM = { linux, darwin, win32: win };

async function verify(port, localPort, {
  signal, platform = process.platform, getuid = process.getuid, readFileSync = fs.readFileSync, execFile = childProcess.execFile,
}) {
  try {
    return await (BY_PLATFORM[platform]?.(port, localPort, { signal, getuid, readFileSync, execFile }) ?? 'error');
  } catch {
    return 'error';
  }
}

// Each resolves 'ok', 'not_listening', 'foreign' or 'error'. The options other than signal exist for tests.
export const verifyListener = (port, options = {}) => verify(port, undefined, options);
// After connecting from localPort: is the socket that accepted this very connection ours?
export async function verifyPeer(port, localPort, options = {}) {
  if (!Number.isInteger(localPort) || localPort === port) return 'foreign'; // unknown, or connected to itself
  return verify(port, localPort, options);
}
