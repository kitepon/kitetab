// Codex manages ~/.codex/config.toml through `codex mcp`.
import { check } from "../lib/process.mjs";

const missing = stderr => stderr.includes("No MCP server named 'kitetab-mcp' found");

export const codex = {
  name: "codex",
  configFile: ".codex/config.toml",
  detect: os => !os.exec("codex", ["--version"]).error,
  read(os) {
    const existing = os.exec("codex", ["mcp", "get", "kitetab-mcp", "--json"]);
    if (existing.error) throw existing.error;
    if (existing.status === 0) return JSON.parse(existing.stdout);
    if (missing(existing.stderr)) return undefined;
    throw new Error(`Cannot inspect Codex MCP registration: ${existing.stderr.trim()}`);
  },
  remove(os) {
    check(os.exec("codex", ["mcp", "remove", "kitetab-mcp"]), "codex mcp remove");
  },
  add(os, server) {
    check(os.exec("codex", ["mcp", "add", "kitetab-mcp", "--", server.command, ...server.args]), "codex mcp add");
  },
};
