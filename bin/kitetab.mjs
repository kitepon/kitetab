#!/usr/bin/env node
// Dispatch only: kitetab relay | mcp | ab [args...]
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_STATE_FILE, fail, isLive, peekState } from '../state.mjs';

const usage = `usage: kitetab <command> [args...]
  setup [--extension-id ID] [--port N] [--state-file PATH]     register the host for the KiteTab add-on
  uninstall                                                    remove that registration
  relay [--user-data-dir DIR] [--port N] [--state-file PATH]   with KITETAB_UPSTREAM_URL; keep it running
        --legacy-cdp                                           the 0.2 relay on Chrome's debugging port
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
if (command === 'setup' || command === 'uninstall') {
  const { setup, uninstall } = await import('./setup.mjs');
  if (command === 'setup') setup(process.argv.slice(3));
  else uninstall();
  process.exit(0);
}
if (!Object.hasOwn(targets, command)) {
  console.error(usage);
  process.exit(64);
}
process.argv.splice(2, 1); // the targets parse process.argv themselves
const given = (name) => process.argv.some((a) => a === name || a.startsWith(`${name}=`));
// On a desktop the add-on replaces the relay: never write over a live host's endpoint file by accident.
const legacy = process.argv.includes('--legacy-cdp');
if (legacy) process.argv.splice(process.argv.indexOf('--legacy-cdp'), 1);
if (command === 'relay' && !legacy && process.env.KITETAB_UPSTREAM_URL === undefined && !['--help', '-h', '--version', '-v'].some(given)) {
  const at = process.argv.findIndex((a) => a === '--state-file' || a.startsWith('--state-file='));
  const file = at < 0 ? DEFAULT_STATE_FILE : process.argv[at].includes('=') ? process.argv[at].slice('--state-file='.length) : process.argv[at + 1];
  const state = peekState(file);
  if (state?.mode === 'extension' && (await isLive(state))) {
    console.log('the KiteTab extension bridge is active: no relay is needed');
    process.exit(0);
  }
  fail('no KiteTab extension bridge: open Chrome with the KiteTab extension, open the KiteTab popup and agree, or run "npx kitetab@latest setup" (the 0.2 relay: kitetab relay --legacy-cdp)');
}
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
