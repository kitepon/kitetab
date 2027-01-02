# mcp: MCP server and persistent Host

See [module.c4](module.c4) for ports, parts, stores, connections, and flows, and `packages/extension-mcp/src/host-bridges.machine.json` (`diagrams show host-bridges`) for the Host Bridge-count state machine.

Contract: The server holds only its Host socket. A client request is forwarded to the single connected Bridge; with none or several it fails. `host.status` is always answered. Loopback only. On both ports the peer and the Host prove to each other that they hold the owner-only Host key (`src/auth.ts`, design 4.1) before anything is forwarded.

Design: [packages/extension-mcp/docs/design.md](../../../../packages/extension-mcp/docs/design.md).
