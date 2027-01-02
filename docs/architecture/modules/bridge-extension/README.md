# bridge-extension: MV3 Chrome Bridge extension

See [module.c4](module.c4) for ports, parts, stores, connections, and flows, `packages/extension-mcp/extension/bridge-connection.machine.json` (`diagrams show bridge-connection`) for the Host WebSocket connection and handshake state machine, and `packages/extension-mcp/extension/bridge-debugger.machine.json` (`diagrams show bridge-debugger`) for the per-tab CDP debugger attachment state machine.

Contract: The Bridge dials the Host, proves and checks the Host key (design 4.1) before it dispatches anything, answers each request once, keeps debugger attach state and event buffers in memory, and redacts network secrets and password inputs before they leave Chrome.

Overall design: [packages/extension-mcp/docs/design.md](../../../../packages/extension-mcp/docs/design.md).
