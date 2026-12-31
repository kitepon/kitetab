#!/usr/bin/env node
// chrome-devtools-mcp through the relay. The token is added inside this process, so ps never shows it.
import { randomBytes } from 'node:crypto';
import { fail, readState, SCOPE } from '../state.mjs';
import { binUrl } from './dependency.mjs';
import { forward } from './forwarder.mjs';

// --scope NAME shares tabs with "ab --scope NAME" and keeps them when this process ends.
// Without it each process gets its own throwaway scope, whose tabs close with it.
let scope; // KITETAB_SCOPE belongs to "ab" only: existing MCP registrations keep their throwaway scope.
const at = process.argv.findIndex((a) => a === '--scope' || a.startsWith('--scope='));
if (at >= 0) {
  const joined = process.argv[at].startsWith('--scope=');
  scope = joined ? process.argv[at].slice('--scope='.length) : process.argv[at + 1] ?? '';
  process.argv.splice(at, joined ? 1 : 2); // chrome-devtools-mcp refuses unknown options
  if (process.argv.some((a) => a === '--scope' || a.startsWith('--scope='))) fail('--scope was given twice', 64);
}
if (scope !== undefined && !SCOPE.test(scope)) fail(`bad --scope: ${scope || '(missing)'} (use 1-48 of A-Z a-z 0-9 _ -)`, 64);

// Help and version need no relay.
if (!process.argv.slice(2).some((a) => ['--help', '-h', '--version', '-v'].includes(a))) {
  const state = readState();
  if (!state) fail('no endpoint file: open Chrome with the KiteTab extension on this host, open the KiteTab popup and agree (kitetab setup)');
  const local = await forward(scope === undefined ? `mcp-${randomBytes(8).toString('hex')}` : `ab-${scope}`);
  process.env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS = '1';
  // A user config with idleTimeout would disconnect mid-session, and the relay closes a disconnected mcp scope's tabs.
  process.env.CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY = '1';
  process.argv.push(
    '--wsEndpoint', local.url,
    '--wsHeaders', JSON.stringify({ Authorization: `Bearer ${local.token}` }),
    '--no-usage-statistics', '--no-performance-crux',
  );
}
await import(binUrl('chrome-devtools-mcp').href);
