# Changelog

## 0.1.1

- `kitetab ab` passes the relay URL to agent-browser as `--cdp`, so it reconnects when the relay restarts on a new port, without `close`.
- KiteTab MCP (`packages/extension-mcp`): concurrent Host starts no longer fail with `EPERM` on Windows or overwrite each other's Host key.

## 0.1.0

- First release.
