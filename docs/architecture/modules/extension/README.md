# extension

`extension/` (Manifest V3 add-on) and `native-host.mjs` (Native Messaging host). Together they replace Chrome's remote debugging port: the host serves the same WebSocket ports and endpoint file as the relay, and the extension drives tabs with `chrome.debugger`. Contract: [design.md](../../../design.md), section "Extension bridge".

## Function diagram
```mermaid
graph LR
  CL[agent-browser / chrome-devtools-mcp] -->|"ws + token"| H[native-host.mjs]
  H -->|writes| F[(endpoint file)]
  H <-->|"Native Messaging, chunk.js"| SW[service-worker.js]
  SW --> B["bridge.js: session multiplexer, tab ownership, groups"]
  B -->|chrome.debugger| T[tabs]
  B --> L["tab listings: only tabs that attach and answer"]
  B --> I["indicator.js: isolated world"]
  B --> G[popup-guard.js in AI tabs]
  B --> X["AI tabs and their frames: chrome-extension:// files blocked"]
  P[popup.html / context menu] --> SW
  S["kitetab setup / uninstall (bin/setup.mjs)"] --> H
```

`scripts/pack-extension.mjs` builds the store ZIP from `extension/`: an allowlist of files, `manifest.json` without the development `key`, fixed timestamps (same input, same SHA-256). A file that is neither listed nor absent stops it.

## Data flow
```mermaid
graph LR
  CL[CDP client] -->|command| H[host] -->|"{t:cdp,c,m}"| B[bridge] -->|sendCommand| CH[Chrome tab]
  CH -->|onEvent| B -->|"{t:cdp,c,m} only to sessions that may see it"| H --> CL
  B -->|"tab meta, group ids"| SS[(storage.session)]
```
