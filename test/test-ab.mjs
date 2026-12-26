// Self-check of bin/agent-browser.mjs with a stand-in agent-browser: node test/test-ab.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'kitetab-ab-'));
try {
  for (const file of ['bin/agent-browser.mjs', 'bin/dependency.mjs', 'state.mjs', 'programs.mjs', 'package.json']) {
    cpSync(join(here, file), join(dir, file), { recursive: true });
  }
  const modules = join(dir, 'node_modules');
  cpSync(dirname(createRequire(import.meta.url).resolve('ws/package.json')), join(modules, 'ws'), { recursive: true });
  mkdirSync(join(modules, 'agent-browser'), { recursive: true });
  writeFileSync(join(modules, 'agent-browser', 'package.json'), JSON.stringify({ name: 'agent-browser', bin: 'echo.cjs' }));
  writeFileSync(join(modules, 'agent-browser', 'echo.cjs'), 'const { AGENT_BROWSER_CDP: cdp, AGENT_BROWSER_CDP_HEADERS: headers } = process.env;\n' +
    'console.log(JSON.stringify({ argv: process.argv.slice(2), cdp, headers }));\n');
  const state = join(dir, 'endpoint');
  const ab = (port, token) => {
    writeFileSync(state, JSON.stringify({ url: `ws://127.0.0.1:${port}/devtools/browser`, token }));
    return JSON.parse(execFileSync(process.execPath, [join(dir, 'bin', 'agent-browser.mjs'), '--scope', 'demo', 'get', 'url'],
      { env: { ...process.env, KITETAB_STATE_FILE: state }, encoding: 'utf8' }));
  };
  // The relay restarts on another port: the new URL must reach argv, the token only env.
  for (const [port, token] of [[9224, 'a'.repeat(64)], [41443, 'b'.repeat(64)]]) {
    const url = `ws://127.0.0.1:${port}/devtools/browser/ab-demo`;
    const seen = ab(port, token);
    assert.deepEqual(seen.argv, ['--cdp', url, 'get', 'url']);
    assert.equal(seen.cdp, url);
    assert.deepEqual(JSON.parse(seen.headers), { Authorization: `Bearer ${token}` });
    assert.ok(!seen.argv.join(' ').includes(token) && !seen.argv.join(' ').includes('Authorization'));
  }
  console.log('ALL PASS');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
