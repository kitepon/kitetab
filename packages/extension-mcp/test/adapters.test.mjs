import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { linux } = await import("../scripts/os/linux.mjs");
const { macos } = await import("../scripts/os/macos.mjs");
const { windows } = await import("../scripts/os/windows.mjs");
const { harnesses } = await import("../scripts/harness/index.mjs");

test("every OS adapter fills the same setup contract", () => {
  const keys = ["name", "stateDir", "exec", "prepare", "installService", "uninstallService", "serviceStatus", "developerOperations"];
  for (const os of [linux, macos, windows]) assert.deepEqual(Object.keys(os).sort(), [...keys].sort(), os.name);
  assert.equal(linux.developerOperations().supported, true);
});

test("every MCP-server OS adapter fills the same helper contract", async () => {
  const { linux: linuxServer } = await import("../dist/os/linux.js");
  const { macos: macosServer } = await import("../dist/os/macos.js");
  const { windows: windowsServer } = await import("../dist/os/windows.js");
  const keys = ["helper", "name", "reportsLoadedId", "startBrowser", "usesManagementTab"];
  for (const os of [linuxServer, macosServer, windowsServer]) assert.deepEqual(Object.keys(os).sort(), keys, os.name);
  // Linux works on its own development Chrome, so the Bridge does not prepare a management tab for it.
  assert.equal(linuxServer.usesManagementTab, false);
  assert.equal(typeof linuxServer.startBrowser, "function");
  assert.equal(macosServer.startBrowser, null);
  assert.equal(windowsServer.startBrowser, null);
  assert.deepEqual(linuxServer.helper("reload", "a".repeat(32)).args.slice(1), ["reload", "a".repeat(32)]);
});

test("every harness adapter fills the same registration contract", () => {
  assert.deepEqual(Object.keys(harnesses).sort(), ["claude", "codex", "cursor", "grok"]);
  for (const harness of Object.values(harnesses)) {
    assert.deepEqual(Object.keys(harness).sort(), ["add", "configFile", "detect", "name", "read", "remove"], harness.name);
  }
});

test("registration writes a stdio entry that matches this checkout and keeps other servers", async t => {
  const home = mkdtempSync(join(tmpdir(), "kitetab-mcp-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home; process.env.USERPROFILE = home;
  t.after(() => Object.assign(process.env, saved));
  const { cursor } = await import(`../scripts/harness/cursor.mjs?home=${Date.now()}`);
  const { matching, server } = await import("../scripts/lib/registration.mjs");
  const configPath = join(home, ".cursor/mcp.json");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(join(home, ".cursor"));
  writeFileSync(configPath, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
  cursor.add(null, server());
  const written = JSON.parse(readFileSync(configPath, "utf8"));
  assert.deepEqual(written.mcpServers.other, { command: "x" });
  assert.equal(matching(written.mcpServers["kitetab-mcp"]), true);
  assert.equal(matching({ ...server(), command: "/elsewhere/node" }), false);
  assert.equal(matching({ transport: { type: "stdio", ...server() } }), true);
});

test("unregister removes only an entry that starts this checkout with Node, after a backup", async t => {
  const home = mkdtempSync(join(tmpdir(), "kitetab-mcp-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home; process.env.USERPROFILE = home;
  t.after(() => Object.assign(process.env, saved));
  const { cursor } = await import(`../scripts/harness/cursor.mjs?home=${Date.now()}b`);
  const { matchingCheckout, server, unregister } = await import("../scripts/lib/registration.mjs");
  const script = server().args[0];
  assert.equal(matchingCheckout({ command: "/elsewhere/bin/node", args: [script] }), true);
  for (const foreign of [{ command: "ssh", args: [script] }, { command: "node", args: ["/other/dist/index.js"] },
    { command: "node", args: [script, "x"] }, { command: "node", args: [script], url: "http://x" }]) {
    assert.equal(matchingCheckout(foreign), false);
  }
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const configPath = join(home, ".cursor/mcp.json");
  const os = { stateDir: join(home, "state"), exec: () => ({ error: new Error("absent") }) };
  mkdirSync(join(home, ".cursor"));
  const put = entry => writeFileSync(configPath, JSON.stringify({ mcpServers: { other: { command: "x" }, "kitetab-mcp": entry } }));
  put({ command: "ssh", args: [script] });
  assert.throws(() => unregister(os, [cursor]), /different kitetab-mcp/);
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).mcpServers["kitetab-mcp"].command, "ssh");
  put(server());
  assert.equal(unregister(os, [cursor])[0].changed, true);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")).mcpServers, { other: { command: "x" } });
  assert.equal(unregister(os, [cursor])[0].changed, false);
});

test("Windows programs resolve to full paths outside the working directory", async () => {
  const { findOnPath, pwshProgram, system32 } = await import("../scripts/lib/windows-programs.mjs");
  const env = { PATH: '.;rel;"C:\\repo";C:\\tools', ProgramFiles: "C:\\Program Files", SystemRoot: "C:\\Windows" };
  const options = { env, excluded: ["c:\\REPO"], exists: () => true };
  assert.equal(pwshProgram(options), "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  assert.equal(pwshProgram({ ...options, env: { ...env, ProgramFiles: undefined } }), "C:\\tools\\pwsh.exe");
  assert.deepEqual(findOnPath(["where.exe", "where.cmd"], options), ["C:\\tools\\where.exe", "C:\\tools\\where.cmd"]);
  assert.throws(() => pwshProgram({ env: { PATH: "." }, exists: () => true }), /was not found/);
  assert.equal(system32("icacls.exe", env), "C:\\Windows\\System32\\icacls.exe");
  assert.equal(system32("icacls.exe", { SystemRoot: "." }), "C:\\Windows\\System32\\icacls.exe");
});
