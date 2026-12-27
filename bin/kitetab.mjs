#!/usr/bin/env node
// Dispatch only: kitetab relay | mcp | ab [args...]
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fail } from '../state.mjs';

const usage = `usage: kitetab <command> [args...]
  relay [--user-data-dir DIR] [--port N] [--state-file PATH]   keep it running
  mcp [--scope NAME]                                           chrome-devtools-mcp through the relay
  ab [--scope NAME] <agent-browser args...>                    agent-browser through the relay
  --help, --version`;
const command = process.argv[2];
const targets = { relay: '../relay.mjs', mcp: './mcp.mjs', ab: './agent-browser.mjs' };
if (command === '--help' || command === '-h') {
  console.log(usage);
  process.exit(0);
}
if (command === '--version' || command === '-v') {
  console.log(createRequire(import.meta.url)('../package.json').version);
  process.exit(0);
}
if (!Object.hasOwn(targets, command)) {
  console.error(usage);
  process.exit(64);
}
process.argv.splice(2, 1); // the targets parse process.argv themselves
const given = (name) => process.argv.some((a) => a === name || a.startsWith(`${name}=`));
if (command === 'relay' && process.env.KITETAB_UPSTREAM_URL === undefined && !['--user-data-dir', '--help', '-h', '--version', '-v'].some(given)) {
  const dir = {
    linux: () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'google-chrome'),
    darwin: () => join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome'),
    win32: () => join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'User Data'),
  }[process.platform];
  const chosen = process.env.KITETAB_CHROME_DIR || dir?.();
  if (!chosen) fail(`--user-data-dir is required on ${process.platform}`, 64);
  process.argv.push('--user-data-dir', chosen);
}
if (command === 'relay' && process.env.KITETAB_PORT && !['--port', '--help', '-h', '--version', '-v'].some(given)) {
  process.argv.push('--port', process.env.KITETAB_PORT);
}
await import(targets[command]);
