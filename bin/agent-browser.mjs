#!/usr/bin/env node
// agent-browser through the relay: agent-browser.mjs [--scope NAME] <args...> | --b64 <base64url JSON argv>
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { fail, readState, SCOPE } from '../state.mjs';
import { binUrl } from './dependency.mjs';

let args = process.argv.slice(2), scope = process.env.KITETAB_SCOPE ?? 'local';
if (args[0] === '--scope') [, scope, ...args] = args;
if (args[0] === '--b64') args = JSON.parse(Buffer.from(args[1], 'base64url'));
if (!SCOPE.test(scope ?? '')) fail(`bad --scope: ${scope ?? '(missing)'} (use 1-48 of A-Z a-z 0-9 _ -)`, 64);
// Help and version need no relay.
if (args.some((a) => ['--help', '-h', '--version', '-V', '-v'].includes(a))) {
  process.exit(spawnSync(process.execPath, [fileURLToPath(binUrl('agent-browser')), ...args], { stdio: 'inherit' }).status ?? 1);
}
const state = readState();
if (!state) fail('no endpoint file: open Chrome with the KiteTab extension on this host, open the KiteTab popup and agree (npx kitetab@latest setup)');
const url = `${state.url}/ab-${scope}`; // "ab-" never collides with the relay's ephemeral mcp-* scopes
const headers = { Authorization: `Bearer ${state.token}` };
// --cdp makes a running agent-browser session follow a relay that moved to a new port. The token stays in env.
const env = {
  ...process.env,
  AGENT_BROWSER_CDP: url,
  AGENT_BROWSER_CDP_HEADERS: JSON.stringify(headers),
  // Without the pin it falls back to a neighbouring tab, which can be a page the person shared.
  AGENT_BROWSER_PIN_TAB: '1',
  AGENT_BROWSER_SESSION: `kitetab-${scope}`,
};
const agentBrowser = (argv, stdio) => spawnSync(process.execPath, [fileURLToPath(binUrl('agent-browser')), '--cdp', url, ...argv], { stdio, env, maxBuffer: 64 * 1024 * 1024 });
// An address whose bound tab is gone (close, tab close, extension reload) goes to a new tab of this scope.
const verb = args.findIndex((a, i) => !a.startsWith('-') && (!args[i - 1]?.startsWith('--') || args[i - 1] === '--json' || args[i - 1].includes('=')));
const opens = /^(open|goto|navigate)$/.test(args[verb]);
let run = agentBrowser(args, opens ? ['inherit', 'pipe', 'pipe'] : 'inherit');
if (opens) {
  if (run.status && /tab_gone/.test(`${run.stdout}${run.stderr}`)) run = agentBrowser(args.toSpliced(verb, 1, 'tab', 'new'), 'inherit');
  else { process.stdout.write(run.stdout ?? ''); process.stderr.write(run.stderr ?? ''); }
}
// Top-level close/quit/exit only (not "tab close"). The daemon may already be gone (it does not survive
// SSH on Windows), so tell the relay directly to close this caller's tabs.
const words = args.filter((a, i) => a !== '--json' && a !== '--session' && args[i - 1] !== '--session');
if (/^(close|quit|exit)$/.test(words[0]) && words.slice(1).every((a) => a === '--all')) {
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}/close`, { headers });
    ws.on('close', resolve);
    ws.on('error', reject);
  });
}
process.exit(run.status ?? 1);
