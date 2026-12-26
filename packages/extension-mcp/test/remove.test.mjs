import test, { mock } from "node:test";
import assert from "node:assert/strict";

// Register the real MCP handlers and replace only the external Chrome and native operations.
const handlers = new Map();
let inventory;
let calls;
const mockNamed = (specifier, exports) => mock.module(specifier,
  Number(process.versions.node.split(".")[0]) < 24 ? { namedExports: exports } : { exports });
mockNamed("@modelcontextprotocol/sdk/server/mcp.js", {
  McpServer: class {
    tool(name, _description, _schema, handler) { handlers.set(name, handler); }
    async connect() {}
  },
});
mockNamed("../dist/bridge.js", {
  ChromeBridgeClient: class {
    async call(method) {
      if (method === "host.status") return { connected: true, bridgeSession: "same-profile" };
      if (method === "extensions.preparePage") return { token: "12345678-1234-4123-8123-123456789abc", tabId: 19 };
      calls.push(method); return inventory();
    }
  },
});
mockNamed("../dist/helper.js", {
  helper: async (operation, id) => ({ ok: true, operation, data: { extensionId: id } }),
});
await import("../dist/index.js");
const id = "a".repeat(32);
const remove = () => handlers.get("extension_dev_remove")({ id });

test("remove succeeds only when a valid inventory no longer lists the target id", async () => {
  calls = [];
  inventory = () => [{ id: "b".repeat(32) }];
  const result = await remove();
  assert.equal(JSON.parse(result.content[0].text).verifiedRemoved, true);
  assert.deepEqual(calls, ["extensions.list"]);
});

test("remove waits for the id to leave the inventory", async () => {
  calls = [];
  inventory = () => calls.length === 1 ? [{ id }] : [];
  await remove();
  assert.equal(calls.length, 2);
});

test("a communication failure is not reported as a successful remove", async () => {
  calls = [];
  const failure = new Error("fixture transport timeout");
  inventory = () => { throw failure; };
  await assert.rejects(remove(), error => error === failure);
  assert.equal(calls.length, 1);
});

test("an unreadable inventory is not reported as a successful remove", async () => {
  calls = [];
  inventory = () => null;
  await assert.rejects(remove(), /inventory is unavailable/);
});

test("remove fails when the target stays listed", async () => {
  calls = [];
  inventory = () => [{ id }];
  await assert.rejects(remove(), /still reports extension/);
  assert.equal(calls.length, 20);
});
