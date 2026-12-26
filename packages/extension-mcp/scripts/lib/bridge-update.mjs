// Bring an already connected unpacked Bridge up to date with this checkout. Shared by every OS.
import { bridgeIsCurrent, hostStatus, reloadBridgeItself } from "./host-client.mjs";

export async function updateBridge() {
  const status = await hostStatus();
  if (status.ambiguousProfiles) throw new Error("Multiple KiteTab MCP Bridge profiles are connected; close the unintended Bridge profile before setup");
  if (!status.connected) return { connected: false, bridgeUpdated: false };
  if (await bridgeIsCurrent()) return { connected: true, bridgeUpdated: false };
  if (await reloadBridgeItself(status)) return { connected: true, bridgeUpdated: true };
  throw new Error("The connected KiteTab MCP Bridge cannot reload itself; reload it once from chrome://extensions");
}
