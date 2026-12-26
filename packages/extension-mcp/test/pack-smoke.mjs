// The tarball npm would publish from a checkout without dist/ installs and answers MCP: node test/pack-smoke.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "kitetab-mcp-pack-"));
const npm = (args, cwd) => execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", args,
  { cwd, encoding: "utf8", shell: process.platform === "win32" });
// A Host key left in the checkout must never be published.
const privateDir = join(here, "extension", "private");
const dummy = join(privateDir, "pack-smoke-dummy.json");
mkdirSync(privateDir, { recursive: true, mode: 0o700 });
writeFileSync(dummy, "{}");
try {
  rmSync(join(here, "dist"), { recursive: true, force: true });
  npm(["pack", "--silent", "--pack-destination", dir], here);
  const { version } = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
  npm(["install", "--silent", "--no-audit", "--no-fund", "--prefix", dir, join(dir, "kitetab-mcp-" + version + ".tgz")], dir);
  assert.equal(existsSync(join(dir, "node_modules", "kitetab-mcp", "extension", "private")), false, "the package holds extension/private/");
  const bin = join(dir, "node_modules", "kitetab-mcp", "bin", "kitetab-mcp.js");
  const request = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } };
  const run = spawnSync(process.execPath, [bin], { input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 30000 });
  assert.equal(JSON.parse(run.stdout.split("\n")[0]).result.serverInfo.name, "kitetab-mcp", run.stderr);
  console.log("ALL PASS");
} finally {
  rmSync(dummy, { force: true });
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
