# bridge-extension: MV3 Chrome Bridge extension

```mermaid
graph LR
  H["Host :32245"] --> D[dispatch] --> OPS["tabs / page / devtools / network / extensions / settings"]
```

Contract: The Bridge dials the Host, proves and checks the Host key (design 4.1) before it dispatches anything, answers each request once, keeps debugger attach state and event buffers in memory, and redacts network secrets and password inputs before they leave Chrome.

Design: `docs/design.md`.

Overall design: [packages/extension-mcp/docs/design.md](../../../../packages/extension-mcp/docs/design.md).
