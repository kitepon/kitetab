// Register the stdio MCP server with a harness. The flow is shared; the harness adapter owns its configuration.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, posix, resolve, win32 } from "node:path";
import { harnesses } from "../harness/index.mjs";
import { root } from "./host-client.mjs";
import { nodeCommand } from "./node-command.mjs";

// Every harness launches this Node with the built server, so a registration is tied to this checkout.
export const server = () => ({ command: nodeCommand(), args: [resolve(root, "dist/index.js")] });

export function matching(entry) {
  const found = entry?.transport ?? entry;
  const expected = server();
  return (found?.type === undefined || found.type === "stdio") &&
    found?.command === expected.command && Array.isArray(found.args) &&
    found.args.length === 1 && found.args[0] === expected.args[0];
}

// For removal: this checkout's server started by any Node. Wrappers such as ssh or bash never match.
export function matchingCheckout(entry) {
  const found = entry?.transport ?? entry;
  if ((found?.type !== undefined && found.type !== "stdio") || found?.url || found?.serverUrl) return false;
  if (typeof found?.command !== "string" || !Array.isArray(found.args) || found.args.length !== 1) return false;
  if (!/^(?:node|nodejs)(?:\.exe)?$/i.test((process.platform === "win32" ? win32 : posix).basename(found.command))) return false;
  const [actual, expected] = [resolve(found.args[0]), resolve(root, "dist/index.js")];
  return process.platform === "win32" ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
}

// Every harness is judged on its own: a foreign entry is left alone and reported, the others are still removed.
export function unregister(os, targets) {
  const unregistered = [], refused = [];
  for (const harness of targets) {
    try {
      const existing = harness.detect(os) ? harness.read(os) : undefined;
      if (existing === undefined) { unregistered.push({ harness: harness.name, changed: false }); continue; }
      if (!matchingCheckout(existing)) throw new Error("has a different kitetab-mcp server; no configuration was changed");
      const archive = backup(os, harness);
      harness.remove(os);
      if (harness.read(os) !== undefined) throw new Error("still lists kitetab-mcp after removal");
      pruneBackups(os, harness);
      unregistered.push({ harness: harness.name, changed: true, backup: archive });
    } catch (error) { refused.push(`${harness.name} ${error.message}`); }
  }
  if (refused.length) throw new Error(refused.join("; "));
  return unregistered;
}

function backup(os, harness) {
  const source = resolve(homedir(), harness.configFile);
  if (!existsSync(source)) return null;
  const directory = resolve(os.stateDir, "backups");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = resolve(directory, `${harness.name}-${new Date().toISOString().replaceAll(":", "-")}-${process.pid}-${basename(source)}`);
  copyFileSync(source, target);
  chmodSync(target, 0o600);
  return target;
}

// Keep the newest 5 backups of each harness. Called only after a configuration change was read back.
function pruneBackups(os, harness) {
  const directory = resolve(os.stateDir, "backups");
  if (!existsSync(directory)) return;
  const config = basename(harness.configFile).replaceAll(".", "\\.");
  const own = new RegExp(`^${harness.name}-\\d{4}-\\d{2}-\\d{2}T.*-${config}$`);
  const backups = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile() && own.test(entry.name))
    .map(entry => entry.name).sort();
  for (const name of backups.slice(0, -5)) rmSync(resolve(directory, name));
}

export function harnessNamed(name) {
  const harness = harnesses[name];
  if (!harness) throw new Error(`Expected one of: ${Object.keys(harnesses).join(", ")}`);
  return harness;
}

export function register(os, harness) {
  if (!existsSync(server().args[0])) throw new Error("Built MCP server is missing; run npm run setup");
  if (!harness.detect(os)) throw new Error(`${harness.name} is not installed for this user`);
  const existing = harness.read(os);
  if (existing) {
    if (!matching(existing)) throw new Error(`${harness.name} has a different kitetab-mcp server; no configuration was changed`);
    return { harness: harness.name, changed: false };
  }
  const archive = backup(os, harness);
  harness.add(os, server());
  if (!matching(harness.read(os))) throw new Error(`${harness.name} registration readback differs from the requested stdio command`);
  pruneBackups(os, harness);
  return { harness: harness.name, changed: true, backup: archive };
}

export function inspect(os) {
  return Object.fromEntries(Object.values(harnesses).map(harness => {
    let detected = false;
    let registered = false;
    let error = null;
    try {
      detected = harness.detect(os);
      if (detected) registered = matching(harness.read(os));
    } catch (failure) { error = String(failure.message); }
    return [harness.name, { detected, registered, error }];
  }));
}
