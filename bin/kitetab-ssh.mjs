#!/usr/bin/env node
// Use the relay on another machine over SSH: kitetab-ssh <ssh-host> mcp [--scope NAME] | ab <agent-browser args...>
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { basename } from 'node:path';
import { sshProgram } from '../programs.mjs';
import { fail, SCOPE } from '../state.mjs';

const usage = 'usage: kitetab-ssh <ssh-host> mcp [--scope NAME] | ab <args...>';
const [host, mode, ...args] = process.argv.slice(2);
if (host === '--help' || host === '-h') { console.log(usage); process.exit(0); }
if (host === '--version' || host === '-v') { console.log(createRequire(import.meta.url)('../package.json').version); process.exit(0); }
// A host starting with "-" would be read as an ssh option.
if (!host || host.startsWith('-') || !['mcp', 'ab'].includes(mode)) { console.error(usage); process.exit(64); }

const node = process.env.KITETAB_REMOTE_NODE || 'node';
const dir = process.env.KITETAB_REMOTE_DIR || 'kitetab'; // relative to the remote home
let remote;
if (mode === 'mcp') {
  if (args.length && !(args.length === 2 && args[0] === '--scope' && SCOPE.test(args[1]))) fail(usage, 64);
  remote = [`${dir}/bin/mcp.mjs`, ...args];
} else {
  const scope = (process.env.KITETAB_SCOPE || basename(process.cwd())).replace(/[^A-Za-z0-9_-]/g, '').replace(/^-+/, '').slice(0, 48) || 'default';
  remote = [`${dir}/bin/agent-browser.mjs`, '--scope', scope, '--b64', Buffer.from(JSON.stringify(args)).toString('base64url')];
}
const ssh = process.platform === 'win32' ? sshProgram() : 'ssh';
if (!ssh) fail('cannot run ssh: ssh.exe is not in System32\\OpenSSH or on PATH');
const run = spawnSync(ssh, ['-T', '--', host, node, ...remote], { stdio: 'inherit' });
if (run.error) fail(`cannot run ssh: ${run.error.message}`);
process.exit(run.status ?? 1);
