#!/usr/bin/env node
// Dispatch only: kitetab relay | mcp | ab [args...]
import { homedir } from 'node:os';
import { join } from 'node:path';

const command = process.argv[2];
const targets = { relay: '../relay.mjs', mcp: './mcp.mjs', ab: './agent-browser.mjs' };
if (!Object.hasOwn(targets, command)) {
  console.error('usage: kitetab relay [--user-data-dir DIR] [--port N] [--state-file PATH] | mcp | ab [--scope NAME] <args...>');
  process.exit(64);
}
process.argv.splice(2, 1); // the targets parse process.argv themselves
if (command === 'relay' && !process.argv.some((a) => a === '--user-data-dir' || a.startsWith('--user-data-dir='))) {
  const dir = {
    linux: () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'google-chrome'),
    darwin: () => join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome'),
    win32: () => join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'User Data'),
  }[process.platform];
  if (!dir) throw new Error('--user-data-dir required on ' + process.platform);
  process.argv.push('--user-data-dir', dir());
}
await import(targets[command]);
