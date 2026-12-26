// Talk to the persistent KiteTab MCP Host from setup and doctor scripts.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

export function hostCall(method, params = {}) {
  return new Promise((resolvePromise, reject) => {
    // Loaded on first use so commands that never call the Host work before npm ci.
    const WebSocket = createRequire(import.meta.url)("ws");
    const socket = new WebSocket("ws://127.0.0.1:32246");
    const id = randomUUID();
    const timer = setTimeout(() => { socket.terminate(); reject(new Error(`Host request timed out: ${method}`)); }, 17000);
    let settled = false;
    socket.on("close", () => {
      if (settled) return;
      clearTimeout(timer);
      reject(new Error("KiteTab MCP Host connection lost; action completion unknown"));
    });
    socket.on("open", () => socket.send(JSON.stringify({ id, type: "request", method, params })));
    socket.on("message", raw => {
      let response;
      try { response = JSON.parse(raw.toString()); } catch (error) { settled = true; clearTimeout(timer); socket.close(); reject(error); return; }
      if (response.id !== id) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      response.ok ? resolvePromise(response.result) : reject(new Error(response.error));
    });
    socket.on("error", error => { settled = true; clearTimeout(timer); reject(error); });
  });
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
