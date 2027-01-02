# setup: Cross-OS setup and harness registration CLI

See [module.c4](module.c4) for ports, parts, stores, connections, and flows.

Contract: One JSON result on stdout, or `{ok:false,error}` on stderr with exit 1. Owns the OS service definition and each harness `kitetab-mcp` entry (backed up first); a different entry is never replaced.

Overall design: [packages/extension-mcp/docs/design.md](../../../../packages/extension-mcp/docs/design.md).
