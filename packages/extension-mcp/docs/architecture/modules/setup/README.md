# setup: Cross-OS setup and harness registration CLI

```mermaid
graph LR
  CLI["scripts/kitetab-mcp.mjs"] --> OS["scripts/os/"]
  CLI --> HA["scripts/harness/"]
  CLI --> LIB["scripts/lib/"] -->|"dist/bridge.js: host.status, capabilities, reloadSelf"| HOST[mcp Host]
```

Contract: One JSON result on stdout, or `{ok:false,error}` on stderr with exit 1. Owns the OS service definition and each harness `kitetab-mcp` entry (backed up first); a different entry is never replaced.

Design: `docs/design.md`.

Overall design: [docs/design.md](../../../design.md).
