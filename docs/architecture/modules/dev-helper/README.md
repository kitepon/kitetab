# dev-helper: Unpacked-extension developer helper

See [module.c4](module.c4) for ports, parts, connections, and flows, and `packages/extension-mcp/src/os/linux-chrome.machine.json` (`diagrams show linux-chrome`) for the Linux supervisor state machine.

Contract: `load <directory>` or `reload|errors|remove <extension-id>` (plus a page token on macOS and Windows) in, one JSON line `{ok, operation, data|error}` out. A non-zero exit or unparsable output is an error.

Design: [packages/extension-mcp/docs/design.md](../../../../packages/extension-mcp/docs/design.md).
