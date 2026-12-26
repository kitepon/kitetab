// The endpoint file: the only place the token lives. Writer: relay.mjs. Readers: bin/*.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_PORT = '9223';
export const DEFAULT_STATE_FILE = process.env.KITETAB_STATE_FILE ?? join(homedir(), '.config', 'kitetab', 'endpoint');

export function readState(path = DEFAULT_STATE_FILE) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const state = JSON.parse(text);
  if (!state.url || !/^[0-9a-f]{32,}$/.test(state.token)) throw new Error(`broken endpoint file ${path}: delete it and restart the relay`);
  return state;
}

// The directory is locked down before the token is written; it must be a dedicated one.
export function writeState(path, state) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    const sid = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).match(/S-1-[\d-]+/)[0];
    execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], { stdio: 'ignore' });
  } else chmodSync(dir, 0o700);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}
