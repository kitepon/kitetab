# Changelog

## 0.1.2

- A client can check that it reached the real relay: send `X-KiteTab-Nonce` on the upgrade and compare `X-KiteTab-Proof` with an HMAC under the new `proofKey` in the endpoint file. Clients that send no nonce work as before.
- KiteTab MCP (`packages/extension-mcp`): input on a painted background tab no longer takes a screenshot first, which took about half a second on Chrome 161.

## 0.1.1

- `kitetab ab` passes the relay URL to agent-browser as `--cdp`, so it reconnects when the relay restarts on a new port, without `close`.
- KiteTab MCP (`packages/extension-mcp`): concurrent Host starts no longer fail with `EPERM` on Windows or overwrite each other's Host key.

## 0.1.0

- First release.
