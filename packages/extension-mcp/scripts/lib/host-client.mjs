// Talk to the persistent KiteTab MCP Host from setup and doctor scripts.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

// Loaded on first use so commands that never call the Host work before npm ci and the build.
export async function hostCall(method, params = {}) {
  const { ChromeBridgeClient } = await import("../../dist/bridge.js");
  const client = new ChromeBridgeClient("ws://127.0.0.1:32246");
  try { return await client.call(method, params, 17000); }
  finally { client.close(); }
}

export const hostStatus = () => hostCall("host.status");

export async function waitFor(predicate, description, limitMs = 5000) {
  const deadline = Date.now() + limitMs;
  do {
    if (await predicate()) return;
    await sleep(120);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

// The Bridge reports hashes of the files on disk and the version of the manifest it is running.
// Replacing the files alone changes the hashes but not the running version.
export function bridgeExpectation() {
  const sha256 = path => createHash("sha256").update(readFileSync(resolve(root, path))).digest("hex");
  const version = JSON.parse(readFileSync(resolve(root, "extension/manifest.json"), "utf8")).version;
  return { sourceHash: sha256("extension/service-worker.js"), manifestHash: sha256("extension/manifest.json"), version };
}

export async function bridgeIsCurrent(expected = bridgeExpectation()) {
  const capabilities = await hostCall("extensions.capabilities");
  return capabilities?.preparePage === true && capabilities.sourceHash === expected.sourceHash &&
    capabilities.manifestHash === expected.manifestHash && capabilities.runningVersion === expected.version;
}

// The Bridge reloads itself from disk, so setup needs no browser UI input.
export async function reloadBridgeItself(status) {
  let capabilities;
  try { capabilities = await hostCall("extensions.capabilities"); } catch { return false; }
  if (capabilities?.reloadSelf !== true) return false;
  await hostCall("extensions.reloadSelf");
  await waitFor(async () => {
    const now = await hostStatus();
    if (now.ambiguousProfiles) throw new Error("Multiple Bridge profiles connected after update");
    return now.connected && now.bridgeSession !== status.bridgeSession && await bridgeIsCurrent();
  }, "reloaded KiteTab MCP Bridge to reconnect with the expected source", 45000);
  return true;
}
