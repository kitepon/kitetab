# dev-helper: Unpacked-extension developer helper

```mermaid
graph LR
  H["src/helper.ts"] --> A["src/os/"]
  A -->|macOS| M["helper/macos"]
  A -->|Windows| W["helper/windows"]
  A -->|Linux| L["linux-helper -> Unix socket -> development Chrome"]
```

Contract: `load <directory>` or `reload|errors|remove <extension-id>` (plus a page token on macOS and Windows) in, one JSON line `{ok, operation, data|error}` out. A non-zero exit or unparsable output is an error.

Design: [packages/extension-mcp/docs/design.md](../../../../packages/extension-mcp/docs/design.md).

Overall design: [docs/design.md](../../../design.md).
