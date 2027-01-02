# mcp: MCP server and persistent Host

```mermaid
graph LR
  C[MCP client] -->|stdio| S["src/index.ts"] --> B["src/bridge.ts"] -->|"ws :32246"| H["src/host.ts"]
  H -->|"ws :32245"| E[bridge-extension]
  S --> D[dev-helper]
```

Contract: The server holds only its Host socket. A client request is forwarded to the single connected Bridge; with none or several it fails. `host.status` is always answered. Loopback only. On both ports the peer and the Host prove to each other that they hold the owner-only Host key (`src/auth.ts`, design 4.1) before anything is forwarded.

Design: [packages/extension-mcp/docs/design.md](../../../../packages/extension-mcp/docs/design.md).

Overall design: [docs/design.md](../../../design.md).
