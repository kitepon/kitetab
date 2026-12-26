#!/usr/bin/env node
// Setup entry point: setup | uninstall | doctor | register|unregister [harness].
// This file and scripts/lib/ are shared; scripts/os/ holds OS code and scripts/harness/ holds harness code.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const usage = `usage: kitetab-mcp.mjs <setup | uninstall | doctor | register|unregister [claude|codex|cursor|grok]>
  --help, --version
From a clone: npm run setup, npm run register, npm run doctor, npm run uninstall.`;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const command = process.argv[2];
if (command === "--help" || command === "-h") {
  console.log(usage);
  process.exit(0);
}
if (command === "--version" || command === "-v") {
  console.log(JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version);
  process.exit(0);
}
if (!["setup", "uninstall", "doctor", "register", "unregister"].includes(command)) {
  console.error(usage);
  process.exit(64);
}
// The OS adapters import built files, so this check comes before any of them is loaded.
// "unregister" must work without a build, so it loads only the harness side.
if (command === "unregister") await runUnregister(process.argv[3]);
if (!existsSync(resolve(root, "dist/host.js")) || !existsSync(resolve(root, "dist/index.js"))) {
  console.error(JSON.stringify({ ok: false, error: "KiteTab MCP is not built yet: run npm run setup" }));
  process.exit(1);
}
async function runUnregister(name) {
  try {
    const { harnessNamed, unregister } = await import("./lib/registration.mjs");
    const { harnesses } = await import("./harness/index.mjs");
    const { currentOs } = await import("./os/index.mjs");
    const os = currentOs();
    const targets = name ? [harnessNamed(name)] : Object.values(harnesses);
    process.stdout.write(`${JSON.stringify({ ok: true, os: os.name, unregistered: unregister(os, targets) })}\n`);
    process.exit(0);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: String(error.message) })}\n`);
    process.exit(1);
  }
}

const { updateBridge } = await import("./lib/bridge-update.mjs");
const { hostStatus, waitFor } = await import("./lib/host-client.mjs");
const { harnessNamed, inspect, register } = await import("./lib/registration.mjs");
const { harnesses } = await import("./harness/index.mjs");
const { currentOs } = await import("./os/index.mjs");

async function setup(os) {
  os.prepare();
  const before = await hostStatus().catch(() => null);
  const service = await os.installService();
  await waitFor(async () => (await hostStatus().catch(() => null))?.host === true, "KiteTab MCP Host to answer host.status", 10000);
  // A Bridge that was connected before a Host restart comes back within its 30-second reconnect alarm.
  if (service.changed && before?.connected) {
    await waitFor(async () => (await hostStatus()).connected === true, "the previously connected KiteTab MCP Bridge to reconnect", 45000);
  }
  const bridge = await updateBridge();
  // A Bridge older than the Host key cannot connect, so it cannot reload itself either.
  const note = bridge.connected ? {} : { note: "No KiteTab MCP Bridge is connected. If an older one is loaded, reload it once at chrome://extensions (or restart Chrome)." };
  return { ok: true, os: os.name, ...service, running: true, ...bridge, ...note };
}

async function registerHarnesses(os, name) {
  const installed = await setup(os);
  const targets = name ? [harnessNamed(name)] : Object.values(harnesses).filter(harness => harness.detect(os));
  if (targets.length === 0) throw new Error("No supported harness (Claude Code, Codex, Cursor, Grok) is installed for this user");
  return { ok: true, os: os.name, host: { changed: installed.changed, connected: installed.connected },
    registered: targets.map(harness => register(os, harness)) };
}

async function doctor(os) {
  const service = os.serviceStatus();
  let host;
  try { host = await hostStatus(); } catch (error) { host = { error: String(error.message) }; }
  const developerOperations = os.developerOperations();
  return {
    ok: service.ok && host.host === true && developerOperations.ok,
    os: os.name,
    node: { path: process.execPath, version: process.version },
    service, host, developerOperations,
    harnesses: inspect(os),
  };
}

try {
  const os = currentOs();
  let result;
  switch (command) {
    case "setup": result = await setup(os); break;
    case "uninstall": result = { ok: true, os: os.name, ...os.uninstallService() }; break;
    case "doctor": result = await doctor(os); break;
    case "register": result = await registerHarnesses(os, process.argv[3]); break;
  }
  process.stdout.write(`${JSON.stringify(result, null, command === "doctor" ? 2 : 0)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({ ok: false, error: String(error.message) })}\n`);
  process.exitCode = 1;
}
