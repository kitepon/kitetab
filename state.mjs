// The endpoint file: the only place the token lives. Writer: relay.mjs. Readers: bin/*.
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { WebSocket } from 'ws';
import { system32 } from './programs.mjs';

export const DEFAULT_PORT = '9223';
export const SCOPE = /^(?!-)[A-Za-z0-9_-]{1,48}$/; // a leading "-" is a mistyped flag
export const DEFAULT_STATE_FILE = process.env.KITETAB_STATE_FILE ?? join(homedir(), '.config', 'kitetab', 'endpoint');

// Expected user and state errors: one line, no stack trace.
export function fail(message, code = 1) {
  console.error(`kitetab: ${message}`);
  process.exit(code);
}

// proofKey is absent in files written by relays before 0.1.2, version before 0.1.3.
const valid = (state) => Boolean(state?.url) && /^[0-9a-f]{32,}$/.test(state.token)
  && (state.proofKey === undefined || (typeof state.proofKey === 'string' && /^(?:[0-9a-f]{2}){16,}$/.test(state.proofKey)))
  && (state.version === undefined || (typeof state.version === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(state.version)));
// For a running process: a missing or half-made file is just "no relay right now".
export function peekState(path = DEFAULT_STATE_FILE) {
  try { const state = JSON.parse(readFileSync(path, 'utf8')); return valid(state) ? state : null; } catch { return null; }
}

export function readState(path = DEFAULT_STATE_FILE) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  let state;
  try { state = JSON.parse(text); } catch { /* reported below */ }
  if (!valid(state)) fail(`broken endpoint file ${path}: delete it and restart the relay`);
  return state;
}

// Is the relay or host that wrote this endpoint still answering? A port taken by someone else fails the proof.
export function isLive(state, timeout = 2000) {
  return new Promise((resolve) => {
    const nonce = randomBytes(16).toString('hex');
    let proof;
    const ws = new WebSocket(`${state.url}/_probe/close`, {
      headers: { Authorization: `Bearer ${state.token}`, 'X-KiteTab-Nonce': nonce }, handshakeTimeout: timeout,
    });
    ws.on('upgrade', (res) => { proof = res.headers['x-kitetab-proof']; });
    ws.on('open', () => {
      resolve(!state.proofKey || proof === createHmac('sha256', Buffer.from(state.proofKey, 'hex')).update(nonce, 'ascii').digest('hex'));
      ws.close();
    });
    ws.on('error', () => resolve(false));
  });
}

// The directory is locked down before the token is written; it must be a dedicated one.
export function writeState(path, state) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    const sid = execFileSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).match(/S-1-[\d-]+/)[0];
    execFileSync(system32('icacls.exe'), [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], { stdio: 'ignore' });
  } else chmodSync(dir, 0o700);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}
